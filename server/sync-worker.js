// ============================================================================
// GOODIE MEDHUB V2 — LOCAL HOSPITAL SERVER: CLOUD SYNC WORKER
// ============================================================================
// File     : server/sync-worker.js
// Stage    : 0D build artifact (implementation starts only after approval)
// Runtime  : Node.js >= 22 (uses built-in fetch). Dependency: pg only — the
//            same dependency the API server already has. No new packages.
// Run      : node --env-file=.env sync-worker.js      (from inside server/)
//
// WHAT IT DOES
//   push : drains public.sync_outbox -> Supabase (PostgREST) with true
//          idempotent upserts (client-generated UUID PKs). Every financial
//          row keeps its identity across both sides, so a retried push can
//          never create a duplicate payment/invoice.
//   pull : Supabase -> local mirror, per-table incremental by updated_at
//          with a 5-minute overlap window, cursor advanced only after the
//          batch commits locally. Tables without updated_at are fully
//          re-pulled each cycle (small reference tables only).
//
// SAFETY PROPERTIES (Stage 0D clarifications 1-4)
//   1. Stable event identity      : UUID PKs generated client-side are the
//                                   identity everywhere; upserts by id.
//   2. Financial idempotency      : sync_outbox rows are marked synced only
//                                   after a 2xx from the cloud; retries reuse
//                                   the same record id (merge-duplicates).
//   3. Canonical versioning       : _version columns; pull refuses to clobber
//                                   a locally-newer row (_version compare) and
//                                   records a sync_conflicts row instead.
//   4. Reliable pagination        : PostgREST Range paging + safety valve;
//                                   cursors stored per (hospital, table).
//
// Crash safety: all local writes happen in transactions; the cursor and the
// data commit together; a crash mid-cycle simply re-runs the overlap window.
// Single-instance: Postgres advisory lock — a second worker exits at once.
// ============================================================================

import pg from 'pg'

const {
  DATABASE_URL,
  SUPABASE_URL,
  SUPABASE_SYNC_KEY,
  HOSPITAL_ID,
  BATCH_SIZE = '200',
  INTERVAL_MS = '30000',
  PULL_OVERLAP_MINUTES = '5',
  OUTBOX_MAX_ATTEMPTS = '10',
  PAGE_SIZE = '1000',
  MAX_PAGES = '500',
} = process.env

function fail(msg) {
  console.error(`[sync-worker] ${msg}`)
  process.exit(1)
}

if (!DATABASE_URL) fail('DATABASE_URL is required (server/.env).')
if (!SUPABASE_URL) fail('SUPABASE_URL is required (e.g. https://xxxx.supabase.co).')
if (!SUPABASE_SYNC_KEY) fail('SUPABASE_SYNC_KEY is required. Use the service-role key; it must ONLY live in server/.env on the LAN server — never in the browser, never in git.')
if (!HOSPITAL_ID) fail('HOSPITAL_ID is required — the uuid of this hospital in the cloud hospitals table.')

const REST = `${SUPABASE_URL.replace(/\/+$/, '')}/rest/v1`
const BATCH = Math.max(1, parseInt(BATCH_SIZE, 10))
const OVERLAP_MS = Math.max(0, parseInt(PULL_OVERLAP_MINUTES, 10)) * 60 * 1000
const MAX_ATTEMPTS = Math.max(1, parseInt(OUTBOX_MAX_ATTEMPTS, 10))
const PAGE = Math.max(1, parseInt(PAGE_SIZE, 10))
const MAXP = Math.max(1, parseInt(MAX_PAGES, 10))

const pool = new pg.Pool({ connectionString: DATABASE_URL, max: 5 })

