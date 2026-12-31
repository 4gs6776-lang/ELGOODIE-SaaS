# STAGE 0D — Deliverable 3 of 8
# OFFLINE MODULE COMPATIBILITY MATRIX — 8 domains, file-by-file

Method: every page/component/lib under `src/` was classified by its actual
data path — offline-capable (IndexedDB + queue), mixed, or online-only —
verified by reading the imports and call sites (no assumptions).

Legend: ✅ offline-capable · ⚠️ mixed · ❌ online-only (fails without internet)

---

## Domain A — Patient registration & records

| File | Tables | Verdict |
|---|---|---|
| pages/dashboard/Reception.jsx | patient_wallets, patient_wallet_transactions, hospital_registration_fees, billable_charges, patients (+realtime alerts) | ✅ |
| pages/dashboard/PatientProfile.jsx | patients, patient_vitals, prescriptions, pharmacy_items, invoices, admission_requests, patient_drug_charts, patient_stock_records | ✅ |
| components/PatientProfile.jsx | + admissions, pharmacy_requests, payments, credit_notes, deposits, lab_orders, lab_tests, radiology_scans, appointments | ✅ |
| components/PatientWallet.jsx | wallets + txns (+realtime) | ✅ |
| pages/dashboard/Dashboard.jsx | 9 offline hooks, but the "today" strip reads appointments/invoices/rosters/profiles **directly** | ⚠️ (strip dies offline) |
| lib/audit.js (writeAudit) | audit_events | ⚠️→✅ **FIXED in Stage 0D** (patch 2: offline rows park in the queue) |

**Gap:** Dashboard "today" strip + `writeAudit` direct writes. First is a
Stage 1 API port; second is fixed.

## Domain B — Doctor consultation & prescriptions

