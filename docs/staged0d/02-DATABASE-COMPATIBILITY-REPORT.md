# STAGE 0D — Deliverable 2 of 8
# DATABASE COMPATIBILITY REPORT — authoritative schema recovery & inventory

Status: INVESTIGATION COMPLETE · Nothing was executed against any database.
Companion artifacts built from this report: `server/schema-cloud-mirror.sql`,
`patches/supabase-fixes-stage0d.sql` (proposal only).

---

## 1. Executive verdict

1. The repository **cannot rebuild the cloud database from scratch.** The base
   schema (`001_schema.sql`, 2 bytes; `002_signup_policy.sql`, 2 bytes;
   `supabase/seed.sql`, 1 byte) is empty **in git HEAD** — the uploads that
   created this repo lost their content. 27 base tables
   (hospitals, profiles, patients, appointments, beds, admissions,
   admission_requests, admission_timeline_events, billable_charges,
   insurance_claims, inventory_items, invoice_items, invoices, lab_orders,
   lab_tests, medication_administrations, messages, patient_drug_charts,
   patient_stock_records, patient_vitals, payments, pharmacy_items,
   pharmacy_orders, prescription_templates, prescriptions, radiology_scans,
   rosters, roster_entries) exist only in the live Supabase project.
2. **11 migration files are empty** and 2 more are 1-byte stubs. Eight of them
   were later rebuilt by migration 066 (verified). Three were NOT rebuilt:
   `032_hospital_expenses` (the `hospital_expenses` table — the app USES it),
   `071_portal_hospital_list`, `072_patient_mrn_auto_trigger` (auto-MRN lost).
3. **The migration folder is a battlefield of duplicates** (014×2, 028×2,
   031×2, 032×2, 091×2, 092×4, 093×2, 094×4, 095×4, 096×2, 097×3, 098×2).
   Within every family, a final working version exists (v2/v3/v4) whose DDL
   was extracted for the local mirror. Two live conflicts remain (§4).
4. The **authoritative schema was nonetheless recovered**: ~85 tables with
   columns, constraints, triggers and functions were reconstructed from the
   112 non-empty migrations + every client-side column reference, and shipped
   as `server/schema-cloud-mirror.sql`. **Gate:** before production cutover,
   verify against the owner's live dump (`pg_dump --schema-only`) — see §7.
5. **Do NOT replay the migration history** on any fresh database. A fresh
   lexicographic replay fails at 049/056/064/069/070/078 (missing objects),
   and the 092/093/094/095 families leave broken RPCs behind. The replay-safe
   path is 066→074→...→110 on top of a live dump, or the new mirror file for
   the LOCAL database only.

## 2. Recovery sources used (read in full)

| Source | Files | Yield |
|---|---|---|
| Migrations with content | 112 files in `supabase/migrations/` | 67 migration-created/alter families; all CHECK constraints; 30+ SECURITY DEFINER functions; realtime publication; triggers |
| Client code | ~120 files in `src/` | exact columns read/written per table; 15 RPC signatures; storage bucket usage |
| README corpus | 19 root READMEs + SEARCH_UPDATE.md + `src/docs/*` | phase history; 9-column mismatch list; RPC contract for `get_dashboard_summary` (28 keys); sync architecture claims |
| Phase-0 spike | `server/schema.sql`, `server/index.js` | local server baseline (6 tables) — kept untouched |

## 3. Master table inventory (post-migration state)

Legend: ✔ = present. "Ver" = has `_version/_last_editor/_last_synced_at`
(097 v2). "upd" = has `updated_at` (triggered). Full per-column DDL ships in
`server/schema-cloud-mirror.sql` (source of truth for the local build).

**A. Created by migrations (exact DDL available — 60+ tables):**
shift_handovers, handover_patients, handover_tasks (005, SBAR 091);
facilities, audit_events (007); subscription_plans, subscriptions,
subscription_payments, notifications (009); platform_bank_accounts (011);
ai_assessments (018, type widened 085); patient_wallets,
patient_wallet_transactions (024); pharmacy_sales (048 supersedes 031),
pharmacy_sale_counters (031); credit_notes (042); payment_allocations (043);
deposits (044); statement_runs (046); claim_status_history (050);
approval_requests (052); recurring_expenses (053);
hospital_credit_control_rules, patient_credit_blocks (054);
hospital_vitals_limits, patient_vitals_alerts (058); anc_visits (060);
hmo_providers (065, 30 seeded system rows); hospital_registration_fees,
message_channel_reads, service_catalog (+076, category widened 108),
price_lists, price_list_items, hmo_contracts, hospital_payment_methods,
expense_vendors, document_sequences (066 rebuilds the EMPTY 031/033/034/035/
036/037/038/039/040); hospital_role_permissions (067, widened 106);
hospital_bank_accounts (074); hospital_branding (079); staff_credentials
(081); staff_cme_records (082); staff_incidents (083); staff_shift_attendance
(084); icd10_codes, consultation_codes (085); regulatory_reports,
notifiable_diseases (086); virtual_consultations (087);
virtual_consultation_messages (088); drug_interactions, drug_allergy_classes,
medication_safety_alerts (090); payment_plans + payment_plan_installments
(092 v3 — v1/v2 broken by `public.users` FK and a subquery in a generated
column); invoice_reminders + invoice_reminder_templates (093);
invoice_writeoffs (094 v4 — v1 invalid policy syntax, v2 `users` FK, v3
default-after-nondefault param order); hmo_claims + hmo_claim_line_items
(095 v3); sync_conflicts (097 v2); sync_resolution_log (098 v2); sync_cursor
(100); deliveries (103); theatre_cases (104); discharge_requests (105);
hospital_discount_settings (111).