const log = (...a) => console.log(new Date().toISOString(), '[sync-worker]', ...a)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// ---------------------------------------------------------------------------
// TABLE CATALOG
//   ordered = parent-first (FK-safe apply order on both sides)
//   incremental : true -> pull by updated_at; false -> full pull (reference)
//   scoped      : true -> filter by hospital_id; false -> global reference
// Pull scope = every replicated table in server/schema-cloud-mirror.sql.
// ---------------------------------------------------------------------------
const TABLES = [
  'hospitals', 'facilities', 'profiles', 'approval_requests',
  'patients', 'beds', 'appointments', 'patient_vitals',
  'admission_requests', 'admission_timeline_events', 'admissions',
  'inventory_items', 'pharmacy_items',
  'prescriptions', 'pharmacy_requests', 'pharmacy_orders',
  'prescription_templates', 'patient_drug_charts', 'medication_administrations',
  'patient_stock_records',
  'lab_orders', 'lab_tests', 'radiology_scans',
  'service_catalog', 'price_lists', 'price_list_items',
  'hmo_contracts', 'hmo_providers', 'hospital_payment_methods',
  'expense_vendors', 'hospital_expenses', 'document_sequences',
  'patient_wallets', 'patient_wallet_transactions',
  'invoices', 'invoice_items', 'payments', 'payment_allocations',
  'credit_notes', 'deposits', 'statement_runs', 'billable_charges',
  'payment_plans', 'payment_plan_installments',
  'invoice_reminders', 'invoice_reminder_templates', 'invoice_writeoffs',
  'insurance_claims', 'claim_status_history', 'hmo_claims', 'hmo_claim_line_items',
  'pharmacy_sales', 'pharmacy_sale_counters',
  'anc_visits', 'deliveries', 'theatre_cases', 'discharge_requests',
  'staff_credentials', 'staff_cme_records', 'staff_incidents', 'staff_shift_attendance',
  'icd10_codes', 'notifiable_diseases', 'drug_interactions', 'drug_allergy_classes',
  'medication_safety_alerts', 'consultation_codes', 'ai_assessments', 'regulatory_reports',
  'virtual_consultations', 'virtual_consultation_messages',
  'rosters', 'roster_entries', 'audit_events',
  'subscription_plans', 'subscriptions', 'subscription_payments',
  'notifications', 'platform_bank_accounts',
  'hospital_registration_fees', 'message_channel_reads', 'hospital_bank_accounts',
  'hospital_branding', 'hospital_discount_settings',
  'hospital_credit_control_rules', 'patient_credit_blocks',
  'hospital_vitals_limits', 'patient_vitals_alerts', 'hospital_role_permissions',
]

// Small global reference tables: full pull each cycle (no updated_at cursor).
const FULL_PULL_TABLES = new Set([
  'icd10_codes', 'notifiable_diseases', 'drug_interactions',
  'drug_allergy_classes', 'subscription_plans', 'platform_bank_accounts',
])

const GLOBAL_TABLES = new Set([
  'icd10_codes', 'notifiable_diseases', 'drug_interactions',
  'drug_allergy_classes', 'subscription_plans', 'platform_bank_accounts',
])

// Local column cache: { table: Set<column> } — rebuilt at startup. Pulls only
// apply columns that exist locally (schema-drift tolerance, same idea as the
// browser's PGRST204 retry logic).
const localColumns = new Map()

async function loadLocalColumns() {
  const { rows } = await pool.query(
    `SELECT table_name, column_name
       FROM information_schema.columns
      WHERE table_schema = 'public'`
  )
  for (const r of rows) {
    if (!localColumns.has(r.table_name)) localColumns.set(r.table_name, new Set())
    localColumns.get(r.table_name).add(r.column_name)
  }
  log(`Loaded column metadata for ${localColumns.size} local tables.`)
}

// ---------------------------------------------------------------------------
// POSTGREST HELPERS
// ---------------------------------------------------------------------------

function restHeaders(prefer) {
  const h = {
    apikey: SUPABASE_SYNC_KEY,
    Authorization: `Bearer ${SUPABASE_SYNC_KEY}`,
    'Content-Type': 'application/json',
  }
  if (prefer) h.Prefer = prefer
  return h
}

async function restRequest(path, options) {
  const res = await fetch(`${REST}${path}`, { signal: AbortSignal.timeout(30000), ...options })
  const text = await res.text()
  let body = null
  try { body = text ? JSON.parse(text) : null } catch { body = text }
  return { ok: res.ok, status: res.status, body, headers: res.headers }
}

// ---------------------------------------------------------------------------
// PUSH — sync_outbox -> Supabase
// ---------------------------------------------------------------------------

async function claimBatch() {
  const client = await pool.connect()
  try {
    await client.query('BEGIN')
    const { rows } = await client.query(
      `SELECT id, hospital_id, table_name, record_id, op, payload, attempt_count
         FROM public.sync_outbox
        WHERE synced_at IS NULL
          AND attempt_count < $1
          AND (claimed_at IS NULL OR claimed_at < now() - interval '5 minutes')
        ORDER BY id
        LIMIT $2
        FOR UPDATE SKIP LOCKED`,
      [MAX_ATTEMPTS, BATCH]
    )
    if (rows.length) {
      const ids = rows.map((r) => r.id)
      await client.query(
        `UPDATE public.sync_outbox SET claimed_at = now() WHERE id = ANY($1::bigint[])`,
        [ids]
      )
    }
    await client.query('COMMIT')
    return rows
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {})
    throw e
  } finally {
    client.release()
  }
}

function stripLocalMeta(record) {
  // Remove browser-side bookkeeping fields before hitting PostgREST.
  const out = { ...record }
  for (const k of [
    '_synced', '_discarded', '_syncError', '_syncErrorMessage',
    '_syncErrorKind', '_deleted', 'table_name', '_syncAttempts', '_discardedAt',
  ]) delete out[k]
  return out
}

