# STAGE 0D — ERRORS FOUND IN FILES (complete inventory, nothing assumed)

Every entry below was verified by reading the file and, where relevant, by
parsing it (`node --check` / esbuild) or by byte-level inspection. Nothing on
this list was "fixed silently": items the owner must decide about are marked
ACTION, items already patched are marked PATCHED, items that are cloud-side
are marked PROPOSAL (patch file, not executed).

---

## 1. Empty files — content lost in the original uploads (verified against git HEAD)

| # | File | Bytes | Consequence | Status |
|---|---|---|---|---|
| E1 | `001_schema.sql` (repo root) | 2 | Entire cloud base schema missing from repo (27 tables). Cannot rebuild cloud from repo. | PROPOSAL: verify vs live dump; mirror built for local side |
| E2 | `002_signup_policy.sql` | 2 | Signup/auth trigger policy lost | PROPOSAL (same as E1) |
| E3 | `supabase/seed.sql` | 1 | Seed data lost | PROPOSAL |
| E4 | `src/lib/db/localDb.js` | 1 | Empty module, **zero importers** (verified by grep) | PATCHED: deleted (dead scaffolding; git-recoverable) |
| E5 | `src/lib/db/syncEngine.js` | 1 | Empty module, **zero importers** | PATCHED: deleted |
| E6 | `public/sw.js` | 1 | 1-byte stub shadowing the real workbox service worker that `vite-plugin-pwa` generates (dist/sw.js is the valid generated one) | PATCHED: deleted (build regenerates the real sw.js) |
| E7 | `src/components/dashboard/DashboardOverview.legacy.jsx` | 0 | Empty legacy file, zero importers | PATCHED: deleted |
| E8 | migrations `031_hospital_registration_fees, 033, 034, 035, 036, 037, 038, 039, 040` | 0 | All 9 REBUILT by migration 066 (verified) — no action | OK (documented) |
| E9 | migration `032_hospital_expenses.sql` | 1 | `hospital_expenses` never created by any migration, but the Billing Expenses tab writes it daily → table exists only in the live DB | PROPOSAL: confirm in live dump; mirror contains the reconstruction |
| E10 | migrations `071_portal_hospital_list.sql`, `072_patient_mrn_auto_trigger.sql` | 0 | Portal hospital list + auto-MRN trigger lost. MRN auto-assignment is re-implemented locally (`patient_mrn_counters` + trigger in the mirror) | PROPOSAL (see deliverable 08 Q3) |
| E11 | root `Overview.jsx#U2060` + `Overview.jsx\u2060` (two files with invisible WORD-JOINER characters in the filenames) | 1460 each | Byte-identical duplicates (cmp verified); no import can reference these names; nothing imports them | PATCHED: both deleted |
| E12 | `src/PatientProfile.jsx.diff` | — | Stray patch note file, harmless, referenced by nothing | ACTION (owner): keep or delete |

## 2. Migration-folder defects (cloud-side; full analysis in deliverable 02 §4)

| # | Defect | Files | Status |
|---|---|---|---|
| E13 | 092_payment_plans v1 broken: subquery inside a GENERATED ALWAYS column (PostgreSQL forbids) + `REFERENCES public.users(id)` (table does not exist) | 092_payment_plans.sql | Superseded by v3 (verified); listed in CLEANUP doc |
| E14 | 092 v2 broken: still `public.users` FK | 092_payment_plans_v2.sql | Superseded by v3 |
| E15 | 094 v1: invalid `CREATE POLICY IF EXISTS` syntax; 094 v2: `users` FK; 094 v3: default-after-nondefault parameter order (42P13) | 094_invoice_writeoffs{,_v2,_v3}.sql | Superseded by v4 |
| E16 | 095 v1/v2: `users` FK / encounters FK on nonexistent tables | 095_hmo_claims{,_v2}.sql | Superseded by v3 |
| E17 | 097 v1: `FOREACH ... SLICE 1` on scalar loop var + `users` FK + tracks 4 table names that do not exist | 097_version_tracking.sql | Superseded by v2; the 4 missed tables are fixed in patch §7 proposal |
| E18 | 098 v1: `users` FK | 098_sync_resolution_log.sql | Superseded by v2 |
| E19 | LIVE CONFLICT: 092_revenue_cycle's 6-column `invoice_reminders` wins over 093's richer shape on fresh replay → `queue_reminder_for_invoice()` fails (missing columns + CHECK violation) | 092_revenue_cycle_automation.sql vs 093_invoice_reminders.sql | PROPOSAL patch §1 |
| E20 | LIVE CONFLICT: 092_revenue_cycle's simple `invoice_writeoffs` shape vs 094-v4 RPC expectations | same file vs 094 family | PROPOSAL patch §2 |
| E21 | Fresh-replay order failures: 056 alters `hospital_expenses` + master-data tables that do not exist yet; 049/064 call `next_document_number()` before 066 defines it; 069/070/078 need `patient_users` + `is_staff()` (never shipped) | 056, 049, 064, 069, 070, 078 | Documented; fix = live-dump-based rebuild, NOT replay |
| E22 | 14 SECURITY DEFINER functions lack `SET search_path`; `record_conflict_resolution()` dynamic SQL without table allow-list; sync-family RPCs lack explicit EXECUTE grants; `bump_version` never stamps `_last_editor` | 092/093/094/095/097/098 families | PROPOSAL patch §3–5 |
| E23 | Missing migration numbers 016, 017, 022, 023, 027, 073, 099 (gaps) | — | Historical gaps; no broken references found; OK (documented) |
| E24 | `invoices.finalized_by` written by 064 RPC but no migration ever adds the column (client tolerance layer silently drops it today) | 064 vs 041 | PROPOSAL patch §8 (add column) |

