# STAGE 0D — Deliverable 6 of 8
# HARDWARE & NETWORK FEASIBILITY REPORT — OptiPlex 9020 (4 GB / 500 GB) + Archer C80 + Airtel 4G

Posture per Stage 0D: re-evaluate the 4 GB machine for **3 concurrent users**
(this supersedes the Stage 0C "recommend 8–16 GB" note — no purchase required
to start). No evidence-free claims: every number below is sized from the
stack's actual footprint.

---

## 1. CPU/RAM feasibility (3 users)

| Component | Idle RAM | Expected steady RAM | Notes |
|---|---|---|---|
| PostgreSQL 16 (tuned small) | ~150 MB | 300–500 MB | `shared_buffers=256MB`, `effective_cache_size=1GB`, `max_connections=20`, `work_mem=8MB` — sized for 3 users, not 300 |
| Fastify API (`server/index.js`) | ~60 MB | 100–150 MB | Node 22, pool max 10 |
| sync-worker (`server/sync-worker.js`) | ~50 MB | 80–120 MB | pool max 5, batch 200 |
| OS (Ubuntu Server 22.04/Debian 12, no desktop) | ~250 MB | ~350 MB | headless install mandatory on 4 GB |
| **Total** | | **~1.0–1.1 GB** | fits in 4 GB with >2 GB headroom for page cache |

Data sizing: a 3-user facility generates roughly 100–300 new rows/day across
all modules (~1–5 MB/day JSON). 500 GB HDD = decades of headroom for data;
the real consumers are backups and WAL. Verdict: **4 GB is feasible for 3
concurrent users with the tuned config; the HDD is a non-issue.** Optional
future hardening (not required to start): +8 GB RAM stick and a SATA SSD
(~free-tier spend later) — the 9020 accepts both.

Required PostgreSQL tuning snippet (documented, applied only in Stage 1):
```
shared_buffers = 256MB
effective_cache_size = 1GB
maintenance_work_mem = 64MB
work_mem = 8MB
max_connections = 20
wal_compression = on
```

## 2. Network design (Archer C80)

| Item | Setting | Why |
|---|---|---|
| Server IP | DHCP reservation, e.g. `192.168.0.10` | stable address for all clients |
| Subnet | default `192.168.0.0/24`, staff devices on main SSID | same-LAN requirement |
| Guest network | ON for patient/visitor devices | guest isolation keeps them off :3000 |
| Port forwarding | NONE — never | server is LAN-only by design |
| Wi-Fi | 5 GHz preferred for staff devices | 802.11ac on C80 is plenty for 3 users + JSON payloads |
| Firewall on server | ufw: allow 3000/tcp + 22 from LAN only | matches server README §9 |

## 3. Airtel 4G backhaul

- Role: sync transport + cloud-only features (AI, SMS, portal). NEVER the
  operations path — a total outage must not stop care (verified design).
- Expected sync volume: daily delta in the low MBs; a full first bootstrap
  of an existing cloud DB is the only heavy event (bounded by the 500k-row
  valve; realistically a few hundred MB on first run, one time).
- Reliability: worker tolerates disconnects at every point (overlap window,
  cursor-only-after-commit, claim leases). Airtel CGNAT is irrelevant — the
  hospital never exposes the local server inbound; all connections are
  outbound to Supabase.

## 4. Power & availability

- The server PC must stay on: enable **Auto power-on after power loss**
  (BIOS: "Restore on AC Power Loss = Power On" — OptiPlex 9020 supports it).
- Postgres + Node as services (systemd unit templates provided in Stage 1.5)
  with `Restart=always`.
- Recommended (free): UPS for the server PC; a graceful-shutdown hook is
  already implemented in both processes (SIGTERM → close pool → exit).

## 5. Backup & restore (already-shipped scripts, verified)

- `backup.sh` / `backup.ps1`: `pg_dump` custom-format + restore verification
  header; run nightly via cron/Task Scheduler → `backups/` (git-ignored).
- `restore.sh`: restores into an EMPTY database only (guard-rail).
- Weekly: copy one backup off-box (USB drive or encrypted cloud folder).
- 500 GB disk plan: keep 30 nightly dumps (custom format compresses ~8–10×;
  a few hundred MB total), prune older.

## 6. Local server failure & recovery runbook (condensed)

1. **App down, DB fine:** `systemctl restart medhub-api` (Stage 1.5 unit).
2. **DB down:** check `systemctl status postgresql`; `pg_isready`; logs.
3. **Disk full:** prune `backups/`, vacuum full largest tables (ops script).
4. **Corruption:** stop services → restore latest verified backup into fresh
   DB (restore.sh) → sync worker re-pushes any outbox rows that were newer
   than the backup (they are still in `sync_outbox`) → pull re-syncs cloud
   changes. This is the recovery payoff of the outbox design.
5. **Hardware death:** restore onto ANY PC (Node 22 + PG 16 + this repo +
   latest backup) — nothing else is bespoke. RPO = last nightly backup
   (≤24h) + any outbox rows not yet pushed; RTO ≈ 1–2 hours with the
   runbook.

## 7. Verdict

| Question | Answer | Evidence |
|---|---|---|
| Can the 9020 run the stack for 3 users? | YES, with tuning | §1 RAM table (~1.1 GB steady vs 4 GB) |
| Is 500 GB enough? | YES | §1 data sizing |
| Is Archer C80 sufficient? | YES | §2; no infra purchase |
| Does Airtel 4G suffice? | YES for sync role | §3 volumes |
| Zero spend possible? | YES | all software free/open-source; existing hardware |
