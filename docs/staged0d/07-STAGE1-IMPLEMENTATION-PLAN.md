# STAGE 0D — Deliverable 7 of 8
# STAGE 1 IMPLEMENTATION PLAN — gated, staged, each step separately approved

Principle carried from Stages 0B–0D: nothing in Stage 1 starts without the
owner's explicit approval of THIS plan. Each sub-stage ends with evidence
and a STOP.

---

## Pre-flight (owner actions, no code)

| # | Action | Evidence produced |
|---|---|---|
| P1 | Send live Supabase schema dump (`pg_dump --schema-only`) | mirror verification input |
| P2 | Review `patches/supabase-fixes-stage0d.sql`; approve/modify | cloud repairs (C1–C5) |
| P3 | Approve Stage 1 scope below (or cut items) | this document |

## 1.1 — Mirror verification & local bootstrap (read-only + one apply)

- Compare `server/schema-cloud-mirror.sql` column-by-column against the live
  dump; produce a diff table; fix deltas (expected: minor).
- Apply the mirror to the local PostgreSQL on the OptiPlex; run seeder;
  boot the spike server against it (`db:"ok"` proof).
- **Exit criteria:** verification table signed off; health endpoint green.

## 1.2 — API surface (browser ⇄ local server)

- Generic table gateway `/api/tables/:t` (allow-list ≈ TABLES list in
  sync-worker), hospital scoping, role map, outbox writes.
- RPC twins: `next_document_number` (built), then `allocate_payment`,
  `apply_invoice_discount`, `create_payment_plan`, `request_writeoff`,
  `approve_writeoff`, `get_discount_settings`, `get_dashboard_summary` (28-key
  contract from BACKEND_COORDINATION_REPORT §4).
- IPD direct-write path and WalkInSaleModal RPC switch to local API.
- **Exit criteria:** all 8 module domains run end-to-end on the LAN with the
  internet disconnected; smoke matrix executed (deliverable 08 §4).

## 1.3 — Browser transport switch (LAN-first)

- Add a transport layer to `supabaseClient.js` usage points via the existing
  `useOfflineTable` seam: local-first (same REST shapes), cloud fallback.
- DutyRoster migrated to offline hooks (closes the last clinical-adjacent
  online-only gap).
- **Exit criteria:** pull-the-cable test; every domain renders + writes;
  queue drains on reconnect.

## 1.4 — Sync worker go-live & hardening

- Configure `.env` (`SUPABASE_URL`, `SUPABASE_SYNC_KEY`, `HOSPITAL_ID`);
  first push/pull cycle in shadow mode (log-only) → live.
- Sessions: DB-backed revocable tokens; WS auth via header; persistent rate
  limiter; mandatory TLS via `make-local-ca.sh`.
- Conflict UX: wire the (re-armed) `useSyncHealth` + ConflictResolverModal
  into the topbar (patch P3 recipe from PATCHES.md).
- **Exit criteria:** kill-internet-for-24h drill passes; conflicts resolve;
  `sync_applied_log` clean.

## 1.5 — Ops hardening

- systemd units for API + worker; Postgres tuning block applied; nightly
  backup cron + off-box copy; outbox pruning script; `cashier_reconciliations`
  table decision (add locally or keep print-only).
- **Exit criteria:** one full failure/recovery drill executed (deliverable 06
  §6 runbook) and signed.

## Explicitly OUT of Stage 1 (later, separate approvals)

- Tombstone migration for 17 tables (needs cloud DDL approval).
- Reserved-block document numbering while offline (F4 refinement).
- Telemedicine TURN infrastructure; AI features offline (inherently online).
- Owner portal offline (cloud by design).

## Rough effort order (approval gates, not dates)

1.1 (small) → 1.2 (largest) → 1.3 (medium) → 1.4 (medium) → 1.5 (small).
Every step has a rollback: git branch per sub-stage; the mirror file and
worker are additive and can be dropped without touching the cloud.
