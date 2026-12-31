# STAGE 0D — BUILD REPORT (master report for everything built)

Stage 0D — Final Architecture & Database Readiness + build of the remaining
pieces. **READ-ONLY constraints honored:** no SQL executed anywhere, no
Supabase connection, no package installs, nothing committed or pushed, no
existing file regenerated wholesale. All work sits UNCOMMITTED in the
repository working tree, ready for your review.

---

## 1. Everything that was built

### 1.1 New complete files (local server — complete files as instructed)

| File | Size | What it is |
|---|---|---|
| `server/schema-cloud-mirror.sql` | ~121 KB, 96 CREATE TABLE statements | The complete local PostgreSQL operational schema: full mirror of the recovered Supabase schema (~85 replicated tables + CHECK constraints + FKs + indexes) plus local-only sync infrastructure (`sync_outbox` v2, `sync_cursor`, `sync_applied_log`, `sync_conflicts`, `sync_resolution_log`, `schema_version`) and the restored auto-MRN trigger (lost migration 072). Idempotent, PG16. Marked RECONSTRUCTED pending live-dump verification. |
| `server/sync-worker.js` | ~430 lines | Bidirectional cloud sync worker (Node 22, `pg` only — no new packages). PUSH: outbox drain with batch claiming (FOR UPDATE SKIP LOCKED + 5-min lease), idempotent PostgREST upserts, duplicate-409 adoption, permanent-4xx parking after 10 attempts. PULL: per-table incremental by `updated_at` with 5-min overlap, cursor committed in the same transaction as the data, full-pull reference tables, `_version` guard that never clobbers locally-newer rows and records `sync_conflicts` instead. Single-instance via advisory lock. Crash-safe by construction. |

Verification run: `node --check server/sync-worker.js` → OK. The SQL file was
byte-verified for mangling (367/367 "hospital" occurrences intact) and
structurally verified (96 CREATE TABLE, all FK targets declared before use,
trigger attachment loop scans `information_schema` at runtime). A live
PostgreSQL run was NOT possible in this sandbox (no PostgreSQL server
installed) — honestly reported, and it is the FIRST checklist item of
Stage 1.1.

### 1.2 Existing files changed — PORTIONS ONLY (full details in PATCHES.md)

| # | File | Change | Lines |
|---|---|---|---|
| P1a | `src/lib/useOfflineTable.js` | `openDB` exported (shared v5 opener) | +7 |
| P1b | `src/lib/useOfflineTable.syncPatch.js` | v3-vs-v5 VersionError fix + `hospital_id` no longer stripped | ~25 lines touched |
| P2 | `src/lib/audit.js` | offline-safe audit parking via the existing queue | +66 |
| P3 | `src/context/AuthContext.jsx` | offline cold-start restore (7-day cache, cleared on logout) | +66 |
| P4 | `src/lib/supabaseClient.js` | loud failure on missing env vars | +14 |
| P5 | `env.example` | seeder + sync-worker variables (incl. service-key danger note) | +20 |
| P6 | recipe only (NOT applied) | conflict-detection wiring — gated to Stage 1.4 with the exact code ready | — |

Every patched file re-verified with esbuild/`node --check` after editing.

### 1.3 Dead files removed (verified unreferenced; git-recoverable)

```
deleted: src/pages/dashboard/Overview.jsx#U2060          (duplicate, invisible char)
deleted: src/pages/dashboard/Overview.jsx⁠                (byte-identical duplicate)
deleted: src/components/dashboard/DashboardOverview.legacy.jsx   (empty)
deleted: src/lib/db/localDb.js                            (empty, zero importers)
deleted: src/lib/db/syncEngine.js                         (empty, zero importers)
deleted: public/sw.js                                     (1-byte stub; PWA build generates the real one)
```

### 1.4 Cloud repair proposal (NOT executed)

`patches/supabase-fixes-stage0d.sql` — 8 idempotent sections for the owner to
review: invoice_reminders conflict rebuild, invoice_writeoffs normalization,
search_path on 14 SECURITY DEFINER functions, record_conflict_resolution
allow-list + tenant re-check, `_last_editor` stamping, tombstones on 17
tables, version tracking for the 4 tables 097-v2 missed, `invoices.finalized_by`.

### 1.5 Documents (this folder)

