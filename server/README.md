# G-MEDHUB Local Hospital Server — Setup Guide

This is the setup guide for the **local hospital server workspace** (`server/`) of the
GOODIE MEDHUB V2 repository. All server runtime files live inside this workspace:

```
ELGOODIE-SaaS/                 (repository root)
├── env.example                Template for your private settings (placeholders
│                              only) — at the repository ROOT, not inside server/
├── backup.sh / backup.ps1     Saves a copy of the database and verifies it
├── restore.sh                 Restores a backup into an EMPTY database
├── make-local-ca.sh           Makes the HTTPS padlock (private CA, optional step)
├── package.json               FRONTEND manifest (Vite/React) — untouched by the server
├── src/ … public/ … supabase/ The frontend application and cloud project
└── server/                    THIS WORKSPACE — all server runtime files
    ├── package.json           Server dependency manifest (recovered, Stage 0B)
    ├── package-lock.json      Pinned server dependency versions
    ├── index.js               THE SERVER: login, patients, live updates, health check
    ├── schema.sql             Builds the local PostgreSQL tables (6 tables + 1 index)
    ├── seed.js                Inserts one demo hospital and one demo admin
    ├── public/index.html      Small LAN smoke-test page served by the server on /
    └── README.md              This guide
```

The server is **run from inside this `server/` folder** so that its dependencies, lockfile
and Node.js version requirement stay fully isolated from the frontend (Vite/React) tree
at the repository root. The server runtime files live inside this workspace — the same
layout as the original Phase 0 spike — so that Node resolves the server's dependencies
from this folder's `node_modules` only.

> **Status:** this is the recovered Phase 0 foundation. The server proves the LAN half of
> the architecture (browser → API → local PostgreSQL → live updates, no internet needed).
> Cloud synchronization is a later, separately approved stage. Do not point this server at
> Supabase and do not enter real patient data yet.

---

## 1. Requirements

| Item | Notes | Cost |
|---|---|---|
| One Windows or Linux PC that stays switched on | the "hospital server" PC | you already have one |
| Node.js | see version rule below (Section 2) | FREE / open source |
| PostgreSQL | version 16 or newer (Section 3) | FREE / open source |
| Hospital Wi-Fi/router | server PC and staff devices on the same private network | already there |
| `psql` / `pg_dump` command-line tools | installed with PostgreSQL | FREE |
| Git Bash (Windows, only for the optional HTTPS step) | includes OpenSSL | FREE |

Everything in this stack is free and open source. No paid packages or services are required.

## 2. Node.js version

- **Required: Node.js 22 or newer** (this is enforced by the `engines` field in
  `server/package.json`).
- Why: the start scripts load the environment file with `node --env-file=.env`, which
  needs Node ≥ 20.6, and the project documentation standardises on the Node 22 LTS line.
  Check your version: `node -v` → should print `v22.x.x` or higher.
- The dev script additionally uses the Node built-in file watcher (`node --watch`,
  available from Node 18.11+; no extra dependency).

## 3. PostgreSQL requirements

- **PostgreSQL 16 or newer**, installed on the same server PC (default port **5432**).
- Create a dedicated database user and database (do **not** run the app as the `postgres`
  superuser). Example names used throughout this guide: user `medhub`, database `medhub`.
- The server connects with a single connection string, `DATABASE_URL`, shaped like:
  `postgres://USER:PASSWORD@localhost:5432/DBNAME` (see Section 4).
- The local schema (`server/schema.sql`, inside this workspace) creates 6 tables: `hospitals`,
  `users`, `mrn_counters`, `patients`, `audit_events`, `sync_outbox` (+ one partial index).
  It is applied by hand with `psql`; a local migration runner is a later approved stage —
  do not invent extra tables.

## 4. Environment configuration

The server refuses to start without a real `DATABASE_URL` and `SESSION_SECRET` (it exits
with a clear error instead of falling back to unsafe defaults).

1. From the **repository root**, copy the template into the server workspace:

   - Windows (PowerShell): `Copy-Item env.example server\.env`
   - Linux/macOS: `cp env.example server/.env`

2. Generate a long random session secret:

   ```
   node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
   ```

3. Edit `server/.env` and fill in:

   | Variable | Meaning | Required |
   |---|---|---|
   | `DATABASE_URL` | `postgres://medhub:YOUR-DB-PASSWORD@localhost:5432/medhub` | yes |
   | `SESSION_SECRET` | the long random text you generated (never commit it) | yes |
   | `PORT` | port to listen on (default `3000`) | no |
   | `TLS_KEY`, `TLS_CERT` | paths to TLS private key / certificate (empty = plain HTTP) | no |
   | `CLOUD_URL` | optional URL the health check pings to report internet state | no |

   Optional seeder overrides (used only by `npm run seed`): `SEED_EMAIL`,
   `SEED_PASSWORD` — if unset, the seeder uses its built-in demo values (see the
   known-limitations note about the demo password before leaving a server running).

