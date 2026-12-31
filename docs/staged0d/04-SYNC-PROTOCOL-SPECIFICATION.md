# STAGE 0D — Deliverable 4 of 8
# SYNC PROTOCOL SPECIFICATION — local PostgreSQL ⇄ Supabase, bidirectional

Status: SPECIFICATION + reference implementation (`server/sync-worker.js`,
BUILT). The five Stage 0C clarifications are resolved in §3–§7 and marked
[0C-1]…[0C-5].

---

## 1. Topology and roles

- **Identity authority (cloud):** hospitals/profiles UUIDs, staff accounts.
- **Operational authority (local):** the newest `_version` wins for data;
  the cloud is NOT the tie-breaker for recency.
- **Transport:** PostgREST over HTTPS (Airtel 4G). No realtime requirement
  for correctness — correctness relies on outbox + cursors + version rule.

## 2. Event model [0C-1: stable event identity & UUID compatibility]

1. Every replicated row has `id uuid` generated **client-side**
   (`crypto.randomUUID()` in the browser; `gen_random_uuid()` server-side)
   BEFORE any network call. The id is the event identity on every tier
   (IndexedDB row, outbox row, local row, cloud row). There are no
   surrogate event ids to correlate.
2. Local API writes: `INSERT ... (id, ...)` + one `sync_outbox` row in the
   SAME transaction (the Phase-0 spike pattern, extended to all tables).
   `sync_outbox.op ∈ ('insert','update','delete')`, `payload` = full row
   image. Updates collapse: a second write to the same `record_id` while
   the first is still pending replaces the pending payload (coalescing) —
   one cloud round-trip per record, not per keystroke.
3. UUID compatibility: both sides are plain PostgreSQL `gen_random_uuid()`
   (pgcrypto/13+ core). No sequences, no bigint identity keys on replicated
   tables. Append-only local counters (bigserial in `sync_outbox`,
   `audit_events` legacy bigserial in the spike) are NOT replicated ids.
4. Deletes: soft delete where the cloud supports it (`patients.deleted_at`,
   plus `SOFT_DELETE_TABLES` lab_orders/lab_tests/radiology_scans handled as
   deleted_at updates). For all other tables a delete is pushed as
   `op='delete'`; a delete that the cloud refuses (FK children) is parked
   with its error, never silently dropped — the same behaviour the browser
   queue already has.

## 3. Financial idempotency [0C-2: no duplicate charges/payments]

Five independent guarantees (defence in depth):

| # | Guarantee | Where |
|---|---|---|
| F1 | Money-bearing rows (`invoices`, `payments`, `billable_charges`, `patient_wallet_transactions`, `credit_notes`, `deposits`, `payment_allocations`, `pharmacy_sales`, `statement_runs`) are pushed as `resolution=merge-duplicates` upserts **keyed by the client UUID** — a retry updates the same row, never inserts a twin. | sync-worker `pushRecord` |
| F2 | The outbox row is marked `synced_at` only AFTER a 2xx; a crash between cloud-write and mark simply re-pushes the SAME id (F1 absorbs it). | sync-worker |
| F3 | `billable_charges` carries the extra unique key `unique_source_transaction` — the browser queue already reconciles twins by adopting the persisted row (README-SYNCFIX behaviour, kept). The local mirror carries the same UNIQUE constraint. | schema Section 9 + existing flush logic |
| F4 | Sequence-number collisions (`invoice_number`, `sale_number`, `claim_number`, `receipt_number`) are prevented by single-writer issuance: the LOCAL `next_document_number()` (row-locked `UPDATE ... RETURNING`) is the only issuer while offline; pushed numbers are unique per `(hospital_id, number)`. Cloud-side RPC stays the issuer while online — the local server only falls back to issuing when the RPC is unreachable, using a reserved block seeded from the cloud counter at sync time. | Stage 1.2 wiring (schema twin built) |
| F5 | Wallet ledger rows are append-only with `balance_after`; the cloud trigger recomputes wallet balance from the ledger, so replays cannot double-apply. | cloud mig 024 (kept) |

## 4. Canonical versioning [0C-3: versioning for ALL replicated tables]

- Every replicated table carries `_version integer NOT NULL DEFAULT 1`,
  `_last_editor uuid`, `_last_synced_at timestamptz`.