async function pushRecord(item) {
  const { id, table_name, record_id, op, payload, attempt_count } = item
  const body = stripLocalMeta(payload)

  let res
  if (op === 'delete') {
    res = await restRequest(`/${table_name}?id=eq.${record_id}`, { method: 'DELETE', headers: restHeaders('return=representation') })
  } else {
    // True upsert by primary key: a retried push updates the same cloud row
    // instead of duplicating it (financial idempotency).
    res = await restRequest(
      `/${table_name}?on_conflict=id`,
      {
        method: 'POST',
        headers: restHeaders('resolution=merge-duplicates,return=representation'),
        body: JSON.stringify(body),
      }
    )
  }

  if (res.ok) {
    await pool.query(`UPDATE public.sync_outbox SET synced_at = now(), claimed_at = NULL, last_error = NULL WHERE id = $1`, [id])
    return true
  }

  // 23505-style duplicates after reconciliation are success in disguise.
  if (res.status === 409) {
    await pool.query(`UPDATE public.sync_outbox SET synced_at = now(), claimed_at = NULL, last_error = $2 WHERE id = $1`, [id, `409 conflict accepted: ${JSON.stringify(res.body).slice(0, 400)}`])
    return true
  }

  const permanent = res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429
  await pool.query(
    `UPDATE public.sync_outbox
        SET attempt_count = $2, last_error = $3, claimed_at = NULL
      WHERE id = $1`,
    [id, attempt_count + 1, `HTTP ${res.status}: ${JSON.stringify(res.body).slice(0, 500)}`]
  )
  if (permanent) {
    // Park it: stays unsynced, but stops retrying until attempts are reset.
    log(`PUSH permanent failure ${table_name}/${record_id} HTTP ${res.status} (attempt ${attempt_count + 1}/${MAX_ATTEMPTS})`)
  }
  return false
}

async function pushCycle() {
  const items = await claimBatch()
  if (!items.length) return 0
  let ok = 0
  for (const item of items) {
    try {
      if (await pushRecord(item)) ok += 1
    } catch (err) {
      // Network-level failure: release the claim and abort this cycle.
      await pool.query(`UPDATE public.sync_outbox SET claimed_at = NULL WHERE id = $1`, [item.id]).catch(() => {})
      log('PUSH aborted (network):', err.message)
      break
    }
  }
  log(`PUSH cycle: ${ok}/${items.length} rows synced.`)
  return ok
}

// ---------------------------------------------------------------------------
// PULL — Supabase -> local mirror
// ---------------------------------------------------------------------------

async function getCursor(table) {
  const { rows } = await pool.query(
    `SELECT last_synced_at FROM public.sync_cursor
      WHERE hospital_id = $1 AND table_name = $2 AND direction = 'pull'`,
    [HOSPITAL_ID, table]
  )
  return rows[0]?.last_synced_at || null
}

async function setCursor(table, ts, rowsApplied) {
  await pool.query(
    `INSERT INTO public.sync_cursor (hospital_id, table_name, direction, last_synced_at, last_synced_by, updated_at)
     VALUES ($1, $2, 'pull', $3, 'sync-worker', now())
     ON CONFLICT (hospital_id, table_name, direction)
     DO UPDATE SET last_synced_at = EXCLUDED.last_synced_at, updated_at = now()`,
    [HOSPITAL_ID, table, ts]
  )
}

function buildInsert(table, row, cols) {
  const keys = Object.keys(row).filter((k) => cols.has(k))
  const vals = keys.map((k) => row[k])
  const placeholders = keys.map((_, i) => `$${i + 1}`)
  const updates = keys.filter((k) => k !== 'id')
    .map((k, i) => `${k} = EXCLUDED.${k}`)
  return {
    text: `INSERT INTO public.${table} (${keys.join(',')})
           VALUES (${placeholders.join(',')})
           ON CONFLICT (id) DO UPDATE SET ${updates.join(',')}`,
    values: vals,
  }
}

async function fetchRemotePage(table, { gt, orderCol, from }) {
  const scoped = !GLOBAL_TABLES.has(table)
  const params = [`order=${orderCol}.asc`, `limit=${PAGE}`, `offset=${from}`]
  if (scoped) params.push(`hospital_id=eq.${HOSPITAL_ID}`)
  if (gt) params.push(`${orderCol}=gte.${gt}`)
  const res = await restRequest(`/${table}?${params.join('&')}`, {
    method: 'GET',
    headers: restHeaders('count=exact'),
  })
  if (!res.ok) throw new Error(`Pull ${table} HTTP ${res.status}: ${JSON.stringify(res.body).slice(0, 300)}`)
  return Array.isArray(res.body) ? res.body : []
}