**Secrets hygiene:** `server/.env` is git-ignored (as are `tls/`, `backups/`, `*.dump`,
`*.key`, `*.pem`). Never commit it, never send it to anyone, never paste real credentials
into reports. The committed environment template is **`env.example` at the repository
root** (one level above this workspace — not `server/env.example`); it contains placeholder
values only. The server's own startup error message says "see .env.example" — that wording
is inherited unchanged from the Phase 0 spike and always means this repository-root
`env.example` template.

## 5. Dependency installation

Run from **inside this `server/` folder** (internet needed once):

```
cd server
npm ci        # clean install from package-lock.json (pinned, reproducible)
```

or `npm install` on a fresh machine where you changed `package.json` yourself.
This installs exactly five dependencies, all free/open source, all actually imported by
the server code: `fastify` (HTTP framework), `@fastify/websocket` (live updates),
`@fastify/static` (static files), `pg` (PostgreSQL client), `argon2` (password hashing —
a native module; if its prebuilt binary is unavailable it compiles locally, which needs
build tools on that OS).

The frontend at the repository root keeps its own separate `package.json`,
`package-lock.json` and `node_modules`; the two trees never mix.

## 6. Database initialization instructions

Two one-time steps, in order:

**6.1 Build the empty tables** — as the `medhub` user, not `postgres`:

- Linux: `psql "postgres://medhub:PASSWORD@localhost/medhub" -f server/schema.sql` (from
  the repository root).
- Windows: open **SQL Shell (psql)**, log in with Database `medhub`, Username `medhub`,
  then run: `\i 'C:/path/to/ELGOODIE-SaaS/server/schema.sql'` (forward slashes in the path).

You should see several `CREATE TABLE` / `CREATE INDEX` lines and no `ERROR`. The script is
idempotent (`IF NOT EXISTS`) — running it again changes nothing.

**6.2 Create the demo hospital and admin** (from inside `server/`):

```
npm run seed
```

It prints the demo login. The seeder is idempotent (`ON CONFLICT DO NOTHING`).

> Do not run this against any database that holds real data. It is a demo seeder.

## 7. Server startup

From inside `server/`:

| Command | Purpose |
|---|---|
| `npm start` | run the server (normal startup) |
| `npm run dev` | run with the Node built-in watcher (auto-restart on code changes; development convenience) |
| `npm run seed` | demo seeder (Section 6.2) |

Expected startup line: `Server listening at http://0.0.0.0:3000` (or your `PORT`).
`0.0.0.0` means the server is reachable from the hospital LAN — it must **not** be exposed
to the internet (no router port-forwarding). Stop it cleanly with **Ctrl+C** (the server
finishes current requests, closes the database pool, then exits).

Development vs production, in one line: today's setup is a **development/test
foundation** (plain HTTP allowed, demo seed data, stateless sessions); production
deployment (mandatory TLS, revocable sessions, persistent rate limiting, encrypted
off-box backups) is a later, separately approved stage — until then, test data only.

## 8. Local health-check verification

With the server running, on the server PC:

```
curl http://localhost:3000/api/health
```

A healthy response looks like:

```json
{"server":"ok","db":"ok","cloud":"not-configured","pendingSync":0}
```

| Field | Meaning |
|---|---|
| `server` | the API process is up |
| `db` | `ok` = PostgreSQL reachable and answered `SELECT 1`; `down` = not reachable (check Section 4 credentials / Section 3 install) |
| `cloud` | internet/cloud reachability badge only — `not-configured` if `CLOUD_URL` is empty; it triggers **no** synchronization |
| `pendingSync` | rows waiting in `sync_outbox`; stays `0`/grows with usage; a later approved stage will drain it |

There **is** a small browser smoke-test page: the spike's original test page was restored
during Stage 0B (`server/public/index.html`). With the server running, open
`http://localhost:3000/` — it shows connection badges, lets you log in and register a
made-up patient, and streams live updates over WebSocket. Use it (or the `curl` command
above) for verification; the real frontend integration is a later approved stage.

## 9. LAN access prerequisites

1. **Find the server's IP** on the hospital network: `ipconfig` (Windows, IPv4 Address)
   or `ip a` (Linux), e.g. `192.168.1.50`.
2. **Allow the port through the firewall**, private networks only:
   - Windows: first run may prompt — tick **Private networks** → Allow. Manual: Windows
     Defender Firewall → "Allow an app through firewall" → Node.js → Private.
   - Linux: `sudo ufw allow 3000/tcp` (or your `PORT`).