- Server-side trigger `bump_version()` (mirror Section 1): if the writer did
  NOT pre-set `_version`, it is incremented and `_last_synced_at` stamped.
  This is the cloud 097-v2 semantics — kept byte-for-byte compatible so the
  same row moves between tiers without reinterpretation.
- 097-v2 silently skipped 4 real tables (wrong names in its array). The
  local mirror tracks them; the proposed cloud patch adds them, giving the
  **same canonical set on both sides** (36 tracked tables).
- Conflict rule (single rule, both directions): **a writer may overwrite a
  row only if its `_version` ≥ the stored `_version`.** The pull side
  enforces it (worker refuses to clobber locally-newer rows and logs a
  `sync_conflicts` row); the push side relies on the cloud trigger's
  increment + the browser's optimistic pre-check (patch P3 recipe, optional).
- Timestamps are NEVER used to decide recency (clock skew on 4G routers /
  desktops makes them untrustworthy); they are metadata only.

## 5. Change pagination & cursors [0C-4: reliable cloud→local paging]

Pull (cloud → local), per table:
1. Incremental tables (has `updated_at`): `GET /rest/v1/{t}
   ?hospital_id=eq.{hid}&updated_at=gte.{cursor - overlap}&order=updated_at.asc
   &limit=1000&offset=k` — Range paging until a short page.
2. Reference tables without `updated_at` (6 global tables): full pull each
   cycle, ordered by `id`.
3. Overlap window: 5 minutes (`PULL_OVERLAP_MINUTES`) — tolerates clock
   skew and trigger-timestamp races; harmless because application is
   idempotent (upsert by id).
4. Crash safety: data + cursor advance in ONE local transaction per page;
   a crash mid-table simply replays the overlap next cycle. Every cycle
   appends a `sync_applied_log` row (forensics).
5. Valve: 500 pages × 1000 rows = 500k rows per table per cycle; beyond it
   the cycle stops with `status='failed'` in the log and retries next cycle
   (same valve the browser uses).
6. Push (local → cloud): `FOR UPDATE SKIP LOCKED` batch claim
   (`claimed_at` lease of 5 min) → per-row PostgREST upsert → mark synced.
   Permanent 4xx after `OUTBOX_MAX_ATTEMPTS` (10) parks the row with
   `last_error` for operator review — it never blocks the queue.

## 6. Tombstones

- `patients`: soft delete is replicated as data (`deleted_at`) — no special
  protocol needed.
- All other tables: the cloud currently hard-deletes; those deletes cannot
  be represented on the pull side. **Rule until tombstones land:** deletes
  are performed ONLY while online through the cloud path (browser queue
  behaviour, unchanged), and the local schema adds `deleted_at` to the 17
  tables named in BACKEND_COORDINATION_REPORT §3 when the owner approves
  the tombstone migration (patch file §6, proposed, not executed).

## 7. Conflict resolution UX

`sync_conflicts` rows (both sides) surface in the existing
`ConflictResolverModal`/`ConflictReviewPanel` (field strategies:
clinical/money → human decides; status/meta → server; reference → non-null;
patch P3 re-arms the dormant polling). `record_conflict_resolution` applies
the merged row and logs `sync_resolution_log` — with the patch-proposed
table allow-list so a corrupted `table_name` value cannot target arbitrary
tables.

## 8. Schedules and limits (4 GB RAM box)

| Setting | Value | Rationale |
|---|---|---|
| Cycle interval | 30 s | 3 users; negligible load |
| Push batch | 200 rows | bounded memory |
| Pull page | 1000 rows | PostgREST default limit |
| Worker pool | max 5 connections | leaves RAM for API + PG |
| API pool | max 10 (existing) | |
| Outbox retention | rows with `synced_at < now()-30d` pruned weekly (Stage 1.5 ops script) | 500 GB disk budget |

## 9. What the browser side does NOT change

The existing per-device queue (`useOfflineTable`) keeps working against the
cloud exactly as today. The local server is additive: once the Stage 1
adapter ships, the browser gains a second transport (LAN first, cloud
fallback). That switch is a Stage 1 deliverable — deliberately not patched
in 0D, because pointing the browser at two backends without the adapter is
how double-writes happen.