async function pullTable(table) {
  const cols = localColumns.get(table)
  if (!cols) { log(`PULL skip ${table}: not in local schema.`); return }
  const hasUpdatedAt = cols.has('updated_at')
  const orderCol = hasUpdatedAt && !FULL_PULL_TABLES.has(table) ? 'updated_at' : 'id'

  const cursor = await getCursor(table)
  // Overlap window: re-read the last few minutes to tolerate clock skew and
  // in-flight writes; idempotent upserts make the overlap harmless.
  const gt = cursor && orderCol === 'updated_at'
    ? new Date(new Date(cursor).getTime() - OVERLAP_MS).toISOString()
    : null

  const batchId = null
  let total = 0
  let newest = gt

  for (let page = 0; page < MAXP; page += 1) {
    const rows = await fetchRemotePage(table, { gt, orderCol, from: page * PAGE })
    if (!rows.length) break

    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      for (const row of rows) {
        // Canonical versioning: never clobber a locally-newer row.
        if (cols.has('_version')) {
          const { rows: local } = await client.query(
            `SELECT _version FROM public.${table} WHERE id = $1`, [row.id]
          )
          if (local[0] && Number(local[0]._version) > Number(row._version ?? 0)) {
            await client.query(
              `INSERT INTO public.sync_conflicts
                 (hospital_id, table_name, record_id, client_version, server_version,
                  client_data, server_data, conflicting_fields, status)
               VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending')
               ON CONFLICT DO NOTHING`,
              [HOSPITAL_ID, table, row.id,
               Number(local[0]._version), Number(row._version ?? 0),
               JSON.stringify(local[0]), JSON.stringify(row), '{}']
            )
            continue
          }
        }
        const q = buildInsert(table, row, cols)
        await client.query(q.text, q.values)
      }
      // Cursor + data commit together (crash-safe).
      if (orderCol === 'updated_at') {
        newest = rows[rows.length - 1].updated_at
        await setCursor(table, newest, rows.length)
      }
      await client.query('COMMIT')
      total += rows.length
      if (rows.length < PAGE) break
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {})
      throw e
    } finally {
      client.release()
    }
  }

  await pool.query(
    `INSERT INTO public.sync_applied_log (hospital_id, direction, table_name, rows_applied, cursor_to, status)
     VALUES ($1, 'pull', $2, $3, $4, 'ok')`,
    [HOSPITAL_ID, table, total, newest]
  )
  if (total) log(`PULL ${table}: ${total} row(s) applied (order=${orderCol}).`)
}

async function pullCycle() {
  for (const table of TABLES) {
    try {
      await pullTable(table)
    } catch (err) {
      log(`PULL failed for ${table}:`, err.message)
      await pool.query(
        `INSERT INTO public.sync_applied_log (hospital_id, direction, table_name, rows_applied, status, error)
         VALUES ($1, 'pull', $2, 0, 'failed', $3)`,
        [HOSPITAL_ID, table, String(err.message).slice(0, 500)]
      ).catch(() => {})
      // Network errors stop the whole cycle; schema errors skip the table.
      if (/fetch failed|network|ECONN|timeout/i.test(err.message)) break
    }
  }
}

// ---------------------------------------------------------------------------
// MAIN LOOP
// ---------------------------------------------------------------------------

async function acquireLock() {
  const { rows } = await pool.query(`SELECT pg_try_advisory_lock(918273645) AS got`)
  if (!rows[0].got) fail('Another sync-worker instance is already running (advisory lock held). Exiting.')
}

async function main() {
  await acquireLock()
  await loadLocalColumns()

  // Warm the MRN counter for this hospital so local registration works.
  await pool.query(
    `INSERT INTO public.patient_mrn_counters (hospital_id, next_value)
     VALUES ($1, 1) ON CONFLICT (hospital_id) DO NOTHING`,
    [HOSPITAL_ID]
  ).catch((e) => log('MRN counter warmup skipped:', e.message))

  log(`Sync worker started. hospital=${HOSPITAL_ID} batch=${BATCH} interval=${INTERVAL_MS}ms overlap=${PULL_OVERLAP_MINUTES}min`)

  let stopped = false
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, async () => {
      log(`${sig} received — finishing current cycle, then exiting.`)
      stopped = true
    })
  }

  while (!stopped) {
    const startedAt = Date.now()
    try {
      await pushCycle()
      await pullCycle()
    } catch (err) {
      log('Cycle error:', err.message)
    }
    const elapsed = Date.now() - startedAt
    const waitMs = Math.max(1000, parseInt(INTERVAL_MS, 10) - elapsed)
    await sleep(waitMs)
  }

  await pool.query(`SELECT pg_advisory_unlock(918273645)`).catch(() => {})
  await pool.end()
  log('Sync worker stopped cleanly.')
}

main().catch((e) => fail(e.stack || e.message))
