# STAGE 0D — Deliverable 1 of 8
# FINAL ARCHITECTURE DOCUMENT — GOODIE MEDHUB V2 (Offline-First Hospital System)

Stage: 0D · Status: BUILT (awaiting owner approval before any Stage 1 implementation)
Date: 2026-12-31 · Read together with: deliverables 02–08

---

## 1. Confirmed requirements (locked)

| # | Requirement | Confirmation | Consequence for design |
|---|---|---|---|
| R1 | 3 concurrent staff users | Stated by owner (Stage 0D) | Single local PostgreSQL instance, pool max 10, is ample. No connection pooling middleware needed. |
| R2 | Full clinical + administrative operation during total internet outage | Stated; verified against code (see deliverable 03) | All 8 module domains must run off the local server; cloud-only features are explicitly listed and get local substitutes or scheduled deferral. |
| R3 | Existing Dell OptiPlex 9020, 4 GB RAM / 500 GB HDD as central local server | Owner hardware re-confirmed in 0D (supersedes the Stage 0C "buy RAM" posture) | Feasible for 3 users with PostgreSQL tuned down (see deliverable 06). Node.js API + sync worker + PostgreSQL on one box. |
| R4 | TP-Link Archer C80 router; Airtel 4G LTE backhaul | Stated | LAN-only design, DHCP reservations, no port forwarding. 4G is the sync path only, never the operations path. |
| R5 | Supabase remains the cloud database; bidirectional sync after outage | Stated | Sync worker architecture (deliverable 04). Cloud is authoritative for identity, NOT for recency. |
| R6 | Zero additional software/hardware spend initially | Stated | Stack = Node.js 22 + PostgreSQL 16 + Fastify + existing Supabase free tier. Everything in the repo is free/open-source. |

## 2. System topology

```
                    HOSPITAL LAN (Archer C80, 192.168.x.x/24)
  ┌──────────────┐   ┌──────────────┐   ┌──────────────┐
  │ Reception PC │   │ Doctor/Nurse │   │  Billing PC  │      3 concurrent staff
  │  (browser)   │   │  (browser)   │   │  (browser)   │
  └──────┬───────┘   └──────┬───────┘   └──────┬───────┘
         └───────────────┬──┴──────────────────┘
                         │ HTTP :3000 (optional TLS via make-local-ca.sh)
              ┌──────────▼───────────────────────┐
              │  DELL OPTIPLEX 9020 (4GB/500GB)  │
              │  ┌────────────────────────────┐  │
              │  │ Fastify API (server/index) │  │   login, module APIs,
              │  │ + WebSocket broadcast      │  │   tenant-scoped queries
              │  └──────────┬─────────────────┘  │
              │  ┌──────────▼─────────────────┐  │
              │  │ PostgreSQL 16 (medhub db)  │  │   schema-cloud-mirror.sql
              │  │ ~85 tables + sync infra    │  │   (NEW, Stage 0D build)
              │  └──────────┬─────────────────┘  │
              │  ┌──────────▼─────────────────┐  │
              │  │ sync-worker.js (Stage 0D)  │  │   push: outbox→cloud
              │  │ advisory-locked, 30s cycle │  │   pull: cloud→mirror
              │  └──────────┬─────────────────┘  │
              └─────────────┼────────────────────┘
                            │ Airtel 4G (internet available)
              ┌─────────────▼────────────────────┐
              │  SUPABASE (existing cloud)       │  authoritative registry:
              │  Postgres + Auth + Realtime +    │  multi-hospital identity,
              │  Storage + Edge Functions        │  remote access, reporting
              └──────────────────────────────────┘
```

Operating rule: **the LAN works with the internet cable pulled out.** The Airtel
4G link is only used by the sync worker and by cloud-only features (Section 5).

## 3. Data plane: three storage tiers

| Tier | Where | Technology | Authoritative for |
|---|---|---|---|
| Operational (offline) | Local server PC | PostgreSQL 16, `server/schema-cloud-mirror.sql` | All day-to-day clinical/admin data while offline |
| Device cache (browser) | Each staff PC | IndexedDB `HospitalOfflineDB` v5 via `useOfflineTable` | Read-through cache + per-device write queue (existing, unchanged) |
| Cloud registry | Supabase | Existing cloud schema (migrations 003–111) | Identity, cross-hospital SaaS data, long-term archive |