**B. Base tables altered by migrations (cloud-only DDL):**
patients (+004 consultant, +021 hmo_id_code, +051 hmo_authorization_* ×6,
+055 folder_renewal block, +060 hmo_contract_id, +064 deleted_at/deleted_by,
+068 hospital_number, +103 anc_delivery_*); invoices (+025 wallet columns,
+041 lifecycle ×13, +096 due_date, +107 status CHECK
unpaid|partial|paid|cancelled|written_off, +111 discount block);
invoice_items (+111 discount columns); payments (+026 reversal block);
patient_drug_charts (+004, +091 chart_status, 096 drops frequency/route
CHECKs); patient_vitals (+059 consultation ×13, +077 assigned_doctor
nullable); lab_orders/lab_tests (+008 result workflow ×10, +057 walk-in
×11); insurance_claims (+049 lifecycle ×28); radiology_scans (+089 report
×14); patient_stock_records (+032 item_id nullable, +102 reversal block);
pharmacy_requests (030 + 061 + 101 merged); hospitals (+007 timezone, +019
jurisdiction block, +028 logo_url); profiles (+007 facility_id, role CHECK
+cmd 013/020); beds/admissions/appointments/messages/admission_* (updated_at
added by 100); inventory_items (+031 requires_prescription);
billable_charges (+045 catalog block).

**C. Tables referenced by code but never created in this repo:**
`hospital_expenses` (orphan — client Billing Expenses tab writes it; rebuilt
in the local mirror from client usage), `cashier_reconciliations` (client
EndOfDay modal prints only; documented "table doesn't exist yet"),
`encounters` (does NOT exist — patient_vitals is the encounter table),
`patient_users` (portal; created by a migration not shipped here).

## 4. Migration conflicts that remain LIVE in the cloud

| Conflict | Files | Effect | Proposed resolution (NOT executed) |
|---|---|---|---|
| C1 | `092_revenue_cycle_automation.sql` vs `093_invoice_reminders.sql` | revenue_cycle's 6-column `invoice_reminders` wins on a fresh replay; 093's richer shape + `queue_reminder_for_invoice()` then fail (wrong columns + CHECK violation) | `patches/supabase-fixes-stage0d.sql` §1 rebuilds the table to the 093 shape with data preservation |
| C2 | `092_revenue_cycle_automation.sql` (writeoffs v1 shape) vs `094_*_v4.sql` | on the live DB v4's shape won (per CLEANUP doc); on a fresh replay revenue_cycle's 5-column shape wins and all v4 RPCs break | same patch §2 normalizes; adds the `is_owner()` bypass parity and EXECUTE grants |
| C3 | 14 SECURITY DEFINER functions lack `SET search_path` (092/093/094/095/097/098 families) | search-path hijack risk | patch §3 `ALTER FUNCTION ... SET search_path = public` (all 14) |
| C4 | `record_conflict_resolution()` builds dynamic UPDATE from `table_name` with no allow-list | definer-privilege surface | patch §4 adds table allow-list |
| C5 | `bump_version()` never stamps `_last_editor` | conflict attribution lost | patch §5 stamps `auth.uid()` |

## 5. Supabase service dependency map (do not assume — verified)

| Service | Dependency | Offline consequence |
|---|---|---|
| Auth | `signInWithPassword`, session in localStorage; **reload offline broke bootstrap** (patch 3 fixes) | Cold offline start now restores cached profile/hospital |
| Realtime | `supabase_realtime` publication: ~62 tables; client opt-in `realtime:true` | Nice-to-have on LAN; replaced by local WebSocket broadcast |
| Storage | ONE bucket `hospital-logos` used for logos, backgrounds, staff credential docs, CME certificates, radiology images, VC recordings (path-prefix isolation per mig 080) | Uploads fail offline → Stage 1: local file store + deferred push |
| Edge Functions | `ai-assist` (Gemini), `send-invoice-reminder` (Termii SMS), `create-staff`, `update-staff-login` (referenced, not in repo) | All internet-dependent; AI/SMS stay cloud-only |
| RPCs (15 verified call sites) | `next_document_number`, `allocate_payment`, `create_payment_plan`, `request_writeoff`, `approve_writeoff`, `queue_reminder_for_invoice`, `get_discount_settings`, `apply_invoice_discount`, `create_discount_approval_request`, `fetch_pending_conflicts`, `record_conflict_resolution`, `get_dashboard_summary`, `generate_hmo_claim_number`, `create_staff_member`, `lookup_portal_email` | Local twins required (built: `next_document_number`; planned: rest in Stage 1.2) |

## 6. Version columns coverage (canonical versioning — clarification ③)

097 v2 tracks 32 tables but silently skipped 4 real tables due to wrong
names in its array (`credentials`→staff_credentials, `staff_cme`→
staff_cme_records, `incident_reports`→staff_incidents,
`consultation_messages`→virtual_consultation_messages). The local mirror
tracks **all 36 correctly**, and the patch proposal extends the cloud side
to match. Tables with no `_version` (notifications, wallets ledger, audit
append rows pre-100, etc.) are append-only or single-writer; they sync by
`updated_at` and never conflict-merge.

## 7. Required owner actions before Stage 1 (no cost, read-only on your side)

1. **Live schema dump**: Supabase Dashboard → Database → Backups, or CLI:
   `supabase db dump --schema-only > live_schema.sql` — send to review.
   The mirror file's "RECONSTRUCTED" header comes off only after
   column-by-column comparison passes.
2. **Row counts** for capacity planning: `select relname, n_live_tup from
   pg_stat_user_tables order by 2 desc limit 30;`
3. **Decision**: accept the CLEANUP_DUPLICATE_MIGRATIONS deletion list plus
   C1/C2 normalization (patch file) — or leave the cloud frozen (local mirror
   diverges knowingly; documented).