| File | Verdict | Notes |
|---|---|---|
| pages/dashboard/DoctorWorkbench.jsx | ✅ (12 offline hooks; realtime opt-in on 6) | 2 direct writes: `medication_safety_alerts` insert, `virtual_consultations` insert (telemed start) |
| pages/dashboard/Appointments.jsx | ✅ | appointments/patients/profiles offline |
| components/MedicationChart.jsx | ✅ | presentational |
| lib/clinicalData.js, clinicalContextBuilder.js, drugInteractionEngine.js, drugOptions.js | ✅ | pure client logic; reference data from offline tables (drug_interactions, drug_allergy_classes read with `hospitalId=null`) |
| lib/aiAssist.js | ❌ | `functions.invoke('ai-assist')`; direct `ai_assessments` reads; `consultation_codes` insert |
| pages/dashboard/AiDiagnostics.jsx + components/ai/* | ⚠️ | offline reads + online AI calls; review write-back direct |

**Gap:** AI assist is inherently online (Gemini edge function). Acceptable:
charting/prescribing fully offline; AI suggestions need internet.

## Domain C — Nursing observations & medication administration

| File | Verdict | Notes |
|---|---|---|
| pages/dashboard/Nursing.jsx | ✅ | 10 offline hooks incl. vitals limits/alerts |
| lib/vitalsAlerts.js | ✅ | pure threshold engine |
| hooks/useMedicationReminders.js | ✅ | local 30s polling, fully offline |
| pages/dashboard/IPD.jsx | ⚠️ | offline beds/alerts, but **admissions + admission_requests writes are direct Supabase calls** (bypass the queue) |

**Gap:** IPD approve/admit path dies offline. Stage 1.3 routes it through the
local API (single contained change, listed in the plan).

## Domain D — Laboratory & Radiology

| File | Verdict | Notes |
|---|---|---|
| pages/dashboard/Laboratory.jsx | ✅ | lab_tests/lab_orders/patients/billable_charges offline |
| pages/dashboard/Radiology.jsx | ✅ | radiology_scans offline |
| components/LabResultViewer.jsx, LabTestPicker.jsx | ✅ | presentational + offline catalog |
| components/RadiologyReportForm.jsx | ⚠️ | report text offline; **scan image upload → Storage fails** |
| lib/lab.js | ✅ | pure pipeline helpers |

**Gap:** image upload offline → Stage 1: local file drop-folder + deferred push.

## Domain E — Pharmacy & inventory

| File | Verdict | Notes |
|---|---|---|
| pages/dashboard/Pharmacy.jsx | ✅ | lazy offline: inventory, prescriptions, pharmacy_requests, pharmacy_sales |
| pages/dashboard/Inventory.jsx | ✅ | + patient_stock_records; Excel import is local parsing |
| pages/dashboard/Delivery.jsx | ✅ | deliveries offline |
| components/pharmacy/WalkInSaleModal.jsx | ⚠️ | sale row is offline-queued BUT sale number comes from **RPC `next_document_number`** → fails offline |
| components/SendToPharmacyModal.jsx | ✅ | + lib/pharmacyRequests.js pure math |

**Gap:** receipt numbering. FIXED for local operation: the mirror schema
ships a local `next_document_number()` SQL twin; Stage 1.2 wires the API.
Interim fallback while offline: modal already tolerates RPC failure? No —
it refuses to submit; Stage 1.2 is required before go-live for pharmacy.

## Domain F — Billing & payments

| File | Verdict | Notes |
|---|---|---|
| pages/dashboard/Billing.jsx | ⚠️ | 9 offline hooks; discount RPCs + direct invoice_items read online |
| components/CashierWorkspace.jsx | ✅ | full cashier flow offline (invoices, items, payments, wallets) |
| components/InvoiceViewer.jsx | ✅ | + hospital_bank_accounts |
| components/MultiInvoicePaymentModal.jsx | ❌ | refuses to write without RPC `allocate_payment` |
| components/PaymentPlans.jsx | ❌ | direct reads + RPC `create_payment_plan` |
| lib/billingService.js | ⚠️ | catalog hooks offline; 5 RPCs online |
| lib/multiInvoicePayment.js, lib/revenueCycle.js | ❌ | RPC wrappers |
| components/RevenueCycleManager.jsx | ✅ | payment_plans/reminders/writeoffs offline reads + realtime |
| components/WriteOffManager.jsx | ⚠️ | offline invoice_writeoffs; approve via RPC |
| components/CreditNoteModal.jsx, CreditControlRulesManager.jsx, ExpenseVendorManager.jsx, RecurringExpenseManager.jsx, ApprovalQueueModal.jsx, EndOfDayReconciliationModal.jsx | ✅ | (EOD modal reads a table that does not exist in cloud; local mirror may add it in Stage 1.5) |
| components/AgingDashboard.jsx | ❌ | revenueCycle reads + reminder dispatch (SMS) |

**Gap:** allocation/plans/write-off-approval/discounts need Stage 1.2 RPC
twins; SMS reminders stay cloud-only by design.

## Domain G — Admissions / IPD / wards / discharge

| File | Verdict | Notes |
|---|---|---|
| pages/dashboard/Admissions.jsx | ✅ | requests/admissions/beds/patients offline |
| pages/dashboard/IPD.jsx | ⚠️ | see Domain C |
| pages/dashboard/Discharge.jsx | ✅ | discharge_requests offline (+realtime) |
| pages/dashboard/ShiftHandover.jsx | ✅ | 9 offline hooks all `{realtime:true}`; direct rosters read for badge (⚠️ badge only) |
| pages/dashboard/DutyRoster.jsx | ❌ | all direct profiles/rosters/roster_entries — **no offline path** |
| pages/dashboard/Facilities.jsx | ❌ | direct CRUD (small admin surface) |
| pages/dashboard/OperatingTheatre.jsx | ✅ | theatre_cases offline |

**Gap:** DutyRoster is clinical-adjacent and fully online-only → Stage 1.3
migrates it to offline hooks (contained change; same hook API).

## Domain H — Staff / admin / audit / SaaS

| File | Verdict | Notes |
|---|---|---|
| pages/dashboard/Staff.jsx | ❌ | direct profiles + raw fetch to edge functions `create-staff`/`update-staff-login`; also `select('*')` on profiles |
| pages/dashboard/AuditLog.jsx | ✅ | audit_events offline |
| components/RolePermissionManager.jsx | ✅ | hospital_role_permissions |
| components/StaffCredentialManager.jsx, StaffCMEManager.jsx | ⚠️ | records offline; **document uploads → Storage fail** |
| components/StaffIncidentReport.jsx, StaffPerformanceDashboard.jsx | ✅ | |
| pages/dashboard/Settings.jsx | ⚠️ | bank accounts/fees offline; logo upload + hospital update + password change online |
| pages/dashboard/Reports.jsx, components/RegulatoryReports.jsx | ✅ | |
| pages/dashboard/Subscription.jsx, pages/owner/* | ❌ | SaaS platform surface stays cloud (by design) |

## Cross-cutting findings (verified)

1. **Auth cold start offline** — was fatal, **fixed** (patch 3, offline
   session cache in AuthContext).
2. **`useOfflineTable.syncPatch.js` opened IndexedDB at v3 vs v5** — sync
   health indicator/queue viewer/conflict polling silently dead on every
   deployed device — **fixed** (patch 1).
3. **`versionAwareUpsert` never wired into `flushTableQueue`** — conflict
   detection dormant. NOT wired in 0D (wiring it as-is would regress the
   queue: it bypasses schema-retry + reconciliation + permission capping).
   Corrected version + integration recipe documented in PATCHES.md §P3 for
   Stage 1.4 decision.
4. **One storage bucket for 6 unrelated file types** — works but naming is
   misleading; path-prefix RLS exists (mig 080). Local replacement = LAN
   file store in Stage 1.5.
5. **No TURN servers for WebRTC** — telemed fails on strict NAT even online.
   Deferred (not an offline concern).
6. **Subscription lock fails OPEN offline** (cached status). Acceptable for
   a single-hospital LAN with the owner's consent — documented in
   deliverable 05 §7.