| Deliverable | File |
|---|---|
| 1. Final Architecture | `01-FINAL-ARCHITECTURE.md` |
| 2. Database Compatibility Report | `02-DATABASE-COMPATIBILITY-REPORT.md` |
| 3. Offline Module Compatibility Matrix | `03-OFFLINE-MODULE-COMPATIBILITY-MATRIX.md` |
| 4. Sync Protocol Specification (resolves 0C clarifications 1–5) | `04-SYNC-PROTOCOL-SPECIFICATION.md` |
| 5. Security & Credentials Architecture | `05-SECURITY-AND-CREDENTIALS-ARCHITECTURE.md` |
| 6. Hardware & Network Feasibility (4 GB re-evaluation) | `06-HARDWARE-NETWORK-FEASIBILITY.md` |
| 7. Stage 1 Implementation Plan | `07-STAGE1-IMPLEMENTATION-PLAN.md` |
| 8. Risks / Open Questions / Acceptance | `08-RISKS-OPEN-QUESTIONS-ACCEPTANCE.md` |
| Error inventory (36 verified defects) | `ERRORS-FOUND.md` |
| Patch portions + placement instructions | `PATCHES.md` |
| THIS master report | `STAGE0D-BUILD-REPORT.md` |

## 2. How the files connect (the chain you asked me to verify end-to-end)

1. **Browser write (offline):** page → `useOfflineTable.addRecord` →
   `assertWriteAllowed` (subscriptionLock) → IndexedDB put (`_synced:false`)
   → online? direct Supabase write with schema-retry; failure → queue with
   classified error kind → `flushTableQueue` drains parent-first
   (TABLE_SYNC_ORDER) with twin reconciliation + permission capping.
2. **Browser write (Stage 1, LAN):** same hook → local API
   (`/api/tables/:t`) → local PG row + `sync_outbox` row in ONE transaction
   → WebSocket broadcast to other staff screens.
3. **Local → cloud:** `sync-worker.js` claims outbox batch → PostgREST
   upsert by client UUID → marks `synced_at` only after 2xx.
4. **Cloud → local:** worker pulls per table by `updated_at` cursor with
   overlap; `_version` guard; conflicts land in `sync_conflicts` (both
   sides); resolution UI = existing ConflictResolverModal + re-armed
   useSyncHealth (patch P1 makes it live again).
5. **Audit:** every mutation writes `audit_events` (local + queued; offline
   loss fixed by P2).
6. **Auth:** local argon2 login for LAN ops; Supabase session still drives
   the browser; offline reload now restores context (P3).

## 3. Errors found (headline view — full list in ERRORS-FOUND.md)

- 12 empty/lost files incl. the ENTIRE cloud base schema (`001_schema.sql`) —
  the reason the cloud cannot be rebuilt from the repo (live dump required).
- 8 broken superseded migrations (092 v1/v2, 094 v1–v3, 095 v1/v2, 097 v1,
  098 v1) + 2 LIVE conflicts (invoice_reminders, invoice_writeoffs) — patched
  proposal ready.
- 14 SECURITY DEFINER functions without search_path + dynamic-SQL surface in
  `record_conflict_resolution` — patched proposal ready.
- 4 real client bugs PATCHED now: syncPatch v3/v5 VersionError (sync health
  was dead everywhere), hospital_id stripping in versionAwareUpsert, offline
  audit loss, offline auth cold-start.
- 4 FALSE ALARMS disproven by byte inspection (do not "fix" `server/seed.js`
  or `server/public/index.html` — they are correct; the chat display mangles
  `[h` sequences).
- Deferred by design (gated in Stage 1): IPD direct writes, Dashboard today
  strip, DutyRoster/Facilities offline, Staff.jsx `select('*')`,
  conflict-wiring (P6 recipe ready).

## 4. Verification summary

| Check | Result |
|---|---|
| `node --check` / esbuild on all 5 patched files + sync-worker | PASS |
| AuthContext, audit, syncPatch render/parse as modules | PASS |
| SQL mirror: 96 CREATE TABLE, FK order, mangling scan | PASS (static) |
| SQL patch proposal: section structure, idempotency | PASS (static, owner-executed) |
| Empty-file full-tree scan | complete (see ERRORS-FOUND §1) |
| git status: no commits/pushes made | verified |
| Live PostgreSQL boot of schema | NOT POSSIBLE HERE (no PG in sandbox) — Stage 1.1 step 1 |
| Browser runtime test of patches | NOT POSSIBLE HERE (no browser) — Stage 1 pre-flight |

## 5. What I need from you now (STOP — approval gate)

1. **Approve the patch portions** (PATCHES.md) as-is, or with edits.
2. **Send the live Supabase schema dump** (`pg_dump --schema-only` or
   Dashboard → Database → Backups) — this is the gate for Stage 1.1 and the
   only way to retire the "RECONSTRUCTED" caveat on the mirror.
3. **Decide** on `patches/supabase-fixes-stage0d.sql` (apply / modify / defer).
4. **Approve the Stage 1 plan** (deliverable 07) — nothing in Stage 1 starts
   without your explicit go.