3. **Same network:** staff devices must be on the same private Wi-Fi/LAN — not mobile
   data, not a guest VLAN that isolates clients.
4. **Never expose this server to the internet:** no router port-forwarding, no public
   DNS record for it. It is a LAN-only service by design.
5. Optional HTTPS (needed for some browser features like install-as-app): from the
   repository root, run `bash make-local-ca.sh goodie-medhub.local 192.168.1.50 ./tls`
   — pass the third argument `./tls` so the certificates are created **inside** the
   repository (the script's default output path `../tls` points one level above the
   repository when run from the root). Then set in `server/.env`:
   `TLS_KEY=../tls/server.key` and `TLS_CERT=../tls/server.crt` (paths are resolved from
   the folder the server is started in — `server/` — so `../tls/...` points at the
   repository's `tls/` folder) and restart. Install
   `tls/hospital-ca.crt` once on each device. **NEVER share `hospital-ca.key`.**

## 10. Troubleshooting

| Problem | Likely reason and fix |
|---|---|
| `node: --env-file does not exist` / unknown option | Node is too old. Install Node 22+ (`node -v` to check). |
| `npm ci` errors on `argon2` | Needs internet once, or missing build tools for the native module; confirm Node 22+ and OS build tools, then retry `npm install`. |
| `ENOENT ... .env` at startup | `server/.env` was not created. Redo Section 4 step 1. |
| "Set DATABASE_URL and a real SESSION_SECRET..." | `.env` exists but is incomplete or still contains `CHANGE_ME`. Fill it in (Section 4). The message's "see .env.example" pointer refers to the **repository-root `env.example`** template, not a file inside `server/`. |
| `npm start` says it cannot find `index.js` | You are not inside `server/`. `cd server` first. The server files live in this workspace, one level below the repository root. |
| `password authentication failed` | `DATABASE_URL` password differs from the PostgreSQL user's password. |
| `permission denied for table` | Tables were built as `postgres`. Redo Section 6.1 as the `medhub` user. |
| Health shows `"db":"down"` | PostgreSQL not running, wrong port, or wrong database name in `DATABASE_URL`. |
| `EADDRINUSE` / port already in use | Another process holds the port. Set `PORT=3001` in `server/.env` and use that port everywhere. |
| Phone/device cannot reach the server | Same Wi-Fi? Correct IP? Firewall private-network rule ticked? Device not on mobile data? |
| "Too many attempts" at login | Built-in limit: 5 tries per minute per address. Wait a minute. |
| `pg_dump` not recognised (backup) | Add PostgreSQL's `bin` folder to `PATH`; on Windows see `backup.ps1` header. |
| `backup.ps1` blocked | Run `Set-ExecutionPolicy -Scope Process Bypass` first. |
| HTTPS page shows a certificate warning | The hospital CA (`tls/hospital-ca.crt`) is not installed on that device yet (Section 9.5). |

## Known limitations (honest list — do not treat as production-ready)

These are verified facts about the current code, scheduled for later **separately
approved** stages; do not fix them ad hoc:

1. Only two business endpoints exist (`GET/POST /api/patients`) plus login, health and
   WebSocket — the full module surface comes with the approved adapter/API stage.
2. No synchronization worker: `sync_outbox` rows accumulate; nothing drains them to the
   cloud yet, and there is no cloud→local pull.
3. Sessions are stateless signed tokens (12 h) — they cannot be revoked server-side;
   logout is cosmetic until the approved sessions stage.
4. TLS is optional (plain HTTP if `TLS_KEY`/`TLS_CERT` are unset); mandatory TLS is an
   approved later stage. Until then keep the server strictly inside the private LAN.
5. The login rate limiter is in-memory and resets on restart.
6. `seed.js` contains a built-in demo password fallback (`ChangeMe-Now-123` — printed by
   the seeder). Gating it behind an explicit flag is an approved backlog item; until it
   is changed, never leave a seeded server running unattended and do not reuse that
   password anywhere.
7. The seeder's optional `SEED_EMAIL` / `SEED_PASSWORD` variables are documented here but
   not present in the repository-root `env.example` (adding env template entries is part of a later approved
   env-file revision).
8. The smoke-test page keeps a token in a URL query string for its WebSocket connection
   (as in the original spike) — fine for a local test, but the token then appears in
   browser history; production must move WebSocket auth to a header/first-message.

## Where this fits in the project plan

- Recovered under **Stage 0B — Local Server Foundation Recovery** (manifest, docs,
  secret hygiene, verification). Server behaviour was **not** redesigned here.
- Next steps live in the approved recovery reports (`REPORT-5` phase sequence): server
  boot proof → adapter groundwork → schema reconstruction from the owner's live dump →
  local server hardening → sync worker. Each stage starts only with the owner's approval.
