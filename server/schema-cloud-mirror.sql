-- ============================================================================
-- GOODIE MEDHUB V2 — LOCAL HOSPITAL SERVER
-- Operational schema: full local mirror of the authoritative Supabase schema
-- ============================================================================
-- File        : server/schema-cloud-mirror.sql
-- Stage       : 0D (final architecture & database readiness) — BUILD ARTIFACT
-- Status      : RECONSTRUCTED. The cloud base tables (001_schema.sql is an
--               empty 2-byte stub in this repo) were rebuilt from:
--                 - every non-empty migration in supabase/migrations/ (003–111)
--                 - the exact column sets used by the frontend (src/**)
--               Tables created by migrations are faithful to their DDL.
--               The 27 "base" tables (patients, invoices, ...) are faithful
--               to every ALTER + every client-side column reference, but
--               MUST be verified against a live Supabase `pg_dump
--               --schema-only` before production cutover (Stage 1 gate).
--
-- TARGET      : PostgreSQL 16+ on the hospital's local server PC.
-- APPLY       : psql "postgres://medhub:PASSWORD@localhost/medhub" \
--                 -f server/schema-cloud-mirror.sql
--               Idempotent (IF NOT EXISTS everywhere). Run once on an EMPTY
--               database. This file REPLACES server/schema.sql (the Phase-0
--               6-table spike) for the real build; the spike file is kept
--               untouched for the smoke test.
--
-- DIFFERENCES FROM CLOUD (deliberate):
--   1. No RLS / roles / GRANTs — the local Fastify server authenticates and
--      authorizes every request (argon2 login + per-hospital query scoping).
--   2. No auth.users / storage.* schemas — profiles.id is a plain uuid the
--      server maps to its own users table; file uploads stay on the LAN.
--   3. Sync columns are KEPT (_version/_last_editor/_last_synced_at) so the
--      local↔cloud sync worker uses the exact same versioning semantics as
--      the cloud (migration 097 v2), plus the four tables 097 v2 missed
--      (staff_credentials, staff_cme_records, staff_incidents,
--      virtual_consultation_messages) are tracked here.
--   4. Local-only additions live in SECTION 19 (sync_outbox v2, applied-batch
--      log, pull cursors, schema_version, MRN counter restored from lost
--      migration 072).
-- ============================================================================

BEGIN;

CREATE EXTENSION IF NOT EXISTS pgcrypto;

-- ============================================================================
-- SECTION 1 — SHARED HELPER FUNCTIONS
-- ============================================================================

-- Standard updated_at toucher (same behaviour as cloud migration 005/100,
-- but with an explicit search_path — a hardening the cloud copy lacks).
CREATE OR REPLACE FUNCTION public.set_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- Version bumper for offline sync (cloud migration 097 v2 semantics):
-- the client may pre-set _version for optimistic concurrency; if it did
-- not, we bump it here. Cloud copy lacks SET search_path — fixed here.
CREATE OR REPLACE FUNCTION public.bump_version()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
BEGIN
  IF NEW._version = OLD._version THEN
    NEW._version := OLD._version + 1;
  END IF;
  NEW._last_synced_at := now();
  RETURN NEW;
END;
$$;

-- Sequential document numbers (local port of cloud migration 066 RPC).
-- Returns e.g. INV-000001. Concurrency-safe via row lock in the UPDATE.
CREATE OR REPLACE FUNCTION public.next_document_number(
  p_hospital_id uuid,
  p_doc_type    text,
  p_fiscal_year integer
)
RETURNS text
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_prefix text;
  v_value  integer;
BEGIN
  INSERT INTO document_sequences (hospital_id, doc_type, fiscal_year, prefix, next_value)
  VALUES (p_hospital_id, p_doc_type, p_fiscal_year,
          upper(left(p_doc_type, 3)) || '-', 1)
  ON CONFLICT (hospital_id, doc_type, fiscal_year)
  DO UPDATE SET next_value = document_sequences.next_value + 1
  RETURNING prefix, next_value INTO v_prefix, v_value;
  RETURN v_prefix || lpad(v_value::text, 6, '0');
END;
$$;

-- ============================================================================
-- SECTION 2 — TENANT ROOT: hospitals, facilities, profiles, approval_requests
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.hospitals (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name             text NOT NULL,
  mrn_prefix       text NOT NULL,
  logo_url         text,
  timezone         text,
  jurisdiction     text,
  clinical_locale  text,
  ai_assist_enabled boolean NOT NULL DEFAULT false,
  subscription_tier text,
  status           text NOT NULL DEFAULT 'active',
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  _version         integer NOT NULL DEFAULT 1,
  _last_editor     uuid,
  _last_synced_at  timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.facilities (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  name        text NOT NULL,
  code        text,
  is_main     boolean NOT NULL DEFAULT false,
  timezone    text,
  address     text,
  phone       text,
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  _version    integer NOT NULL DEFAULT 1,
  _last_editor uuid,
  _last_synced_at timestamptz DEFAULT now(),
  CONSTRAINT facilities_one_main_per_hospital
    UNIQUE (hospital_id) WHERE (is_main)
);
CREATE INDEX IF NOT EXISTS idx_facilities_hospital ON public.facilities (hospital_id);

CREATE TABLE IF NOT EXISTS public.profiles (
  id          uuid PRIMARY KEY,               -- mirrors the login identity
  hospital_id uuid REFERENCES public.hospitals(id),
  facility_id uuid REFERENCES public.facilities(id) ON DELETE SET NULL,
  full_name   text,
  role        text NOT NULL DEFAULT 'staff'
              CHECK (role IN ('owner','admin','cmd','doctor','nurse','front_desk',
                              'pharmacist','lab','billing','staff','reception')),
  active      boolean NOT NULL DEFAULT true,
  email       text,
  phone       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  _version    integer NOT NULL DEFAULT 1,
  _last_editor uuid,
  _last_synced_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_profiles_hospital ON public.profiles (hospital_id);

-- Generic approval workflow (cloud migration 052). Defined early because
-- invoices.discount_approval_request_id points at it.
CREATE TABLE IF NOT EXISTS public.approval_requests (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id     uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  request_type    text NOT NULL CHECK (request_type IN
                    ('discount','write_off','refund','credit_note','expense',
                     'claim_resubmission','registration_fee_waiver','other')),
  entity_type     text NOT NULL,
  entity_id       uuid,
  amount          numeric(14,2) NOT NULL DEFAULT 0,
  requested_by    uuid,
  requested_by_name text,
  requested_at    timestamptz NOT NULL DEFAULT now(),
  reason          text NOT NULL,
  approver_role   text NOT NULL DEFAULT 'admin',
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN
                    ('pending','approved','rejected','cancelled','expired')),
  approver_id     uuid,
  approver_name   text,
  approved_at     timestamptz,
  approval_reason text,
  rejection_reason text,
  payload         jsonb NOT NULL DEFAULT '{}',
  actioned_at     timestamptz,
  action_result   jsonb,
  expires_at      timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  _version        integer NOT NULL DEFAULT 1,
  _last_editor    uuid,
  _last_synced_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_approval_requests_hospital ON public.approval_requests (hospital_id);

-- ============================================================================
-- SECTION 3 — PATIENTS (base table, reconstructed; verify vs live dump)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.patients (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id               uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  hospital_number           text,               -- MRN, e.g. GMH-PER-2026-00042 (mig 068)
  full_name                 text NOT NULL,
  surname                   text,
  other_names               text,
  age                       integer,
  date_of_birth             date,
  gender                    text,
  marital_status            text,
  blood_group               text,
  genotype                  text,
  nationality               text,
  state_of_origin           text,
  occupation                text,
  religion                  text,
  category                  text NOT NULL DEFAULT 'personal'
                            CHECK (category IN ('personal','family','emergency','anc','hmo')),
  address                   text,
  phone                     text,
  email                     text,
  photo_data                text,
  emergency_contact_name    text,
  emergency_contact_phone   text,
  next_of_kin_relationship  text,
  next_of_kin_address       text,
  consultant                text,                 -- mig 004
  hmo_provider              text,
  hmo_id_code               text,                 -- mig 021
  hmo_plan                  text,
  hmo_number                text,
  hmo_coverage_percent      numeric,
  hmo_contract_id           uuid,                 -- mig 060 (FK added after hmo_contracts exists; see SECTION 9 trigger note)
  hmo_authorization_code    text,                 -- mig 051
  hmo_authorization_date    timestamptz,
  hmo_authorization_expires date,
  hmo_authorization_captured_by uuid,
  hmo_authorization_captured_at timestamptz,
  hmo_authorization_notes   text,
  anc_special_point         text,
  anc_date_of_booking       date,
  anc_indication            text,
  anc_lmp                   date,
  anc_edd                   date,
  anc_husband_name          text,
  anc_husband_occupation    text,
  anc_employer              text,
  anc_delivery_status       text,                 -- mig 103
  anc_delivery_date         date,
  status                    text NOT NULL DEFAULT 'stable'
                            CHECK (status IN ('stable','review','critical')),
  queue_status              text NOT NULL DEFAULT 'waiting',
  queue_updated_at          timestamptz,
  folder_expires_at         timestamptz,          -- mig 055
  folder_renewed_at         timestamptz,
  folder_renewed_by         uuid,
  folder_renewed_by_name    text,
  folder_renewal_count      integer NOT NULL DEFAULT 0,
  previous_folder_id        uuid REFERENCES public.patients(id),
  deleted_at                timestamptz,          -- soft delete (mig 064)
  deleted_by                uuid,
  created_by                uuid REFERENCES public.profiles(id),
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),
  _version                  integer NOT NULL DEFAULT 1,
  _last_editor              uuid,
  _last_synced_at           timestamptz DEFAULT now(),
  CONSTRAINT patients_hospital_number_unique UNIQUE (hospital_id, hospital_number)
);
CREATE INDEX IF NOT EXISTS idx_patients_hospital        ON public.patients (hospital_id);
CREATE INDEX IF NOT EXISTS idx_patients_updated_at      ON public.patients (updated_at);
CREATE INDEX IF NOT EXISTS idx_patients_hospital_number ON public.patients (hospital_number);

-- ============================================================================
-- SECTION 4 — BEDS, APPOINTMENTS, VITALS, ADMISSIONS
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.beds (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id    uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  section        text,
  bed_number     text NOT NULL,
  status         text NOT NULL DEFAULT 'available'
                 CHECK (status IN ('available','occupied','cleaning')),
  patient_name   text,
  doctor_name    text,
  admission_date date,
  diagnosis      text,
  billing_cleared  boolean NOT NULL DEFAULT false,
  pharmacy_cleared boolean NOT NULL DEFAULT false,
  doctor_signed    boolean NOT NULL DEFAULT false,
  ready            boolean,
  severity         text,
  created_by       uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  _version         integer NOT NULL DEFAULT 1,
  _last_editor     uuid,
  _last_synced_at  timestamptz DEFAULT now(),
  CONSTRAINT beds_hospital_number_unique UNIQUE (hospital_id, bed_number)
);
CREATE INDEX IF NOT EXISTS idx_beds_hospital   ON public.beds (hospital_id);
CREATE INDEX IF NOT EXISTS idx_beds_updated_at ON public.beds (updated_at);

CREATE TABLE IF NOT EXISTS public.appointments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id      uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id       uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  patient_name     text,
  doctor_name      text,
  appointment_time timestamptz NOT NULL,
  duration_minutes integer,
  reason           text,
  notes            text,
  status           text NOT NULL DEFAULT 'scheduled',
  created_by       uuid,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  _version         integer NOT NULL DEFAULT 1,
  _last_editor     uuid,
  _last_synced_at  timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_appointments_hospital   ON public.appointments (hospital_id);
CREATE INDEX IF NOT EXISTS idx_appointments_updated_at ON public.appointments (updated_at);
CREATE INDEX IF NOT EXISTS idx_appointments_patient    ON public.appointments (patient_id);

-- patient_vitals is the de-facto encounter table in this codebase
-- (hmo_claims.encounter_id logically points here — see cloud mig 095 v2 note).
CREATE TABLE IF NOT EXISTS public.patient_vitals (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id               uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id                uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  patient_name              text,
  assigned_doctor           uuid,
  urgency                   text NOT NULL DEFAULT 'Routine',
  status                    text NOT NULL DEFAULT 'waiting'
                            CHECK (status IN ('waiting','in_progress','completed')),
  recorded_at               timestamptz NOT NULL DEFAULT now(),
  temperature               text,
  blood_pressure            text,
  pulse_rate                text,
  respiratory_rate          text,
  spo2                      text,
  weight                    text,
  height                    text,
  nurse_notes               text,
  chief_complaints          text,
  observations              text,
  -- 14 consultation-history columns (cloud mig 059)
  history_presenting_complaint text,
  past_medical_history      text,
  past_surgical_history     text,
  drug_history              text,
  allergy_history           text,
  family_social_history     text,
  examination_findings      text,
  clinical_notes            text,
  treatment_plan            text,
  follow_up_notes           text,
  diagnosis                 text,
  symptoms                  jsonb NOT NULL DEFAULT '[]',
  diagnoses                 jsonb NOT NULL DEFAULT '[]',
  completed_at              timestamptz,
  completed_by              uuid,
  completed_by_name         text,
  created_by                uuid,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),
  _version                  integer NOT NULL DEFAULT 1,
  _last_editor              uuid,
  _last_synced_at           timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_patient_vitals_hospital   ON public.patient_vitals (hospital_id);
CREATE INDEX IF NOT EXISTS idx_patient_vitals_updated_at ON public.patient_vitals (updated_at);
CREATE INDEX IF NOT EXISTS idx_patient_vitals_patient    ON public.patient_vitals (patient_id);

CREATE TABLE IF NOT EXISTS public.admission_requests (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id         uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id          uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  doctor_id           uuid REFERENCES public.profiles(id),
  doctor_name         text,
  consultation_id     uuid REFERENCES public.patient_vitals(id),
  status              text NOT NULL DEFAULT 'pending'
                      CHECK (status IN ('pending','approved','converted','cancelled','rejected')),
  diagnosis           text,
  reason              text,
  admission_type      text,
  priority            text,
  requested_ward      text,
  requested_bed_type  text,
  expected_los        text,
  isolation_required  boolean,
  special_instructions text,
  clinical_notes      text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  _version            integer NOT NULL DEFAULT 1,
  _last_editor        uuid,
  _last_synced_at     timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_admission_requests_hospital   ON public.admission_requests (hospital_id);
CREATE INDEX IF NOT EXISTS idx_admission_requests_updated_at ON public.admission_requests (updated_at);

CREATE TABLE IF NOT EXISTS public.admission_timeline_events (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id         uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id          uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  admission_request_id uuid REFERENCES public.admission_requests(id) ON DELETE CASCADE,
  event_type          text,
  description         text,
  created_by          uuid,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  _version            integer NOT NULL DEFAULT 1,
  _last_editor        uuid,
  _last_synced_at     timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_adm_timeline_hospital   ON public.admission_timeline_events (hospital_id);
CREATE INDEX IF NOT EXISTS idx_adm_timeline_updated_at ON public.admission_timeline_events (updated_at);

CREATE TABLE IF NOT EXISTS public.admissions (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id          uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id           uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  admission_request_id uuid REFERENCES public.admission_requests(id),
  admission_number     text,
  admission_type       text,
  diagnosis            text,
  reason               text,
  ward                 text,
  bed_id               uuid REFERENCES public.beds(id),
  attending_doctor_id  uuid REFERENCES public.profiles(id),
  attending_doctor_name text,
  admitted_by          uuid REFERENCES public.profiles(id),
  admitted_at          timestamptz,
  status               text NOT NULL DEFAULT 'active'
                       CHECK (status IN ('active','discharged')),
  discharge_date       timestamptz,
  discharge_reason     text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  _version             integer NOT NULL DEFAULT 1,
  _last_editor         uuid,
  _last_synced_at      timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_admissions_hospital   ON public.admissions (hospital_id);
CREATE INDEX IF NOT EXISTS idx_admissions_updated_at ON public.admissions (updated_at);
CREATE INDEX IF NOT EXISTS idx_admissions_patient    ON public.admissions (patient_id);

-- ============================================================================
-- SECTION 5 — INVENTORY & PHARMACY ITEMS (before prescriptions)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.inventory_items (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id          uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  name                 text NOT NULL,
  category             text,
  quantity             integer NOT NULL DEFAULT 0,
  unit                 text,
  cost_price           numeric(14,2),
  selling_price        numeric(14,2),
  price                numeric(14,2),
  reorder_level        integer,
  requires_prescription boolean NOT NULL DEFAULT false,   -- mig 031
  expiry_date          date,
  batch_number         text,
  supplier             text,
  created_by           uuid,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  _version             integer NOT NULL DEFAULT 1,
  _last_editor         uuid,
  _last_synced_at      timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_inventory_hospital   ON public.inventory_items (hospital_id);
CREATE INDEX IF NOT EXISTS idx_inventory_updated_at ON public.inventory_items (updated_at);

CREATE TABLE IF NOT EXISTS public.pharmacy_items (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  name        text,
  quantity    integer NOT NULL DEFAULT 0,
  unit_price  numeric(14,2),
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  _version    integer NOT NULL DEFAULT 1,
  _last_editor uuid,
  _last_synced_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pharmacy_items_hospital ON public.pharmacy_items (hospital_id);

-- ============================================================================
-- SECTION 6 — PRESCRIPTIONS & MEDICATION ADMINISTRATION
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.prescriptions (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id        uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id         uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  patient_name       text,
  patient_vitals_id  uuid REFERENCES public.patient_vitals(id),
  encounter_id       uuid,                     -- = patient_vitals.id (legacy alias)
  doctor_id          uuid REFERENCES public.profiles(id),
  inventory_item_id  uuid REFERENCES public.inventory_items(id),
  drug_name          text NOT NULL,
  dosage             text,
  route              text,
  frequency          text,
  duration           text,
  quantity           text,
  instructions       text,
  availability_status text NOT NULL DEFAULT 'AVAILABLE',
  stock_at_prescription numeric DEFAULT 0,
  status             text NOT NULL DEFAULT 'active'
                     CHECK (status IN ('draft','active','dispensed','cancelled')),
  prescribed_at      timestamptz,
  created_by         uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  _version           integer NOT NULL DEFAULT 1,
  _last_editor       uuid,
  _last_synced_at    timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_prescriptions_hospital   ON public.prescriptions (hospital_id);
CREATE INDEX IF NOT EXISTS idx_prescriptions_updated_at ON public.prescriptions (updated_at);
CREATE INDEX IF NOT EXISTS idx_prescriptions_patient    ON public.prescriptions (patient_id);

CREATE TABLE IF NOT EXISTS public.pharmacy_requests (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id         uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id          uuid REFERENCES public.patients(id) ON DELETE CASCADE,
  patient_name        text,
  prescription_id     uuid REFERENCES public.prescriptions(id) ON DELETE SET NULL,
  drug_name           text,
  quantity            integer CHECK (quantity > 0),
  request_text        text NOT NULL,
  priority            text NOT NULL DEFAULT 'routine'
                      CHECK (priority IN ('routine','urgent','stat')),
  notes               text,
  not_prescribed      boolean NOT NULL DEFAULT false,
  exceeds_remaining   boolean NOT NULL DEFAULT false,
  status              text NOT NULL DEFAULT 'requested'
                      CHECK (status IN ('requested','pending','dispensed','cancelled')),
  requested_by        uuid,
  requested_by_name   text,
  requested_by_role   text,
  dispensed_quantity  integer CHECK (dispensed_quantity IS NULL OR dispensed_quantity > 0),
  dispensed_by        uuid,
  dispensed_by_name   text,
  dispensed_at        timestamptz,
  dispensed_items     jsonb NOT NULL DEFAULT '[]',
  dispensed_notes     text,
  cancelled_by_name   text,
  cancelled_at        timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  _version            integer NOT NULL DEFAULT 1,
  _last_editor        uuid,
  _last_synced_at     timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pharmacy_requests_hospital   ON public.pharmacy_requests (hospital_id);
CREATE INDEX IF NOT EXISTS idx_pharmacy_requests_updated_at ON public.pharmacy_requests (updated_at);

CREATE TABLE IF NOT EXISTS public.pharmacy_orders (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id     uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  prescription_id uuid REFERENCES public.prescriptions(id) ON DELETE CASCADE,
  patient_id      uuid REFERENCES public.patients(id) ON DELETE CASCADE,
  patient_name    text,
  encounter_id    uuid,
  doctor_id       uuid,
  doctor_name     text,
  status          text NOT NULL DEFAULT 'pending_pharmacy',
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  _version        integer NOT NULL DEFAULT 1,
  _last_editor    uuid,
  _last_synced_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pharmacy_orders_hospital ON public.pharmacy_orders (hospital_id);

CREATE TABLE IF NOT EXISTS public.prescription_templates (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  name        text NOT NULL,
  category    text,
  medications jsonb NOT NULL DEFAULT '[]',
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  _version    integer NOT NULL DEFAULT 1,
  _last_editor uuid,
  _last_synced_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.patient_drug_charts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id     uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id      uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  prescription_id uuid REFERENCES public.prescriptions(id),   -- mig 004
  entry_date      date,
  entry_time      text,
  drug_name       text,
  dosage          text,
  route           text,
  frequency       text,
  duration        text,
  next_dose       text,                                        -- mig 004
  sign            text,                                        -- mig 004
  chart_status    text NOT NULL DEFAULT 'pending'
                  CHECK (chart_status IN ('pending','given')), -- mig 091
  status          text,                                        -- legacy live-DB column
  created_by      uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  _version        integer NOT NULL DEFAULT 1,
  _last_editor    uuid,
  _last_synced_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_drug_charts_hospital ON public.patient_drug_charts (hospital_id);
CREATE INDEX IF NOT EXISTS idx_drug_charts_patient  ON public.patient_drug_charts (patient_id);

CREATE TABLE IF NOT EXISTS public.medication_administrations (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id          uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id           uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  prescription_id      uuid REFERENCES public.prescriptions(id),
  patient_name         text,
  drug_name            text,
  dosage               text,
  route                text,
  frequency            text,
  instructions         text,
  administered_by      uuid,
  administered_by_name text,
  status               text NOT NULL DEFAULT 'administered',
  administered_at      timestamptz,
  notes                text,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  _version             integer NOT NULL DEFAULT 1,
  _last_editor         uuid,
  _last_synced_at      timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_med_admins_hospital   ON public.medication_administrations (hospital_id);
CREATE INDEX IF NOT EXISTS idx_med_admins_updated_at ON public.medication_administrations (updated_at);

CREATE TABLE IF NOT EXISTS public.patient_stock_records (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id               uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id                uuid REFERENCES public.patients(id) ON DELETE CASCADE,
  patient_name              text,
  item_type                 text CHECK (item_type IN ('inventory','pharmacy')),
  item_id                   uuid,                          -- nullable since mig 032
  item_name                 text,
  quantity_used             numeric,
  unit_price                numeric(14,2),
  total_price               numeric(14,2),
  reversed                  boolean NOT NULL DEFAULT false,        -- mig 102
  reversed_at               timestamptz,
  reversed_by               uuid,
  reversed_reason           text,
  voided_billable_charge_id uuid,
  linked_prescription_id    uuid,
  linked_pharmacy_request_id uuid,
  created_by                uuid,
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),
  _version                  integer NOT NULL DEFAULT 1,
  _last_editor              uuid,
  _last_synced_at           timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_stock_records_hospital ON public.patient_stock_records (hospital_id);

-- ============================================================================
-- SECTION 7 — LABORATORY & RADIOLOGY
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.lab_orders (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id        uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id         uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  patient_name       text,
  patient_vitals_id  uuid REFERENCES public.patient_vitals(id),
  test_name          text NOT NULL,
  test_code          text,
  sample_type        text,
  notes              text,
  priority           text,
  request_group      text,
  status             text NOT NULL DEFAULT 'requested',
  requested_at       timestamptz,
  created_by         uuid,
  estimated_price    numeric(14,2),
  hmo_amount         numeric(14,2),
  patient_amount     numeric(14,2),
  hmo_contract_id    uuid,
  requires_pre_auth  boolean,
  -- result workflow columns (mig 008)
  collected_at       timestamptz,
  collected_by       text,
  resulted_at        timestamptz,
  verified_by        text,
  result             text,
  result_notes       text,
  result_unit        text,
  reference_range    text,
  abnormal_flag      text,
  cancelled_at       timestamptz,
  cancel_reason      text,
  -- walk-in / verification columns (mig 057)
  request_number     text,
  request_origin     text NOT NULL DEFAULT 'doctor',
  payment_status     text NOT NULL DEFAULT 'not_required',
  requires_clinician_order boolean NOT NULL DEFAULT false,
  resulted_by        text,
  verified_at        timestamptz,
  previous_result    text,
  correction_reason  text,
  corrected_by       text,
  cancel_type        text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  _version           integer NOT NULL DEFAULT 1,
  _last_editor       uuid,
  _last_synced_at    timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_lab_orders_hospital   ON public.lab_orders (hospital_id);
CREATE INDEX IF NOT EXISTS idx_lab_orders_updated_at ON public.lab_orders (updated_at);
CREATE INDEX IF NOT EXISTS idx_lab_orders_patient    ON public.lab_orders (patient_id);

CREATE TABLE IF NOT EXISTS public.lab_tests (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id        uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id         uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  patient_name       text,
  test_name          text NOT NULL,
  status             text NOT NULL DEFAULT 'pending',
  result             text,
  requested_at       timestamptz,
  created_by         uuid,
  collected_at       timestamptz,
  collected_by       text,
  resulted_at        timestamptz,
  verified_by        text,
  result_notes       text,
  result_unit        text,
  reference_range    text,
  abnormal_flag      text,
  cancelled_at       timestamptz,
  cancel_reason      text,
  request_number     text,
  request_origin     text NOT NULL DEFAULT 'walk_in',
  payment_status     text NOT NULL DEFAULT 'not_required',
  sample_type        text,
  requires_clinician_order boolean NOT NULL DEFAULT false,
  resulted_by        text,
  verified_at        timestamptz,
  previous_result    text,
  correction_reason  text,
  corrected_by       text,
  cancel_type        text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  _version           integer NOT NULL DEFAULT 1,
  _last_editor       uuid,
  _last_synced_at    timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_lab_tests_hospital   ON public.lab_tests (hospital_id);
CREATE INDEX IF NOT EXISTS idx_lab_tests_updated_at ON public.lab_tests (updated_at);

CREATE TABLE IF NOT EXISTS public.radiology_scans (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id       uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id        uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  patient_name      text,
  modality          text,
  body_part         text,
  status            text NOT NULL DEFAULT 'requested',
  report            text,
  requested_at      timestamptz,
  created_by        uuid,
  referring_doctor  text,
  contrast_used     text,
  radiation_dose    text,
  technique         text,
  findings          text,
  impression        text,
  recommendation    text,
  scan_image_path   text,
  reported_by       uuid,
  reported_by_name  text,
  reported_at       timestamptz,
  sent_to_nurse     boolean NOT NULL DEFAULT false,       -- mig 089
  sent_to_nurse_at  timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  _version          integer NOT NULL DEFAULT 1,
  _last_editor      uuid,
  _last_synced_at   timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_radiology_hospital ON public.radiology_scans (hospital_id);

-- ============================================================================
-- SECTION 8 — BILLING MASTER DATA (catalog before anything that prices it)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.service_catalog (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id   uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  code          text NOT NULL,
  name          text NOT NULL,
  description   text,
  sub_category  text,
  category      text NOT NULL
                CHECK (category IN ('consultation','lab','procedure','drug','bed',
                                    'service','anc_package','registration','other')),
  default_price numeric(14,2) NOT NULL DEFAULT 0 CHECK (default_price >= 0),
  default_cost  numeric(14,2) NOT NULL DEFAULT 0 CHECK (default_cost >= 0),
  unit          text,
  is_taxable    boolean NOT NULL DEFAULT false,
  tax_rate      numeric(5,2) NOT NULL DEFAULT 0 CHECK (tax_rate >= 0 AND tax_rate <= 100),
  sort_order    integer NOT NULL DEFAULT 0,
  is_active     boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  _version      integer NOT NULL DEFAULT 1,
  _last_editor  uuid,
  _last_synced_at timestamptz DEFAULT now(),
  CONSTRAINT service_catalog_hospital_code_unique UNIQUE (hospital_id, code)
);

CREATE TABLE IF NOT EXISTS public.price_lists (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id    uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  code           text NOT NULL,
  name           text NOT NULL,
  description    text,
  type           text NOT NULL DEFAULT 'standard'
                 CHECK (type IN ('standard','hmo','staff','corporate','charity','custom')),
  is_default     boolean NOT NULL DEFAULT false,
  is_active      boolean NOT NULL DEFAULT true,
  effective_from date,
  effective_to   date,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  _version       integer NOT NULL DEFAULT 1,
  _last_editor   uuid,
  _last_synced_at timestamptz DEFAULT now(),
  CONSTRAINT price_lists_hospital_code_unique UNIQUE (hospital_id, code)
);

CREATE TABLE IF NOT EXISTS public.price_list_items (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id       uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  price_list_id     uuid NOT NULL REFERENCES public.price_lists(id) ON DELETE CASCADE,
  service_catalog_id uuid NOT NULL REFERENCES public.service_catalog(id) ON DELETE CASCADE,
  price             numeric(14,2) NOT NULL DEFAULT 0 CHECK (price >= 0),
  coverage_percent  numeric(5,2) NOT NULL DEFAULT 0 CHECK (coverage_percent BETWEEN 0 AND 100),
  copay_percent     numeric(5,2) NOT NULL DEFAULT 0 CHECK (copay_percent BETWEEN 0 AND 100),
  copay_amount      numeric(14,2) NOT NULL DEFAULT 0 CHECK (copay_amount >= 0),
  is_excluded       boolean NOT NULL DEFAULT false,
  prior_auth_required boolean NOT NULL DEFAULT false,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  _version          integer NOT NULL DEFAULT 1,
  _last_editor      uuid,
  _last_synced_at   timestamptz DEFAULT now(),
  CONSTRAINT price_list_items_unique UNIQUE (price_list_id, service_catalog_id)
);

CREATE TABLE IF NOT EXISTS public.hmo_contracts (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id              uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  payer_name               text NOT NULL,
  payer_type               text NOT NULL DEFAULT 'hmo'
                           CHECK (payer_type IN ('hmo','insurance','corporate','government')),
  contract_code            text NOT NULL,
  policy_prefix            text,
  contact_name             text,
  contact_phone            text,
  contact_email            text,
  address                  text,
  default_coverage_percent numeric(5,2) NOT NULL DEFAULT 0
                           CHECK (default_coverage_percent BETWEEN 0 AND 100),
  requires_pre_auth        boolean NOT NULL DEFAULT false,
  pre_auth_phone           text,
  pre_auth_email           text,
  price_list_id            uuid REFERENCES public.price_lists(id) ON DELETE SET NULL,
  effective_from           date,
  effective_to             date,
  is_active                boolean NOT NULL DEFAULT true,
  notes                    text,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  _version                 integer NOT NULL DEFAULT 1,
  _last_editor             uuid,
  _last_synced_at          timestamptz DEFAULT now(),
  CONSTRAINT hmo_contracts_hospital_code_unique UNIQUE (hospital_id, contract_code)
);

CREATE TABLE IF NOT EXISTS public.hmo_providers (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid REFERENCES public.hospitals(id) ON DELETE CASCADE,  -- NULL = system row
  slug        text NOT NULL,
  name        text NOT NULL,
  type        text NOT NULL DEFAULT 'private' CHECK (type IN ('public','private')),
  is_system   boolean NOT NULL DEFAULT false,
  is_active   boolean NOT NULL DEFAULT true,
  sort_order  integer NOT NULL DEFAULT 100,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  _version    integer NOT NULL DEFAULT 1,
  _last_editor uuid,
  _last_synced_at timestamptz DEFAULT now(),
  CONSTRAINT hmo_providers_hospital_slug_unique UNIQUE (hospital_id, slug)
);

CREATE TABLE IF NOT EXISTS public.hospital_payment_methods (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id                 uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  code                        text NOT NULL,
  label                       text NOT NULL,
  requires_reference          boolean NOT NULL DEFAULT false,
  reconciles_to_cash_drawer   boolean NOT NULL DEFAULT false,
  sort_order                  integer NOT NULL DEFAULT 0,
  is_active                   boolean NOT NULL DEFAULT true,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now(),
  _version                    integer NOT NULL DEFAULT 1,
  _last_editor                uuid,
  _last_synced_at             timestamptz DEFAULT now(),
  CONSTRAINT hospital_payment_methods_unique UNIQUE (hospital_id, code)
);

CREATE TABLE IF NOT EXISTS public.expense_vendors (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id  uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  name         text NOT NULL,
  vendor_type  text NOT NULL DEFAULT 'supplier'
               CHECK (vendor_type IN ('supplier','utility','contractor','staff','government','other')),
  contact_name text,
  phone        text,
  email        text,
  address      text,
  bank_name    text,
  account_name text,
  account_number text,
  sort_code    text,
  tax_id       text,
  notes        text,
  is_active    boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  _version     integer NOT NULL DEFAULT 1,
  _last_editor uuid,
  _last_synced_at timestamptz DEFAULT now(),
  CONSTRAINT expense_vendors_hospital_name_unique UNIQUE (hospital_id, name)
);

-- hospital_expenses — NEVER created by any surviving cloud migration (its
-- migration 032 is a 1-byte stub). Shape reconstructed from client usage
-- (Billing Expenses tab) + the recurring_expenses CHECK list (mig 053).
CREATE TABLE IF NOT EXISTS public.hospital_expenses (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id      uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  category         text NOT NULL
                   CHECK (category IN ('Salaries & Wages','Rent','Utilities',
                          'Medical Supplies','Office Supplies','Equipment Purchase',
                          'Equipment Maintenance','Cleaning & Hygiene',
                          'Transport / Fuel','Bank Charges','Marketing','Miscellaneous')),
  description      text NOT NULL,
  amount           numeric(14,2) NOT NULL CHECK (amount > 0),
  payment_method   text NOT NULL DEFAULT 'Cash'
                   CHECK (payment_method IN ('Cash','Bank Transfer','POS','Cheque','Other')),
  reference_number text,
  paid_at          timestamptz,
  recorded_by      uuid,
  recorded_by_name text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  _version         integer NOT NULL DEFAULT 1,
  _last_editor     uuid,
  _last_synced_at  timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_hospital_expenses_hospital ON public.hospital_expenses (hospital_id);

CREATE TABLE IF NOT EXISTS public.document_sequences (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  doc_type    text NOT NULL,
  fiscal_year integer NOT NULL,
  prefix      text NOT NULL DEFAULT '',
  next_value  integer NOT NULL DEFAULT 1,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT document_sequences_unique UNIQUE (hospital_id, doc_type, fiscal_year)
);

-- ============================================================================
-- SECTION 9 — BILLING TRANSACTIONS (wallets → invoices → payments → plans)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.patient_wallets (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id  uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  balance     numeric(14,2) NOT NULL DEFAULT 0 CHECK (balance >= 0),
  currency    text NOT NULL DEFAULT 'NGN',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  _version    integer NOT NULL DEFAULT 1,
  _last_editor uuid,
  _last_synced_at timestamptz DEFAULT now(),
  CONSTRAINT patient_wallets_patient_unique UNIQUE (patient_id)
);

-- Patients' HMO contract FK (defined here so the column in SECTION 3 gets
-- its constraint without a forward reference).
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'patients_hmo_contract_fk'
  ) THEN
    ALTER TABLE public.patients
      ADD CONSTRAINT patients_hmo_contract_fk
      FOREIGN KEY (hmo_contract_id) REFERENCES public.hmo_contracts(id) ON DELETE SET NULL;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.invoices (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id     uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id      uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  patient_name    text,
  invoice_number  text NOT NULL,
  invoice_type    text NOT NULL DEFAULT 'outpatient',          -- mig 041
  draft_status    text NOT NULL DEFAULT 'finalized',
  finalized_at    timestamptz,
  finalized_by    uuid,
  receipt_number  text,
  admission_id    uuid,
  approved_by     uuid,
  approved_at     timestamptz,
  approval_reason text,
  written_off_reason text,
  written_off_by  uuid,
  written_off_at  timestamptz,
  price_list_id   uuid,
  hmo_contract_id uuid,
  hmo_authorization_code text,
  subtotal        numeric(14,2) NOT NULL DEFAULT 0,
  amount          numeric(14,2) NOT NULL DEFAULT 0,
  discount        numeric(14,2) NOT NULL DEFAULT 0,
  tax             numeric(14,2) NOT NULL DEFAULT 0,
  grand_total     numeric(14,2) NOT NULL DEFAULT 0,
  hmo_provider    text,
  hmo_coverage_percent numeric,
  hmo_amount      numeric(14,2),
  patient_amount  numeric(14,2),
  amount_paid     numeric(14,2) NOT NULL DEFAULT 0,
  balance         numeric(14,2) NOT NULL DEFAULT 0,
  payment_method  text,
  status          text NOT NULL DEFAULT 'unpaid'
                  CHECK (status IN ('unpaid','partial','paid','cancelled','written_off')),  -- mig 107
  wallet_deduction numeric(14,2) NOT NULL DEFAULT 0,          -- mig 025
  wallet_id       uuid,
  due_date        date,                                       -- mig 096
  discount_type   text NOT NULL DEFAULT 'none'
                  CHECK (discount_type IN ('none','fixed','percent','item')),  -- mig 111
  discount_percent numeric(5,2) NOT NULL DEFAULT 0 CHECK (discount_percent BETWEEN 0 AND 100),
  discount_reason text,
  discount_approved_by uuid,
  discount_approved_at timestamptz,
  discount_approval_request_id uuid,
  created_by      uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  _version        integer NOT NULL DEFAULT 1,
  _last_editor    uuid,
  _last_synced_at timestamptz DEFAULT now(),
  CONSTRAINT invoices_hospital_number_unique UNIQUE (hospital_id, invoice_number)
);
CREATE INDEX IF NOT EXISTS idx_invoices_hospital   ON public.invoices (hospital_id);
CREATE INDEX IF NOT EXISTS idx_invoices_updated_at ON public.invoices (updated_at);
CREATE INDEX IF NOT EXISTS idx_invoices_patient    ON public.invoices (patient_id);

CREATE TABLE IF NOT EXISTS public.invoice_items (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id      uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  invoice_id       uuid NOT NULL REFERENCES public.invoices(id) ON DELETE CASCADE,
  item_name        text NOT NULL,
  category         text,
  quantity         numeric NOT NULL DEFAULT 1,
  unit_price       numeric(14,2) NOT NULL DEFAULT 0,
  total            numeric(14,2) NOT NULL DEFAULT 0,
  source_module    text,
  discount_amount  numeric(14,2) NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),   -- mig 111
  discount_percent numeric(5,2)  NOT NULL DEFAULT 0 CHECK (discount_percent BETWEEN 0 AND 100),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  _version         integer NOT NULL DEFAULT 1,
  _last_editor     uuid,
  _last_synced_at  timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_invoice_items_hospital ON public.invoice_items (hospital_id);
CREATE INDEX IF NOT EXISTS idx_invoice_items_invoice  ON public.invoice_items (invoice_id);

CREATE TABLE IF NOT EXISTS public.patient_wallet_transactions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id     uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id      uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  wallet_id       uuid NOT NULL REFERENCES public.patient_wallets(id) ON DELETE CASCADE,
  type            text NOT NULL CHECK (type IN ('deposit','charge','refund','adjustment')),
  amount          numeric(14,2) NOT NULL,
  balance_after   numeric(14,2) NOT NULL,
  method          text,
  reference       text,
  description     text,
  invoice_id      uuid,
  performed_by    uuid,
  performed_by_name text,
  notes           text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_wallet_txns_hospital ON public.patient_wallet_transactions (hospital_id);
CREATE INDEX IF NOT EXISTS idx_wallet_txns_wallet   ON public.patient_wallet_transactions (wallet_id);

CREATE TABLE IF NOT EXISTS public.payments (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id      uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  invoice_id       uuid REFERENCES public.invoices(id) ON DELETE SET NULL,
  patient_id       uuid REFERENCES public.patients(id) ON DELETE SET NULL,
  patient_name     text,
  amount           numeric(14,2) NOT NULL CHECK (amount > 0),
  method           text,
  received_by      uuid,
  received_by_name text,
  reference_number text,
  status           text NOT NULL DEFAULT 'completed'
                   CHECK (status IN ('completed','reversed')),
  reversed_by      uuid,
  reversed_by_name text,
  reversed_at      timestamptz,
  reversal_reason  text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  _version         integer NOT NULL DEFAULT 1,
  _last_editor     uuid,
  _last_synced_at  timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_payments_hospital   ON public.payments (hospital_id);
CREATE INDEX IF NOT EXISTS idx_payments_updated_at ON public.payments (updated_at);
CREATE INDEX IF NOT EXISTS idx_payments_invoice    ON public.payments (invoice_id);

CREATE TABLE IF NOT EXISTS public.payment_allocations (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id     uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  payment_id      uuid NOT NULL REFERENCES public.payments(id) ON DELETE CASCADE,
  invoice_id      uuid NOT NULL REFERENCES public.invoices(id) ON DELETE CASCADE,
  amount          numeric(14,2) NOT NULL CHECK (amount > 0),
  allocation_type text NOT NULL DEFAULT 'principal'
                  CHECK (allocation_type IN ('principal','adjustment')),
  allocated_at    timestamptz NOT NULL DEFAULT now(),
  allocated_by    uuid,
  allocated_by_name text,
  notes           text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_payment_allocations_hospital ON public.payment_allocations (hospital_id);

CREATE TABLE IF NOT EXISTS public.credit_notes (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id        uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  original_invoice_id uuid NOT NULL REFERENCES public.invoices(id) ON DELETE CASCADE,
  credit_note_number text NOT NULL,
  amount             numeric(14,2) NOT NULL CHECK (amount > 0),
  reason_code        text NOT NULL CHECK (reason_code IN
                      ('overcharge','service_not_rendered','hmo_short_payment',
                       'duplicate_charge','patient_dispute','pricing_error',
                       'goodwill','other')),
  reason_text        text NOT NULL,
  invoice_item_id    uuid,
  approved_by        uuid,
  approved_at        timestamptz,
  approval_reason    text,
  status             text NOT NULL DEFAULT 'draft'
                     CHECK (status IN ('draft','posted','reversed')),
  posted_at          timestamptz,
  posted_by          uuid,
  refund_method      text CHECK (refund_method IN ('cash','wallet','bank_transfer','none')),
  refund_reference   text,
  refunded_at        timestamptz,
  refunded_by        uuid,
  reversed_at        timestamptz,
  reversed_by        uuid,
  reversal_reason    text,
  wallet_transaction_id uuid,
  created_by         uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  _version           integer NOT NULL DEFAULT 1,
  _last_editor       uuid,
  _last_synced_at    timestamptz DEFAULT now(),
  CONSTRAINT credit_notes_hospital_number_unique UNIQUE (hospital_id, credit_note_number)
);

CREATE TABLE IF NOT EXISTS public.deposits (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id       uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id        uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  patient_name      text,
  admission_id      uuid,
  amount            numeric(14,2) NOT NULL CHECK (amount > 0),
  amount_allocated  numeric(14,2) NOT NULL DEFAULT 0 CHECK (amount_allocated >= 0),
  amount_refunded   numeric(14,2) NOT NULL DEFAULT 0 CHECK (amount_refunded >= 0),
  method            text NOT NULL DEFAULT 'Cash'
                    CHECK (method IN ('Cash','POS','Bank Transfer','Cheque','Wallet','Other')),
  reference_number  text,
  status            text NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending','partial','allocated','refunded')),
  allocated_invoice_id uuid,
  allocated_at      timestamptz,
  allocated_by      uuid,
  allocated_by_name text,
  refund_method     text CHECK (refund_method IN ('Cash','Bank Transfer','Wallet','Other')),
  refund_reference  text,
  refund_reason     text,
  refunded_at       timestamptz,
  refunded_by       uuid,
  refunded_by_name  text,
  received_by       uuid,
  received_by_name  text,
  received_at       timestamptz NOT NULL DEFAULT now(),
  notes             text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  _version          integer NOT NULL DEFAULT 1,
  _last_editor      uuid,
  _last_synced_at   timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_deposits_hospital ON public.deposits (hospital_id);

CREATE TABLE IF NOT EXISTS public.statement_runs (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id        uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id         uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  patient_name       text,
  statement_number   text NOT NULL,
  period_from        date NOT NULL,
  period_to          date NOT NULL,
  opening_balance    numeric(14,2) NOT NULL DEFAULT 0,
  total_invoiced     numeric(14,2) NOT NULL DEFAULT 0,
  total_paid         numeric(14,2) NOT NULL DEFAULT 0,
  total_refunded     numeric(14,2) NOT NULL DEFAULT 0,
  total_adjusted     numeric(14,2) NOT NULL DEFAULT 0,
  closing_balance    numeric(14,2) NOT NULL DEFAULT 0,
  invoice_count      integer NOT NULL DEFAULT 0,
  payment_count      integer NOT NULL DEFAULT 0,
  credit_note_count  integer NOT NULL DEFAULT 0,
  pdf_url            text,
  pdf_generated_at   timestamptz,
  pdf_generation_error text,
  generated_by       uuid,
  generated_by_name  text,
  generated_at       timestamptz NOT NULL DEFAULT now(),
  delivery_method    text CHECK (delivery_method IN ('printed','emailed','handed','downloaded')),
  delivered_at       timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT statement_runs_hospital_number_unique UNIQUE (hospital_id, statement_number)
);

CREATE TABLE IF NOT EXISTS public.billable_charges (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id         uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id          uuid REFERENCES public.patients(id) ON DELETE CASCADE,
  patient_name        text,
  source_module       text,
  source_transaction_id text,
  item_name           text NOT NULL,
  category            text,
  quantity            numeric NOT NULL DEFAULT 1,
  unit_price          numeric(14,2) NOT NULL DEFAULT 0,
  total               numeric(14,2) NOT NULL DEFAULT 0,
  status              text NOT NULL DEFAULT 'pending',
  created_by          uuid,
  catalog_code        text,
  service_catalog_id  uuid,
  price_list_id       uuid,
  hmo_contract_id     uuid,
  coverage_percent    numeric(5,2) NOT NULL DEFAULT 0,
  hmo_amount          numeric(14,2) NOT NULL DEFAULT 0,
  patient_amount      numeric(14,2) NOT NULL DEFAULT 0,
  hmo_authorization_code text,                    -- mig 045
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  _version            integer NOT NULL DEFAULT 1,
  _last_editor        uuid,
  _last_synced_at     timestamptz DEFAULT now(),
  CONSTRAINT billable_charges_source_txn_unique
    UNIQUE (hospital_id, source_transaction_id)
);
CREATE INDEX IF NOT EXISTS idx_billable_charges_hospital   ON public.billable_charges (hospital_id);
CREATE INDEX IF NOT EXISTS idx_billable_charges_updated_at ON public.billable_charges (updated_at);
CREATE INDEX IF NOT EXISTS idx_billable_charges_patient    ON public.billable_charges (patient_id);

CREATE TABLE IF NOT EXISTS public.payment_plans (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id       uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id        uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  invoice_id        uuid REFERENCES public.invoices(id) ON DELETE SET NULL,
  total_amount      numeric(14,2) NOT NULL CHECK (total_amount > 0),
  deposit_amount    numeric(14,2) NOT NULL DEFAULT 0,
  balance_amount    numeric(14,2) NOT NULL DEFAULT 0,
  installment_amount numeric(14,2) GENERATED ALWAYS AS
                    (round((total_amount - deposit_amount) / installment_count, 2)) STORED,
  installment_count integer NOT NULL CHECK (installment_count > 0),
  frequency         text NOT NULL DEFAULT 'monthly'
                    CHECK (frequency IN ('weekly','biweekly','monthly')),
  start_date        date NOT NULL DEFAULT CURRENT_DATE,
  end_date          date NOT NULL,
  next_due_date     date NOT NULL,
  status            text NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active','completed','defaulted','cancelled')),
  approved_by       uuid,
  approved_at       timestamptz,
  notes             text,
  created_by        uuid,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  _version          integer NOT NULL DEFAULT 1,
  _last_editor      uuid,
  _last_synced_at   timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_payment_plans_hospital ON public.payment_plans (hospital_id);

CREATE TABLE IF NOT EXISTS public.payment_plan_installments (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id  uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  plan_id      uuid NOT NULL REFERENCES public.payment_plans(id) ON DELETE CASCADE,
  installment_no integer NOT NULL,
  due_date     date NOT NULL,
  amount_due   numeric(14,2) NOT NULL,
  amount_paid  numeric(14,2) NOT NULL DEFAULT 0,
  payment_id   uuid,
  paid_at      timestamptz,
  status       text NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending','partial','paid','overdue')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  _version     integer NOT NULL DEFAULT 1,
  _last_editor uuid,
  _last_synced_at timestamptz DEFAULT now(),
  CONSTRAINT payment_plan_installments_unique UNIQUE (plan_id, installment_no)
);

CREATE TABLE IF NOT EXISTS public.invoice_reminders (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id       uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id        uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  invoice_id        uuid REFERENCES public.invoices(id) ON DELETE SET NULL,
  payment_plan_id   uuid REFERENCES public.payment_plans(id) ON DELETE SET NULL,
  reminder_type     text NOT NULL DEFAULT 'invoice'
                    CHECK (reminder_type IN ('invoice','payment_plan','deposit_due','final_demand')),
  channel           text NOT NULL DEFAULT 'sms' CHECK (channel IN ('sms','email','both')),
  phone_number      text,
  email_address     text,
  message_body      text NOT NULL,
  amount_outstanding numeric(14,2) NOT NULL,
  days_overdue      integer NOT NULL DEFAULT 0,
  status            text NOT NULL DEFAULT 'queued'
                    CHECK (status IN ('queued','sent','delivered','failed','cancelled')),
  gateway_message_id text,
  gateway_response  jsonb,
  error_message     text,
  sent_by           uuid,
  sent_at           timestamptz,
  delivered_at      timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  _version          integer NOT NULL DEFAULT 1,
  _last_editor      uuid,
  _last_synced_at   timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_invoice_reminders_hospital ON public.invoice_reminders (hospital_id);

CREATE TABLE IF NOT EXISTS public.invoice_reminder_templates (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id   uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  name          text NOT NULL,
  reminder_type text NOT NULL DEFAULT 'invoice'
                CHECK (reminder_type IN ('invoice','payment_plan','deposit_due','final_demand')),
  template_body text NOT NULL,
  is_active     boolean NOT NULL DEFAULT true,
  created_at    timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT invoice_reminder_templates_unique UNIQUE (hospital_id, name)
);

CREATE TABLE IF NOT EXISTS public.invoice_writeoffs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id      uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id       uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  invoice_id       uuid REFERENCES public.invoices(id) ON DELETE SET NULL,
  payment_plan_id  uuid REFERENCES public.payment_plans(id) ON DELETE SET NULL,
  writeoff_amount  numeric(14,2) NOT NULL CHECK (writeoff_amount > 0),
  writeoff_type    text NOT NULL DEFAULT 'bad_debt'
                   CHECK (writeoff_type IN ('bad_debt','charity_care','administrative',
                          'insurance_shortfall','courtesy_adjustment')),
  reason           text NOT NULL,
  justification    text,
  status           text NOT NULL DEFAULT 'pending_approval'
                   CHECK (status IN ('pending_approval','approved','rejected','applied','cancelled')),
  requested_by     uuid NOT NULL,
  requested_at     timestamptz NOT NULL DEFAULT now(),
  approved_by      uuid,
  approved_at      timestamptz,
  rejected_reason  text,
  applied_at       timestamptz,
  approval_threshold numeric(14,2) NOT NULL DEFAULT 50000.00,
  requires_admin_approval boolean NOT NULL DEFAULT false,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  _version         integer NOT NULL DEFAULT 1,
  _last_editor     uuid,
  _last_synced_at  timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_invoice_writeoffs_hospital ON public.invoice_writeoffs (hospital_id);

-- ============================================================================
-- SECTION 10 — INSURANCE CLAIMS (HMO billing)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.insurance_claims (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id         uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id          uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  invoice_id          uuid,
  hmo_contract_id     uuid,
  claim_number        text,
  patient_name        text,
  hmo_provider        text,
  diagnosis           text,
  amount_claimed      numeric(14,2),
  amount_approved     numeric(14,2),
  status              text NOT NULL DEFAULT 'submitted'
                      CHECK (status IN ('submitted','queried','approved','paid',
                             'rejected','disputed','cancelled')),      -- mig 049
  shortfall_handling  text CHECK (shortfall_handling IN ('patient_balance','write_off','disputed')),
  submission_date     timestamptz,
  response_date       timestamptz,
  created_by          uuid,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  _version            integer NOT NULL DEFAULT 1,
  _last_editor        uuid,
  _last_synced_at     timestamptz DEFAULT now(),
  CONSTRAINT insurance_claims_hospital_number_unique UNIQUE (hospital_id, claim_number)
);
CREATE INDEX IF NOT EXISTS idx_insurance_claims_hospital ON public.insurance_claims (hospital_id);

CREATE TABLE IF NOT EXISTS public.claim_status_history (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id     uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  claim_id        uuid NOT NULL REFERENCES public.insurance_claims(id) ON DELETE CASCADE,
  from_status     text NOT NULL,
  to_status       text NOT NULL CHECK (to_status IN
                  ('submitted','queried','approved','paid','rejected','disputed','cancelled')),
  changed_by      uuid,
  changed_by_name text,
  changed_at      timestamptz NOT NULL DEFAULT now(),
  reason          text,
  metadata        jsonb,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_claim_status_hospital ON public.claim_status_history (hospital_id);

CREATE TABLE IF NOT EXISTS public.hmo_claims (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id     uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id      uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  invoice_id      uuid REFERENCES public.invoices(id) ON DELETE SET NULL,
  encounter_id    uuid,                      -- logically patient_vitals.id (no FK, mig 095 v3)
  hmo_provider    text NOT NULL,
  hmo_policy_no   text,
  hmo_member_id   text,
  claim_number    text,
  claim_type      text NOT NULL DEFAULT 'inpatient'
                  CHECK (claim_type IN ('inpatient','outpatient','emergency','day_case')),
  date_of_service date NOT NULL DEFAULT CURRENT_DATE,
  admission_date  timestamptz,
  discharge_date  timestamptz,
  diagnosis_codes text[] NOT NULL DEFAULT '{}',
  procedure_codes text[] NOT NULL DEFAULT '{}',
  total_claimed   numeric(14,2) NOT NULL DEFAULT 0 CHECK (total_claimed >= 0),
  pre_auth_code   text,
  status          text NOT NULL DEFAULT 'draft'
                  CHECK (status IN ('draft','submitted','acknowledged','processing',
                         'approved','partial_approved','rejected','paid','short_paid')),
  approved_amount numeric(14,2),
  paid_amount     numeric(14,2) NOT NULL DEFAULT 0,
  rejection_reason text,
  submission_date timestamptz,
  response_date   timestamptz,
  prepared_by     uuid,
  prepared_at     timestamptz NOT NULL DEFAULT now(),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  _version        integer NOT NULL DEFAULT 1,
  _last_editor    uuid,
  _last_synced_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_hmo_claims_hospital ON public.hmo_claims (hospital_id);

CREATE TABLE IF NOT EXISTS public.hmo_claim_line_items (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id         uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  claim_id            uuid NOT NULL REFERENCES public.hmo_claims(id) ON DELETE CASCADE,
  line_type           text NOT NULL CHECK (line_type IN
                       ('consultation','investigation','procedure','pharmacy',
                        'consumable','accommodation','other')),
  description         text NOT NULL,
  code                text,
  quantity            numeric(10,2) NOT NULL DEFAULT 1 CHECK (quantity > 0),
  unit_price          numeric(14,2) NOT NULL DEFAULT 0,
  total_price         numeric(14,2) GENERATED ALWAYS AS (quantity * unit_price) STORED,
  approved_quantity   numeric(10,2),
  approved_unit_price numeric(14,2),
  approved_total      numeric(14,2),
  rejection_reason    text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  _version            integer NOT NULL DEFAULT 1,
  _last_editor        uuid,
  _last_synced_at     timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_hmo_claim_lines_hospital ON public.hmo_claim_line_items (hospital_id);

-- ============================================================================
-- SECTION 11 — PHARMACY SALES
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.pharmacy_sales (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id      uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  sale_number      text NOT NULL,
  customer_name    text NOT NULL,
  customer_phone   text,
  items            jsonb NOT NULL DEFAULT '[]',
  subtotal         numeric(14,2) NOT NULL DEFAULT 0,
  discount         numeric(14,2) NOT NULL DEFAULT 0,
  tax              numeric(14,2) NOT NULL DEFAULT 0,
  total            numeric(14,2) NOT NULL DEFAULT 0,
  payment_method   text NOT NULL DEFAULT 'Cash'
                   CHECK (payment_method IN ('Cash','POS','Bank Transfer','Card','Other')),
  reference_number text,
  sale_type        text NOT NULL DEFAULT 'walk_in'
                   CHECK (sale_type IN ('walk_in','prescription')),
  patient_id       uuid REFERENCES public.patients(id) ON DELETE SET NULL,
  prescription_id  uuid REFERENCES public.prescriptions(id) ON DELETE SET NULL,
  status           text NOT NULL DEFAULT 'completed'
                   CHECK (status IN ('completed','refunded','voided')),
  refund_reason    text,
  refunded_by      uuid,
  refunded_by_name text,
  refunded_at      timestamptz,
  dispensed_by     uuid,
  dispensed_by_name text,
  notes            text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  _version         integer NOT NULL DEFAULT 1,
  _last_editor     uuid,
  _last_synced_at  timestamptz DEFAULT now(),
  CONSTRAINT pharmacy_sales_hospital_number_unique UNIQUE (hospital_id, sale_number)
);
CREATE INDEX IF NOT EXISTS idx_pharmacy_sales_hospital ON public.pharmacy_sales (hospital_id);

CREATE TABLE IF NOT EXISTS public.pharmacy_sale_counters (
  hospital_id uuid PRIMARY KEY REFERENCES public.hospitals(id) ON DELETE CASCADE,
  next_value  integer NOT NULL DEFAULT 1
);

-- ============================================================================
-- SECTION 12 — MATERNAL / ANC / DELIVERIES / THEATRE / DISCHARGE
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.anc_visits (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id       uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id        uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  visit_date        date NOT NULL DEFAULT CURRENT_DATE,
  gest_age_weeks    integer,
  bp_systolic       integer,
  bp_diastolic      integer,
  weight_kg         numeric(5,2),
  fundal_height_cm  numeric(5,1),
  fetal_heart_rate  integer,
  presentation      text,
  urine_protein     text,
  urine_glucose     text,
  edema             text,
  notes             text,
  next_visit_date   date,
  performed_by      uuid,
  performed_by_name text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  _version          integer NOT NULL DEFAULT 1,
  _last_editor      uuid,
  _last_synced_at   timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_anc_visits_hospital ON public.anc_visits (hospital_id);

CREATE TABLE IF NOT EXISTS public.deliveries (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id            uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id             uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  delivery_date          date NOT NULL DEFAULT CURRENT_DATE,
  delivery_type          text NOT NULL CHECK (delivery_type IN
                          ('vaginal','c_section','assisted_vaginal','miscarriage','stillbirth')),
  labour_onset           text CHECK (labour_onset IN
                          ('spontaneous','induced','augmented','scheduled','n/a')),
  gestational_age_weeks  integer,
  labour_duration_hours  numeric(5,2),
  baby_gender            text CHECK (baby_gender IN ('male','female','ambiguous','unknown')),
  baby_weight_kg         numeric(5,3),
  apgar_1min             integer CHECK (apgar_1min BETWEEN 0 AND 10),
  apgar_5min             integer CHECK (apgar_5min BETWEEN 0 AND 10),
  baby_outcome           text CHECK (baby_outcome IN ('alive','stillbirth','neonatal_death')),
  complications          text,
  delivery_notes         text,
  birth_attendant_name   text,
  birth_attendant_role   text CHECK (birth_attendant_role IN ('doctor','midwife','nurse','other')),
  delivery_location      text,
  created_by             uuid,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  _version               integer NOT NULL DEFAULT 1,
  _last_editor           uuid,
  _last_synced_at        timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_deliveries_hospital ON public.deliveries (hospital_id);

CREATE TABLE IF NOT EXISTS public.theatre_cases (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id          uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id           uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  case_number          text,
  procedure_name       text NOT NULL,
  procedure_code       text,
  category             text CHECK (category IN ('elective','urgent','emergency')),
  laterality           text CHECK (laterality IN ('left','right','bilateral','n/a')),
  scheduled_start      timestamptz,
  scheduled_end        timestamptz,
  theatre_room         text,
  status               text NOT NULL DEFAULT 'scheduled' CHECK (status IN
                       ('scheduled','pre_op_assessment','in_theatre','recovery',
                        'completed','cancelled')),
  pre_op_diagnosis     text,
  pre_op_notes         text,
  asa_classification   text CHECK (asa_classification IN
                       ('I','II','III','IV','V','VI','n/a')),
  fasting_status       text CHECK (fasting_status IN ('fasted','not_fasted','unknown')),
  consent_obtained     boolean DEFAULT false,
  consent_obtained_by  uuid,
  surgeon_name         text,
  surgeon_id           uuid,
  anesthetist_name     text,
  anesthetist_id       uuid,
  scrub_nurse_name     text,
  circulating_nurse    text,
  anesthesia_type      text CHECK (anesthesia_type IN
                       ('general','spinal','epidural','local','regional','sedation','none')),
  anesthesia_notes     text,
  actual_start         timestamptz,
  actual_end           timestamptz,
  intra_op_findings    text,
  procedure_performed  text,
  complications        text,
  blood_loss_ml        integer,
  fluids_given_ml      integer,
  specimens_sent       text,
  implants_used        text,
  recovery_room_entry  timestamptz,
  recovery_room_exit   timestamptz,
  post_op_diagnosis    text,
  post_op_notes        text,
  disposition          text CHECK (disposition IN
                       ('home','ward','icu','hdw','transfer','death')),
  created_by           uuid,
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  _version             integer NOT NULL DEFAULT 1,
  _last_editor         uuid,
  _last_synced_at      timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_theatre_cases_hospital ON public.theatre_cases (hospital_id);

CREATE TABLE IF NOT EXISTS public.discharge_requests (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id              uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id               uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  admission_id             uuid,
  status                   text NOT NULL DEFAULT 'doctor_pending' CHECK (status IN
                           ('doctor_pending','nurse_pending','billing_pending',
                            'ready_for_discharge','discharged','cancelled')),
  discharge_type           text CHECK (discharge_type IN
                           ('home','transfer','ama','death','absconded')),
  working_diagnosis        text,
  admission_diagnosis      text,
  discharge_diagnosis      text,
  course_in_hospital       text,
  investigations           text,
  treatment_given          text,
  discharge_summary        text,
  follow_up_plan           text,
  follow_up_date           date,
  take_home_drugs          jsonb,
  is_deceased              boolean DEFAULT false,
  death_date               timestamptz,
  doctor_id                uuid,
  doctor_name              text,
  doctor_signed_at         timestamptz,
  nursing_discharge_notes  text,
  patient_condition_at_discharge text CHECK (patient_condition_at_discharge IN
                           ('stable','improved','unchanged','deteriorated','critical','deceased')),
  nurse_id                 uuid,
  nurse_name               text,
  nurse_signed_at          timestamptz,
  outstanding_balance      numeric(14,2),
  payment_status           text CHECK (payment_status IN
                           ('cleared','partial','outstanding','waived')),
  billing_notes            text,
  billing_staff_id         uuid,
  billing_staff_name       text,
  billing_signed_at        timestamptz,
  final_discharged_at      timestamptz,
  final_discharged_by      uuid,
  final_discharged_by_name text,
  created_by               uuid,
  created_at               timestamptz NOT NULL DEFAULT now(),
  updated_at               timestamptz NOT NULL DEFAULT now(),
  _version                 integer NOT NULL DEFAULT 1,
  _last_editor             uuid,
  _last_synced_at          timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_discharge_requests_hospital ON public.discharge_requests (hospital_id);

-- ============================================================================
-- SECTION 13 — STAFF MANAGEMENT
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.staff_credentials (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id      uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  staff_id         uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  credential_type  text NOT NULL CHECK (credential_type IN
                    ('medical_license','nursing_license','pharmacy_license',
                     'lab_scientist_license','specialist_registration',
                     'cpr_certification','other')),
  credential_number text NOT NULL,
  issuing_body     text,
  issue_date       date,
  expiry_date      date NOT NULL,
  document_path    text,
  is_verified      boolean NOT NULL DEFAULT false,
  verified_by      uuid REFERENCES public.profiles(id),
  verified_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  _version         integer NOT NULL DEFAULT 1,      -- tracked locally (cloud 097 missed this table)
  _last_editor     uuid,
  _last_synced_at  timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_staff_credentials_hospital ON public.staff_credentials (hospital_id);

CREATE TABLE IF NOT EXISTS public.staff_cme_records (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id     uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  staff_id        uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  course_title    text NOT NULL,
  provider        text,
  cme_hours       numeric(4,1) NOT NULL DEFAULT 0,
  completion_date date NOT NULL,
  certificate_path text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  _version        integer NOT NULL DEFAULT 1,       -- tracked locally (cloud 097 missed)
  _last_editor    uuid,
  _last_synced_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_staff_cme_hospital ON public.staff_cme_records (hospital_id);

CREATE TABLE IF NOT EXISTS public.staff_incidents (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id   uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  staff_id      uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  incident_type text NOT NULL CHECK (incident_type IN
                ('absenteeism','late_arrival','protocol_violation','patient_complaint',
                 'medication_error','equipment_damage','commendation','other')),
  severity      text NOT NULL DEFAULT 'minor' CHECK (severity IN ('minor','moderate','major')),
  description   text NOT NULL,
  incident_date date NOT NULL,
  reported_by   uuid REFERENCES public.profiles(id),
  resolved      boolean NOT NULL DEFAULT false,
  resolution_notes text,
  resolved_at   timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  _version      integer NOT NULL DEFAULT 1,          -- tracked locally (cloud 097 missed)
  _last_editor  uuid,
  _last_synced_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_staff_incidents_hospital ON public.staff_incidents (hospital_id);

CREATE TABLE IF NOT EXISTS public.staff_shift_attendance (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id    uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  staff_id       uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  shift_date     date NOT NULL,
  shift_type     text CHECK (shift_type IN ('morning','afternoon','night')),
  scheduled_start time,
  scheduled_end  time,
  actual_start   timestamptz,
  actual_end     timestamptz,
  status         text NOT NULL DEFAULT 'scheduled' CHECK (status IN
                 ('scheduled','present','late','absent','on_leave')),
  minutes_late   integer DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now(),
  _version       integer NOT NULL DEFAULT 1,
  _last_editor   uuid,
  _last_synced_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_staff_attendance_hospital ON public.staff_shift_attendance (hospital_id);

-- ============================================================================
-- SECTION 14 — CLINICAL KNOWLEDGE / REFERENCE / AI / REGULATORY
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.icd10_codes (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code        text NOT NULL UNIQUE,
  description text NOT NULL,
  chapter     text,
  category    text,
  is_active   boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now(),
  _version    integer NOT NULL DEFAULT 1,
  _last_editor uuid,
  _last_synced_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.notifiable_diseases (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  disease_name       text NOT NULL UNIQUE,
  icd10_code         text,
  is_active          boolean NOT NULL DEFAULT true,
  reporting_timeline text CHECK (reporting_timeline IN ('immediate','weekly','monthly'))
);

CREATE TABLE IF NOT EXISTS public.drug_interactions (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  drug_a_generic   text NOT NULL,
  drug_b_generic   text NOT NULL,
  severity         text NOT NULL CHECK (severity IN ('mild','moderate','severe','contraindicated')),
  mechanism        text,
  clinical_effect  text,
  management       text,
  created_at       timestamptz NOT NULL DEFAULT now(),
  _version         integer NOT NULL DEFAULT 1,
  _last_editor     uuid,
  _last_synced_at  timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.drug_allergy_classes (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  allergen               text NOT NULL UNIQUE,
  cross_reactive_classes text[] NOT NULL DEFAULT '{}',
  severity               text NOT NULL DEFAULT 'moderate'
                         CHECK (severity IN ('mild','moderate','severe','contraindicated')),
  clinical_note          text,
  _version               integer NOT NULL DEFAULT 1,
  _last_editor           uuid,
  _last_synced_at        timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.medication_safety_alerts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id      uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id       uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  consultation_id  uuid,
  prescription_id  uuid,
  alert_type       text NOT NULL CHECK (alert_type IN
                    ('drug_drug','drug_allergy','drug_condition','drug_lab',
                     'pregnancy','pediatric','renal_dose')),
  severity         text NOT NULL CHECK (severity IN ('soft','hard')),
  drug_name        text NOT NULL,
  interacting_with text,
  mechanism        text,
  recommendation   text,
  was_overridden   boolean NOT NULL DEFAULT false,
  override_reason  text,
  overridden_by    uuid,
  overridden_at    timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  _version         integer NOT NULL DEFAULT 1,
  _last_editor     uuid,
  _last_synced_at  timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_med_alerts_hospital ON public.medication_safety_alerts (hospital_id);

CREATE TABLE IF NOT EXISTS public.consultation_codes (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id      uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id       uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  consultation_id  uuid REFERENCES public.patient_vitals(id) ON DELETE CASCADE,
  code_type        text NOT NULL CHECK (code_type IN ('icd10','procedure','lab')),
  code             text NOT NULL,
  code_description text,
  is_ai_suggested  boolean NOT NULL DEFAULT false,
  is_accepted      boolean NOT NULL DEFAULT false,
  accepted_by      uuid REFERENCES public.profiles(id),
  accepted_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_consultation_codes_hospital ON public.consultation_codes (hospital_id);

CREATE TABLE IF NOT EXISTS public.ai_assessments (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id       uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id        uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  encounter_id      uuid,
  requested_by      uuid NOT NULL,
  requested_by_name text,
  requested_by_role text,
  assessment_type   text NOT NULL CHECK (assessment_type IN
                     ('triage','consultation','coding','documentation')),
  status            text NOT NULL DEFAULT 'completed',
  provider          text,
  model             text,
  prompt_version    text,
  rules_version     text,
  clinical_context  jsonb NOT NULL DEFAULT '{}',
  structured_output jsonb NOT NULL DEFAULT '{}',
  safety_warnings   jsonb NOT NULL DEFAULT '[]',
  documentation_draft text,
  error_kind        text,
  error_message     text,
  review_status     text CHECK (review_status IN ('accepted','modified','rejected')),
  reviewed_by       uuid,
  reviewed_by_name  text,
  reviewed_at       timestamptz,
  review_notes      text,
  requested_at      timestamptz NOT NULL DEFAULT now(),
  completed_at      timestamptz,
  duration_ms       integer,
  created_at        timestamptz NOT NULL DEFAULT now(),
  _version          integer NOT NULL DEFAULT 1,
  _last_editor      uuid,
  _last_synced_at   timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ai_assessments_hospital ON public.ai_assessments (hospital_id);

CREATE TABLE IF NOT EXISTS public.regulatory_reports (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id      uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  report_type      text NOT NULL CHECK (report_type IN
                    ('disease_surveillance','maternal_mortality','notifiable_diseases',
                     'immunization','birth_registration','death_registration',
                     'inpatient_statistics','outpatient_statistics','custom')),
  date_from        date NOT NULL,
  date_to          date NOT NULL,
  filters          jsonb,
  generated_by     uuid REFERENCES public.profiles(id),
  generated_by_name text,
  file_format      text CHECK (file_format IN ('excel','pdf','csv','preview')),
  row_count        integer,
  created_at       timestamptz NOT NULL DEFAULT now(),
  _version         integer NOT NULL DEFAULT 1,
  _last_editor     uuid,
  _last_synced_at  timestamptz DEFAULT now()
);

-- ============================================================================
-- SECTION 15 — TELEMEDECINE
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.virtual_consultations (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id       uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  appointment_id    uuid,
  patient_id        uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  patient_name      text,
  doctor_id         uuid NOT NULL REFERENCES public.profiles(id),
  doctor_name       text,
  status            text NOT NULL DEFAULT 'scheduled' CHECK (status IN
                     ('scheduled','waiting','in_progress','completed','cancelled','technical_failure')),
  room_id           text NOT NULL,
  scheduled_start   timestamptz,
  actual_start      timestamptz,
  actual_end        timestamptz,
  duration_seconds  integer,
  is_recorded       boolean NOT NULL DEFAULT false,
  recording_path    text,
  session_summary   text,
  connection_quality jsonb,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  _version          integer NOT NULL DEFAULT 1,
  _last_editor      uuid,
  _last_synced_at   timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_virtual_consultations_hospital ON public.virtual_consultations (hospital_id);

CREATE TABLE IF NOT EXISTS public.virtual_consultation_messages (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  virtual_consultation_id uuid NOT NULL REFERENCES public.virtual_consultations(id) ON DELETE CASCADE,
  sender_id              uuid,
  sender_type            text NOT NULL CHECK (sender_type IN ('doctor','patient','system')),
  message_type           text NOT NULL DEFAULT 'text' CHECK (message_type IN
                          ('text','system','file_share','prescription','lab_request')),
  content                text NOT NULL,
  created_at             timestamptz NOT NULL DEFAULT now(),
  _version               integer NOT NULL DEFAULT 1,   -- tracked locally (cloud 097 missed)
  _last_editor           uuid,
  _last_synced_at        timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_vc_messages_consultation ON public.virtual_consultation_messages (virtual_consultation_id);

-- ============================================================================
-- SECTION 16 — DUTY ROSTERS & AUDIT
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.rosters (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  month       integer NOT NULL CHECK (month BETWEEN 1 AND 12),
  year        integer NOT NULL,
  department  text,
  status      text NOT NULL DEFAULT 'draft',
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_rosters_hospital ON public.rosters (hospital_id);

CREATE TABLE IF NOT EXISTS public.roster_entries (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  roster_id   uuid NOT NULL REFERENCES public.rosters(id) ON DELETE CASCADE,
  staff_id    uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  roster_date date NOT NULL,
  shift_code  text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT roster_entries_unique UNIQUE (roster_id, staff_id, roster_date)
);
CREATE INDEX IF NOT EXISTS idx_roster_entries_hospital ON public.roster_entries (hospital_id);

CREATE TABLE IF NOT EXISTS public.audit_events (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL,               -- no FK, append-only by design (mig 007)
  facility_id uuid,
  actor_id    uuid,
  actor_role  text,
  actor_name  text,
  action      text NOT NULL,
  entity_type text NOT NULL,
  entity_id   uuid,
  patient_id  uuid,
  summary     text,
  metadata    jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),   -- mig 100
  _version    integer NOT NULL DEFAULT 1,
  _last_editor uuid,
  _last_synced_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_audit_events_hospital  ON public.audit_events (hospital_id);
CREATE INDEX IF NOT EXISTS idx_audit_events_action    ON public.audit_events (action);
CREATE INDEX IF NOT EXISTS idx_audit_events_patient   ON public.audit_events (patient_id);
CREATE INDEX IF NOT EXISTS idx_audit_events_created   ON public.audit_events (created_at);

-- ============================================================================
-- SECTION 17 — SAAS SUBSCRIPTIONS (platform side, mirrored read-only)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.subscription_plans (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug            text NOT NULL UNIQUE,
  name            text NOT NULL,
  description     text,
  monthly_price   numeric(12,2) NOT NULL DEFAULT 0,
  yearly_price    numeric(12,2) NOT NULL DEFAULT 0,
  currency        text NOT NULL DEFAULT 'NGN',
  included_facilities integer NOT NULL DEFAULT 1,
  additional_facility_monthly_price numeric(12,2) NOT NULL DEFAULT 0,
  additional_facility_yearly_price  numeric(12,2) NOT NULL DEFAULT 0,
  trial_days      integer NOT NULL DEFAULT 30,
  trial_eligible  boolean NOT NULL DEFAULT true,
  features        jsonb NOT NULL DEFAULT '[]',
  limits          jsonb NOT NULL DEFAULT '{}',
  active          boolean NOT NULL DEFAULT true,
  sort_order      integer NOT NULL DEFAULT 0,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.subscriptions (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id           uuid NOT NULL UNIQUE REFERENCES public.hospitals(id) ON DELETE CASCADE,
  plan_id               uuid NOT NULL REFERENCES public.subscription_plans(id),
  billing_cycle         text NOT NULL DEFAULT 'monthly' CHECK (billing_cycle IN ('monthly','yearly')),
  status                text NOT NULL DEFAULT 'trialing' CHECK (status IN
                        ('trialing','active','past_due','grace_period','expired','cancelled','suspended')),
  trial_start           date,
  trial_end             date,
  trial_used            boolean NOT NULL DEFAULT false,
  current_period_start  date,
  current_period_end    date,
  grace_period_end      date,
  cancel_at_period_end  boolean NOT NULL DEFAULT false,
  auto_renew            boolean NOT NULL DEFAULT false,
  facility_count_at_billing integer NOT NULL DEFAULT 1,
  last_verified_at      timestamptz NOT NULL DEFAULT now(),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  _version              integer NOT NULL DEFAULT 1,
  _last_editor          uuid,
  _last_synced_at       timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.subscription_payments (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  subscription_id uuid NOT NULL REFERENCES public.subscriptions(id) ON DELETE CASCADE,
  hospital_id     uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  plan_id         uuid NOT NULL REFERENCES public.subscription_plans(id),
  billing_cycle   text NOT NULL CHECK (billing_cycle IN ('monthly','yearly')),
  provider        text NOT NULL DEFAULT 'manual_bank_transfer',
  provider_reference text,
  amount          numeric(12,2) NOT NULL DEFAULT 0,
  currency        text NOT NULL DEFAULT 'NGN',
  status          text NOT NULL DEFAULT 'submitted' CHECK (status IN
                  ('submitted','verified','rejected','failed')),
  proof_note      text,
  proof_url       text,
  period_start    date,
  period_end      date,
  submitted_by    uuid,
  verified_by     uuid,
  verified_at     timestamptz,
  rejection_reason text,
  metadata        jsonb NOT NULL DEFAULT '{}',
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.notifications (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id  uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  recipient_id uuid,
  category     text NOT NULL DEFAULT 'subscription',
  title        text NOT NULL,
  body         text,
  action_url   text,
  severity     text NOT NULL DEFAULT 'info' CHECK (severity IN ('info','warning','critical')),
  metadata     jsonb NOT NULL DEFAULT '{}',
  email_status text NOT NULL DEFAULT 'pending' CHECK (email_status IN ('pending','sent','failed','skipped')),
  read_at      timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_notifications_hospital ON public.notifications (hospital_id);

CREATE TABLE IF NOT EXISTS public.platform_bank_accounts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  bank_name      text NOT NULL,
  account_name   text NOT NULL,
  account_number text NOT NULL,
  currency       text NOT NULL DEFAULT 'NGN',
  instructions   text,
  active         boolean NOT NULL DEFAULT true,
  sort_order     integer NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

-- ============================================================================
-- SECTION 18 — HOSPITAL SETTINGS & CREDIT CONTROL
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.hospital_registration_fees (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  category    text NOT NULL CHECK (category IN ('personal','family','emergency','anc','hmo')),
  amount      numeric(14,2) NOT NULL DEFAULT 0 CHECK (amount >= 0),
  is_active   boolean NOT NULL DEFAULT true,
  updated_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  _version    integer NOT NULL DEFAULT 1,
  _last_editor uuid,
  _last_synced_at timestamptz DEFAULT now(),
  CONSTRAINT hospital_reg_fees_unique UNIQUE (hospital_id, category)
);

CREATE TABLE IF NOT EXISTS public.message_channel_reads (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id  uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  user_id      uuid NOT NULL REFERENCES public.profiles(id) ON DELETE CASCADE,
  channel_type text NOT NULL,
  channel_key  text NOT NULL,
  last_read_at timestamptz NOT NULL DEFAULT now(),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  _version     integer NOT NULL DEFAULT 1,
  _last_editor uuid,
  _last_synced_at timestamptz DEFAULT now(),
  CONSTRAINT message_channel_reads_unique UNIQUE (hospital_id, user_id, channel_type, channel_key)
);

CREATE TABLE IF NOT EXISTS public.hospital_bank_accounts (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id    uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  bank_name      text NOT NULL,
  account_name   text NOT NULL,
  account_number text NOT NULL,
  sort_code      text,
  notes          text,
  active         boolean NOT NULL DEFAULT true,
  sort_order     integer NOT NULL DEFAULT 0,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  _version       integer NOT NULL DEFAULT 1,
  _last_editor   uuid,
  _last_synced_at timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.hospital_branding (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id           uuid NOT NULL UNIQUE REFERENCES public.hospitals(id) ON DELETE CASCADE,
  background_image_path text,
  background_enabled    boolean NOT NULL DEFAULT false,
  background_position   text NOT NULL DEFAULT 'center' CHECK (background_position IN ('center','top','bottom')),
  background_brightness numeric(5,2) NOT NULL DEFAULT 1.00 CHECK (background_brightness BETWEEN 0.50 AND 1.50),
  background_opacity    numeric(5,2) NOT NULL DEFAULT 0.60 CHECK (background_opacity BETWEEN 0 AND 1),
  background_size       text NOT NULL DEFAULT 'cover' CHECK (background_size IN ('cover','contain')),
  updated_by            uuid,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  _version              integer NOT NULL DEFAULT 1,
  _last_editor          uuid,
  _last_synced_at       timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.hospital_discount_settings (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id                 uuid NOT NULL UNIQUE REFERENCES public.hospitals(id) ON DELETE CASCADE,
  max_cashier_discount_percent numeric(5,2) NOT NULL DEFAULT 5.00 CHECK (max_cashier_discount_percent BETWEEN 0 AND 100),
  review_threshold_percent    numeric(5,2) NOT NULL DEFAULT 20.00 CHECK (review_threshold_percent BETWEEN 0 AND 100),
  max_invoice_discount_amount numeric(14,2) NOT NULL DEFAULT 0 CHECK (max_invoice_discount_amount >= 0),
  enable_item_discounts       boolean NOT NULL DEFAULT true,
  enable_invoice_discounts    boolean NOT NULL DEFAULT true,
  requires_reason             boolean NOT NULL DEFAULT true,
  approver_roles              text[] NOT NULL DEFAULT '{admin,owner}',
  updated_by                  uuid,
  created_at                  timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now(),
  _version                    integer NOT NULL DEFAULT 1,
  _last_editor                uuid,
  _last_synced_at             timestamptz DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.hospital_credit_control_rules (
  id                            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id                   uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  name                          text NOT NULL,
  description                   text,
  outstanding_balance_threshold numeric(14,2) NOT NULL DEFAULT 50000,
  oldest_invoice_age_days       integer NOT NULL DEFAULT 60,
  action                        text NOT NULL DEFAULT 'warn' CHECK (action IN ('warn','block','block_with_override')),
  override_roles                text[] NOT NULL DEFAULT '{admin,owner}',
  applies_to_all                boolean NOT NULL DEFAULT true,
  applies_to_categories         text[] NOT NULL DEFAULT '{}',
  is_active                     boolean NOT NULL DEFAULT true,
  created_by                    uuid,
  created_at                    timestamptz NOT NULL DEFAULT now(),
  updated_at                    timestamptz NOT NULL DEFAULT now(),
  _version                      integer NOT NULL DEFAULT 1,
  _last_editor                  uuid,
  _last_synced_at               timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_credit_rules_hospital ON public.hospital_credit_control_rules (hospital_id);

CREATE TABLE IF NOT EXISTS public.patient_credit_blocks (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id  uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id   uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  source       text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','rule_trigger','admin_override')),
  reason       text NOT NULL,
  blocked_by   uuid,
  blocked_by_name text,
  blocked_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz,
  lifted_at    timestamptz,
  lifted_by    uuid,
  lifted_by_name text,
  lift_reason  text,
  status       text NOT NULL DEFAULT 'active' CHECK (status IN ('active','lifted')),
  rule_id      uuid REFERENCES public.hospital_credit_control_rules(id) ON DELETE SET NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  _version     integer NOT NULL DEFAULT 1,
  _last_editor uuid,
  _last_synced_at timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_credit_blocks_hospital ON public.patient_credit_blocks (hospital_id);

CREATE TABLE IF NOT EXISTS public.hospital_vitals_limits (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  vital_name  text NOT NULL CHECK (vital_name IN
              ('temperature','systolic_bp','diastolic_bp','pulse_rate','respiratory_rate','spo2')),
  direction   text NOT NULL CHECK (direction IN ('low','high')),
  threshold   numeric(10,2) NOT NULL,
  severity    text NOT NULL CHECK (severity IN ('informational','warning','critical')),
  label       text,
  is_active   boolean NOT NULL DEFAULT true,
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  _version    integer NOT NULL DEFAULT 1,
  _last_editor uuid,
  _last_synced_at timestamptz DEFAULT now(),
  CONSTRAINT hospital_vitals_limits_unique UNIQUE (hospital_id, vital_name, direction, threshold)
);

CREATE TABLE IF NOT EXISTS public.patient_vitals_alerts (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id       uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  patient_id        uuid NOT NULL REFERENCES public.patients(id) ON DELETE CASCADE,
  patient_name      text,
  vitals_id         uuid,
  admission_id      uuid,
  bed_id            uuid,
  ward_section      text CHECK (ward_section IN ('private','general','icu')),
  severity          text NOT NULL CHECK (severity IN ('informational','warning','critical')),
  vital_name        text NOT NULL,
  vital_value       text NOT NULL,
  vital_unit        text,
  limit_value       numeric(10,2) NOT NULL,
  limit_direction   text NOT NULL CHECK (limit_direction IN ('low','high')),
  previous_value    text,
  previous_time     timestamptz,
  recorded_by       uuid,
  recorded_by_name  text,
  recorded_at       timestamptz NOT NULL,
  status            text NOT NULL DEFAULT 'active'
                    CHECK (status IN ('active','acknowledged','resolved')),
  acknowledged_by   uuid,
  acknowledged_by_name text,
  acknowledged_at   timestamptz,
  acknowledgement_note text,
  resolved_by       uuid,
  resolved_by_name  text,
  resolved_at       timestamptz,
  resolution_reason text,
  reason            text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  _version          integer NOT NULL DEFAULT 1,
  _last_editor      uuid,
  _last_synced_at   timestamptz DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_vitals_alerts_hospital ON public.patient_vitals_alerts (hospital_id);

CREATE TABLE IF NOT EXISTS public.hospital_role_permissions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  role        text NOT NULL CHECK (role IN
              ('owner','admin','doctor','nurse','front_desk','pharmacist','lab','billing','cmd','staff')),
  module      text NOT NULL CHECK (module IN
              ('overview','patients','reception','appointments','doctor','nursing','ipd',
               'admissions','handover','pharmacy','laboratory','radiology','inventory',
               'billing','insurance','reports','roster','messages','notifications','settings',
               'ai_diagnostics','anc_patients','hmo_patients','staff','delivery',
               'operating_theatre','discharge')),
  can_view    boolean NOT NULL DEFAULT true,
  can_create  boolean NOT NULL DEFAULT false,
  can_edit    boolean NOT NULL DEFAULT false,
  can_delete  boolean NOT NULL DEFAULT false,
  updated_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  _version    integer NOT NULL DEFAULT 1,
  _last_editor uuid,
  _last_synced_at timestamptz DEFAULT now(),
  CONSTRAINT hospital_role_permissions_unique UNIQUE (hospital_id, role, module)
);

-- ============================================================================
-- SECTION 19 — LOCAL SYNC INFRASTRUCTURE (local-only additions)
-- ============================================================================

-- Outbox v2: same shape as the Phase-0 spike plus worker bookkeeping.
CREATE TABLE IF NOT EXISTS public.sync_outbox (
  id            bigserial PRIMARY KEY,
  hospital_id   uuid NOT NULL,
  table_name    text NOT NULL,
  record_id     uuid NOT NULL,
  op            text NOT NULL CHECK (op IN ('insert','update','delete')),
  payload       jsonb NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  synced_at     timestamptz,
  attempt_count integer NOT NULL DEFAULT 0,
  last_error    text,
  claimed_at    timestamptz,
  batch_id      uuid
);
CREATE INDEX IF NOT EXISTS idx_outbox_pending ON public.sync_outbox (id) WHERE synced_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_outbox_table   ON public.sync_outbox (table_name, record_id);

-- Pull cursors (the cloud's sync_cursor table is per push; the local mirror
-- tracks the worker's pull position per table). direction: 'pull'.
CREATE TABLE IF NOT EXISTS public.sync_cursor (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id    uuid NOT NULL,
  table_name     text NOT NULL,
  direction      text NOT NULL DEFAULT 'pull',
  last_synced_at timestamptz NOT NULL DEFAULT now(),
  last_synced_by text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sync_cursor_unique UNIQUE (hospital_id, table_name, direction)
);

-- Applied-batch log: one row per worker batch (crash forensics + idempotency).
CREATE TABLE IF NOT EXISTS public.sync_applied_log (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id  uuid NOT NULL,
  direction    text NOT NULL CHECK (direction IN ('push','pull')),
  table_name   text NOT NULL,
  rows_applied integer NOT NULL DEFAULT 0,
  cursor_to    timestamptz,
  status       text NOT NULL DEFAULT 'ok' CHECK (status IN ('ok','failed','partial')),
  error        text,
  started_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz
);
CREATE INDEX IF NOT EXISTS idx_sync_applied_hospital ON public.sync_applied_log (hospital_id, started_at);

-- Local mirror of cloud sync_conflicts (mig 097 v2) so conflict records can
-- be created locally when the pull side refuses to clobber a newer local row.
CREATE TABLE IF NOT EXISTS public.sync_conflicts (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id     uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  table_name      text NOT NULL,
  record_id       uuid NOT NULL,
  client_version  integer NOT NULL,
  server_version  integer NOT NULL,
  client_data     jsonb NOT NULL,
  server_data     jsonb NOT NULL,
  base_data       jsonb,
  conflicting_fields text[] NOT NULL DEFAULT '{}',
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN
                  ('pending','resolved_theirs','resolved_mine','resolved_merge','discarded')),
  resolution_data jsonb,
  resolved_by     uuid,
  resolved_at     timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_sync_conflicts_pending ON public.sync_conflicts (hospital_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS public.sync_resolution_log (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hospital_id     uuid NOT NULL REFERENCES public.hospitals(id) ON DELETE CASCADE,
  conflict_id     uuid NOT NULL REFERENCES public.sync_conflicts(id) ON DELETE CASCADE,
  table_name      text NOT NULL,
  record_id       uuid NOT NULL,
  resolution_type text NOT NULL CHECK (resolution_type IN ('theirs','mine','merge','discard')),
  field_decisions jsonb NOT NULL,
  final_data      jsonb NOT NULL,
  resolved_by     uuid,
  resolved_at     timestamptz NOT NULL DEFAULT now()
);

-- Local MRN counter — restores the behaviour lost with empty migration 072
-- (auto hospital_number on patient insert). Format: {prefix}-{CAT}-{YYYY}-{seq}.
CREATE TABLE IF NOT EXISTS public.patient_mrn_counters (
  hospital_id uuid PRIMARY KEY REFERENCES public.hospitals(id) ON DELETE CASCADE,
  next_value  integer NOT NULL DEFAULT 1
);

CREATE OR REPLACE FUNCTION public.assign_patient_hospital_number()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_seq  integer;
  v_prefix text;
  v_cat  text;
BEGIN
  IF NEW.hospital_number IS NULL OR NEW.hospital_number = '' THEN
    UPDATE public.patient_mrn_counters
       SET next_value = next_value + 1
     WHERE hospital_id = NEW.hospital_id
    RETURNING next_value - 1 INTO v_seq;
    IF NOT FOUND THEN
      INSERT INTO public.patient_mrn_counters (hospital_id, next_value)
      VALUES (NEW.hospital_id, 2)
      ON CONFLICT (hospital_id) DO NOTHING;
      v_seq := 1;
    END IF;
    SELECT mrn_prefix INTO v_prefix FROM public.hospitals WHERE id = NEW.hospital_id;
    v_cat := upper(COALESCE(NEW.category, 'personal'));
    NEW.hospital_number := format('%s-%s-%s-%s',
      COALESCE(v_prefix, 'GMH'), v_cat, to_char(now(), 'YYYY'),
      lpad(v_seq::text, 6, '0'));
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_patients_hospital_number ON public.patients;
CREATE TRIGGER trg_patients_hospital_number
  BEFORE INSERT ON public.patients
  FOR EACH ROW EXECUTE FUNCTION public.assign_patient_hospital_number();

-- Schema version marker for the worker / ops checks.
CREATE TABLE IF NOT EXISTS public.schema_version (
  id         integer PRIMARY KEY,
  version    text NOT NULL,
  source     text NOT NULL DEFAULT 'schema-cloud-mirror.sql',
  applied_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO public.schema_version (id, version)
VALUES (1, '0d-mirror-1')
ON CONFLICT (id) DO UPDATE SET version = EXCLUDED.version, applied_at = now();

-- ============================================================================
-- SECTION 20 — TRIGGER ATTACHMENT (updated_at + _version) & FINAL INDEXES
-- ============================================================================

-- Attach set_updated_at to every table that HAS an updated_at column,
-- and bump_version to every table that HAS a _version column.
DO $$
DECLARE
  r record;
  has_updated boolean;
  has_version boolean;
BEGIN
  FOR r IN
    SELECT c.relname AS table_name, ns.nspname AS schema_name
    FROM pg_class c
    JOIN pg_namespace ns ON ns.oid = c.relnamespace
    WHERE c.relkind = 'table'
      AND ns.nspname = 'public'
      AND c.relname NOT IN ('schema_version','sync_outbox','sync_applied_log')
  LOOP
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = r.schema_name AND table_name = r.table_name AND column_name = 'updated_at'
    ) INTO has_updated;
    SELECT EXISTS (
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = r.schema_name AND table_name = r.table_name AND column_name = '_version'
    ) INTO has_version;

    IF has_updated THEN
      EXECUTE format('DROP TRIGGER IF EXISTS trg_%s_updated_at ON public.%I', r.table_name, r.table_name);
      EXECUTE format(
        'CREATE TRIGGER trg_%s_updated_at BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.set_updated_at()',
        r.table_name, r.table_name);
    END IF;
    IF has_version THEN
      EXECUTE format('DROP TRIGGER IF EXISTS trg_%s_version ON public.%I', r.table_name, r.table_name);
      EXECUTE format(
        'CREATE TRIGGER trg_%s_version BEFORE UPDATE ON public.%I FOR EACH ROW EXECUTE FUNCTION public.bump_version()',
        r.table_name, r.table_name);
    END IF;
  END LOOP;
END $$;

COMMIT;

-- ============================================================================
-- VERIFICATION (run after applying):
--   SELECT count(*) FROM information_schema.tables WHERE table_schema='public';
--   SELECT * FROM public.schema_version;
--   SELECT hospital_id, next_value FROM public.patient_mrn_counters;
-- Expected: ~85 tables (see docs/stage0d/02-DATABASE-COMPATIBILITY-REPORT.md
-- for the authoritative inventory and the live-dump verification procedure).
-- ============================================================================