## 3. Client-code defects (browser side)

| # | Defect | File | Status |
|---|---|---|---|
| E25 | **IndexedDB version mismatch**: syncPatch opens the DB at v3 with its own opener while the main hook is at v5 → VersionError on every deployed device → `useSyncHealth`, queue viewer stats, retry/discard and conflict polling silently dead | src/lib/useOfflineTable.syncPatch.js:130 | **PATCHED (P1)** |
| E26 | `versionAwareUpsert`'s payload stripper deleted `hospital_id` → any upsert that INSERTS a new row could never satisfy RLS / NOT NULL | same file:109 | **PATCHED (P1)** |
| E27 | `versionAwareUpsert` is never called by `flushTableQueue` → conflict detection dormant; ALSO wiring it as-is would regress the queue (it bypasses schema-retry, billable_charges reconciliation, permission auto-discard) | src/lib/useOfflineTable.js (flush) | NOT patched deliberately — corrected recipe documented in PATCHES.md §P3 for Stage 1.4 decision |
| E28 | `writeAudit` inserts directly → **every audit event written offline is silently lost** (~40 call sites) | src/lib/audit.js | **PATCHED (P2)** |
| E29 | Offline cold start: reload with no internet → `loadProfileAndHospital` fails → profile/hospital null → whole dashboard dead despite full IndexedDB cache | src/context/AuthContext.jsx | **PATCHED (P3)** |
| E30 | `createClient(undefined, undefined)` when env vars missing → cryptic SDK error | src/lib/supabaseClient.js | **PATCHED (P5)** |
| E31 | env.example missing documented `SEED_EMAIL`/`SEED_PASSWORD` (server README known-limitation #7) + new sync-worker vars | env.example | **PATCHED (P4/P6)** |
| E32 | IPD approve/admit writes bypass the offline queue (direct Supabase calls inside an offline module) | src/pages/dashboard/IPD.jsx | ACTION: Stage 1.2 (contained change) |
| E33 | Dashboard "today" strip reads 4 tables directly → dead offline | src/pages/dashboard/Dashboard.jsx | ACTION: Stage 1.2 API port |
| E34 | DutyRoster + Facilities fully online-only | src/pages/dashboard/DutyRoster.jsx, Facilities.jsx | ACTION: Stage 1.3 |
| E35 | `Staff.jsx` uses `select('*')` on profiles (contradicts the app's own column discipline) | src/pages/dashboard/Staff.jsx | ACTION: Stage 1.1 |
| E36 | isOptimisticLockError matches any message containing "conflict"/"409"/"23505" → misclassifies duplicate-key reconciliations as version conflicts | src/lib/conflictResolver.js:210 | ACTION (with P3 wiring, Stage 1.4) — tightened version provided in PATCHES.md §P3 |

## 4. Verified NON-errors (checked so the owner does not "fix" them)

1. `server/seed.js` lines 15/20 and `server/public/index.html` line 23 looked
   like syntax errors in terminal output (`ospitalId])`, `}.cloud])`) —
   byte-level verification proves the real content is `[hospitalId])` and
   `}[h.cloud]);` (object indexed by health status). Both files pass
   `node --check`. The chat display mangles `[h` sequences; the FILES ARE
   CORRECT. Do not "fix" them.
2. The 396 "modified" paths in git status are mode-bit-only changes
   (100644→100755, 0 insertions/deletions) — same phenomenon explained and
   accepted in Stage 0B.
3. `dist/sw.js` is the valid workbox-generated service worker; the PWA build
   is healthy despite E6.
4. Duplicate migration numbers 028×2, 031×2, 091×2, 096×2, 097×3(realtime) are
   idempotent non-conflicts (verified per-pair).

## 5. Totals

- Verified defects: 36 (E1–E36) — 6 patched in client code, 6 dead files
  cleaned, 18 documented cloud-side with a ready patch proposal, 6 scheduled
  into Stage 1 with owner gating.
- False alarms disproven: 4 (Section 4).
