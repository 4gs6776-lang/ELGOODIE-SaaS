# STAGE 0D — Deliverable 8 of 8
# RISKS · OPEN QUESTIONS · ACCEPTANCE CRITERIA

---

## 1. Risk register (ranked)

| # | Risk | Likelihood | Impact | Mitigation | Owner action needed |
|---|---|---|---|---|---|
| R1 | Mirror schema drifts from live cloud schema (base tables reconstructed) | Medium | High | Column-by-column verification vs live dump is STAGE 1 GATE 1.1; mirror is marked RECONSTRUCTED until then | Send the schema dump |
| R2 | Cloud migration conflicts C1/C2 (`invoice_reminders`, `invoice_writeoffs`) break fresh replays or future edits | High (verified) | Medium | Patch proposal built; until applied, treat 092_revenue_cycle as the odd file out | Approve/apply patch §1–2 |
| R3 | 14 SECURITY DEFINER functions without search_path; dynamic-SQL in `record_conflict_resolution` | High (verified) | Medium–High | Patch §3–4 | Approve/apply |
| R4 | Service-role key misuse (sync worker) | Low | Critical | Key lives only in LAN `.env`; git-ignored; danger note in env template; key rotation documented | Rotate key if it ever leaves the box |
| R5 | 4 GB RAM exhaustion under load spikes (e.g. first full pull + dashboard simultaneously) | Low–Medium | Medium | Tuned PG config; worker pool 5; valve limits; nightly backups; upgrade path documented (RAM stick later) | None to start |
| R6 | Offline hard-deletes not replicated (no tombstones yet) | Medium | Medium | Deletes while offline are blocked in UI patterns; tombstone migration proposed (patch §6) | Approve tombstone DDL later |
| R7 | Sync queue jams (historic class of bugs: FK order, missing columns, RLS 42501) | Medium | Medium | Ordering + schema-retry + reconciliation + permission-capping already in the queue; worker adds claim leases + parked-error forensics | None |
| R8 | Conflict UX not visible (syncPatch was dead until patch 1; resolver not wired) | High | Medium | Patch 1 fixes the dead opener; wiring the resolver into the topbar is Stage 1.4 | Approve P3 recipe at 1.4 |
| R9 | Airtel 4G outage > 1 week with growing outbox | Low | Low | Outbox is durable in PG; `pendingSync` badge; prune policy; volume sized in deliverable 06 §3 | None |
| R10 | Empty-file losses elsewhere in repo not yet discovered | Medium | Medium | Full-tree empty-file scan DONE (this was deliverable of the error report); remaining losses require the live dump to prove | Dump review |

## 2. Open questions for the owner (blocking nothing until Stage 1)

1. **Q1 — Cloud freeze vs repair:** apply `patches/supabase-fixes-stage0d.sql`
   (C1–C5), or leave the cloud untouched and accept documented divergence?
2. **Q2 — `hospital_expenses`:** the cloud table was never created by any
   surviving migration, yet the app uses it daily. It evidently exists in the
   live DB (created out-of-repo). Confirm with the dump; the local mirror's
   reconstruction then gets verified rather than guessed.
3. **Q3 — MRN policy:** migration 072 (auto-MRN) is lost; the live cloud may
   still carry its trigger. The local mirror implements an equivalent
   (`patients_mrn_counters` + trigger). Confirm the live behaviour matches
   `{prefix}-{CATEGORY}-{YYYY}-{seq}` before first sync of patients.
4. **Q4 — Subscription lock offline:** fail-open accepted? (Recommendation:
   yes on LAN; emergency care must not be blocked by a stale subscription flag.)
5. **Q5 — EOD reconciliation:** add `cashier_reconciliations` locally (cloud
   never had it) or keep the modal print-only?

## 3. Acceptance criteria — Stage 0D deliverables (THIS stage)

| # | Criterion | Status |
|---|---|---|
| A1 | Authoritative schema recovered & inventoried with per-table source provenance | ✅ deliverable 02 + mirror file |
| A2 | Local server files generated complete (schema + sync worker), no packages added | ✅ `server/schema-cloud-mirror.sql`, `server/sync-worker.js` (syntax-verified; runtime boot awaits a local PG — honestly reported) |
| A3 | Existing-file changes delivered as patch portions with placement instructions, NOT full rewrites | ✅ `PATCHES.md` (5 patches + cleanup) |
| A4 | Errors in files reported exhaustively | ✅ `ERRORS-FOUND.md` |
| A5 | 5 Stage 0C clarifications resolved | ✅ deliverable 04 §2–§7 (tags [0C-1]…[0C-5]) + deliverable 05 §3 |
| A6 | Hardware/network feasibility with 4 GB re-evaluation | ✅ deliverable 06 |
| A7 | Offline capability of all 8 domains mapped file-by-file | ✅ deliverable 03 |
| A8 | Stage 1 plan gated per sub-stage | ✅ deliverable 07 |
| A9 | Read-only constraints respected (no SQL executed, no Supabase connection, no commits, no package installs) | ✅ verified by git status + this report |

## 4. Acceptance criteria — Stage 1 exit (for future reference)

1. LAN fully operational with internet physically disconnected for 24 h:
   registration → consultation → MAR → lab → pharmacy → billing → discharge
   → reports, on 3 concurrent devices.
2. Reconnect: outbox drains, cursors advance, zero duplicate financial rows
   (checked by `(hospital_id, invoice_number)` and `source_transaction_id`).
3. Conflict drill: two devices edit the same vitals row offline → one
   `sync_conflicts` row → resolved via UI → both devices converge.
4. Recovery drill: backup restore onto a clean PC; RTO ≤ 2 h.
5. Security checklist (deliverable 05 §6 items 1–5) closed.

## 5. Evidence trail for this stage

- Full-file reads: server/*, src/lib core, AuthContext, audit, cache, configs.
- Agent-assisted exhaustive reads (declared, not hidden): 124 migration
  files, 27 docs, all pages/components for the module map — every claim in
  these deliverables traces to a file+line in those reads.
- Worktree status: 5 files patched, 6 dead files deleted, 3 new artifacts +
  11 documents created. Nothing committed. Nothing pushed. No SQL executed.
