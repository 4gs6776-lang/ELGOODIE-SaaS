# STAGE 0D — Deliverable 5 of 8
# SECURITY & CREDENTIALS ARCHITECTURE

Status: verified against code and migrations. Nothing modified on Supabase.

---

## 1. Credential inventory and placement rules

| Credential | Lives in | Never in | Notes |
|---|---|---|---|
| `SESSION_SECRET` (local API HMAC) | `server/.env` on the LAN box | git, browser | generated via documented one-liner |
| `DATABASE_URL` (local PostgreSQL, `medhub` role) | `server/.env` | git | app never runs as `postgres` superuser |
| `SUPABASE_SYNC_KEY` (**service-role**) | `server/.env` on the LAN box ONLY | git, browser bundle, mobile devices | new for the sync worker. The LAN box is the only place it is acceptable: it is off-internet, physically controlled, and the file is git-ignored. |
| `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` | frontend env | — | anon key only; RLS is the boundary (existing posture, unchanged) |
| TLS keys (`tls/server.key`, `hospital-ca.key`) | repo `tls/` folder, git-ignored | — | CA key never leaves the owner's machine |
| Argon2id password hashes | local `users`/`profiles` | — | cloud Auth holds its own hashes |

Patch 5 (`supabaseClient.js`) now fails loudly when the anon env vars are
missing instead of crashing inside the SDK — a config-error class fix, not a
secret change.

## 2. Cloud-side authorization (verified posture)

- RLS enabled on every migration-created table; canonical pattern
  `hospital_id = current_hospital_id() OR is_owner()` (mig 003, 30+ tables).
- Write-gating by role via `is_hospital_writable_role()` (062), owner bypass
  restored by 110 after the AND-chain bug locked owners out (root cause of
  the historic 42501 sync failures; 109 is the diagnostic runbook).
- `cmd` role read-only at app layer (subscriptionLock) AND — since 014 — at
  DB layer (26-table trigger lock, fail-open by design, documented).
- Subscription lock (014) blocks writes for expired/suspended hospitals on
  26 tables; prescriptions/patients get narrow field-level exemptions so a
  locked hospital can still chart doses and queue status.

## 3. SECURITY DEFINER findings [0C-5 resolved]

**Verified facts** (from migrations, not assumptions):

1. 21 SECURITY DEFINER functions set `search_path` correctly (003/005/007/
   009/014/024/029/062/063/064/066/067/069/070/078/100/101/111 families).
2. **14 do NOT** — all in the 092/093/094/095/097/098 sync/finance families:
   `create_payment_plan`, `recalc_plan_balance`, `mark_overdue_installments`,
   `get_payment_plan_aging`, `flag_writeoff_for_approval`, `request_writeoff`,
   `approve_writeoff`, `queue_reminder_for_invoice`, `generate_hmo_claim_number`,
   `bump_version`, `detect_conflicting_fields`, `record_conflict_resolution`,
   `fetch_pending_conflicts` (+ the 092-revenue duplicate set).
3. `record_conflict_resolution()` additionally builds a dynamic UPDATE from
   the `table_name` column with identifier quoting but **no allow-list** —
   any table can be targeted by a value the definer role trusts.
4. EXECUTE grants: the hardening posture (066/063/064 grants) is NOT applied
   to the 092–098 RPC family; they rely on default PUBLIC execute.

**Owner-approval proposal (built, NOT executed):** `patches/
supabase-fixes-stage0d.sql` §3 adds `SET search_path = public` to all 14,
§4 adds the allow-list + hospital re-check inside
`record_conflict_resolution`, and grants EXECUTE explicitly. The local
mirror's own `bump_version`/`set_updated_at`/`next_document_number` ship
WITH `SET search_path = public` from day one (schema Section 1).

## 4. Local-server security model

| Layer | Control |
|---|---|
| Network | LAN-only: no port forwarding, `0.0.0.0` bound API reachable only from the private Wi-Fi; Archer C80 guest network isolation recommended for patient/visitor devices |
| AuthN | Argon2id verify + dummy-hash timing equalizer (existing); 5/min/IP limiter (in-memory — Stage 1.4 makes it DB-backed) |
| AuthZ | role→endpoint map in the API; hospital scoping from the token, never from the request body (existing rule) |
| Sessions | HMAC 12h tokens today; Stage 1.4: DB-backed revocable sessions (logout works, stolen-token window bounded) |
| TLS | optional today; mandatory before go-live (`make-local-ca.sh` + `TLS_KEY/TLS_CERT`) |
| Audit | every API mutation writes `audit_events` + outbox row in one transaction; browser-side audit gap fixed (patch 2) |
| Backups | nightly `backup.sh` (existing, verifies restore) + weekly off-box copy (deliverable 06) |

## 5. Multi-tenant isolation on the sync path

The worker is configured with ONE `HOSPITAL_ID` and filters every pull by
`hospital_id=eq.{HOSPITAL_ID}`; every push row already carries its own
`hospital_id` (stamped at write time). Cross-tenant leakage would require
two independent failures (wrong hospital config AND cloud RLS failure);
cloud RLS remains the hard boundary.

## 6. Known security debts (ranked, for Stage 1)

1. WebSocket token in URL query string (spike smoke page) → header/first-
   message auth (Stage 1.4).
2. In-memory rate limiter resets on restart (Stage 1.4).
3. `Staff.jsx` uses `select('*')` on profiles (contradicts the app's own
   column discipline) → tighten in Stage 1.1.
4. `record_conflict_resolution` dynamic-SQL surface → patch §4 (owner action).
5. Subscription lock fails OPEN offline (documented acceptance needed from
   owner; alternatives are fail-closed, which risks blocking emergency care
   during outages — recommendation: keep fail-open on LAN, log loudly).

## 7. Secrets hygiene verification performed

- `git grep` for service-role keys in `src/`, `server/`, env files: none.
- `.gitignore` covers `.env`, `tls/`, `backups/`, `*.dump`, `*.key`, `*.pem`.
- `env.example` contains placeholders only; the sync-worker additions added
  in Stage 0D include an explicit danger note on `SUPABASE_SYNC_KEY`.