Writes flow: browser → local API → local PostgreSQL + `sync_outbox` row (same
transaction) → sync worker → Supabase. This preserves the Phase-0 spike's
proven transactional outbox pattern and extends it from 1 table to all ~85.

## 4. Authentication and tenancy

- **Local login** (offline): `POST /api/auth/login`, Argon2id verification,
  HMAC-signed 12h token (existing spike behaviour, hardening in Stage 1.4:
  revocable server-side sessions).
- **Tenancy**: every query filters by the hospital in the token
  (`req.user.hid`) — never by client-supplied ids (existing rule, kept).
- **Cloud identity**: the local `profiles.id` mirrors the cloud `profiles.id`
  (same UUID), so rows pushed to Supabase satisfy every FK and RLS policy.
  User provisioning = owner creates staff in cloud (existing `create-staff`
  edge function), then the sync worker pulls `profiles` down.
- **RLS is a cloud-only concern.** Locally, authorization is application-side
  (role checks in the API). This is documented in deliverable 05.

## 5. Module architecture — what runs where

| Module domain | Offline (local server) | Cloud-only | Stage 1 decision |
|---|---|---|---|
| Patient registration/records | Full | — | — |
| Doctor consultation/prescriptions | Full | AI assist (Gemini edge fn), telemed video | AI = online-only; telemed deferred |
| Nursing observations/MAR | Full | — | — |
| Lab orders/results | Full | result-image upload | images queued to LAN storage |
| Pharmacy/inventory | Full | `next_document_number` RPC | local SQL twin built (schema Section 1) |
| Billing/payments | Full | `allocate_payment`, discount RPCs, SMS reminders | RPC twins in Stage 1; SMS online-only |
| Admissions/IPD/discharge | Full | — | — |
| Staff/audit/admin | Full (audit local + synced) | password change, owner portal | portal stays cloud |

Full per-file analysis: deliverable 03 (Offline Module Compatibility Matrix).

## 6. API surface plan (Stage 1)

The spike exposes only `/api/health`, `/api/auth/login`, `/api/patients`,
`/ws`. Stage 1 adds a **generic authenticated table gateway** plus the RPC
twins, in this order:

1. `GET/POST/PATCH/DELETE /api/tables/:table` — generic CRUD with
   table allow-list, hospital scoping, role checks, outbox writes.
2. `POST /api/rpc/:name` — local twins of the 15 cloud RPCs
   (`next_document_number`, `allocate_payment`, `apply_invoice_discount`,
   `create_payment_plan`, `request_writeoff`, `approve_writeoff`,
   `get_discount_settings`, ...).
3. `GET /api/summary` — local port of `get_dashboard_summary`.
4. `/ws` broadcast extended to `{type:'table.changed', table, id}` events.

## 7. Failure modes and degradation

| Failure | Behaviour |
|---|---|
| Internet down (days) | LAN fully operational; sync worker retries; outbox grows; `pendingSync` visible on health. |
| Local server down | Staff PCs show "server unreachable"; browsers fall back to IndexedDB read-only + per-device queue (existing behaviour); no cross-device sharing until restart. Recovery runbook: deliverable 06 §6. |
| Cloud row conflicts with local | Worker version rule: never clobber locally-newer rows; writes `sync_conflicts`; admin resolves in the conflict UI (deliverable 04 §7). |
| Database corruption | Nightly `backup.sh` (existing) + WAL archiving recommendation in deliverable 06. |

## 8. What was BUILT in Stage 0D (this repo)

| Artifact | File | Kind |
|---|---|---|
| Full local operational schema (~85 tables + sync infra) | `server/schema-cloud-mirror.sql` | NEW complete file |
| Cloud sync worker (push + pull + conflicts) | `server/sync-worker.js` | NEW complete file |
| Client patches (5 fixes + cleanup) | see `docs/stage0d/PATCHES.md` | patch portions |
| Supabase repair script (proposed, NOT executed) | `patches/supabase-fixes-stage0d.sql` | proposal |
| Deliverables 01–08 + error report | `docs/stage0d/` | documents |

Nothing was executed against Supabase; nothing was committed; no packages added.
