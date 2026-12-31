# STAGE 0D — PATCHES (changed portions only + exactly where to put them)

Per your instruction: **no complete file rewrites for existing files.** Each
patch below shows ONLY the changed portion and where it goes. All patches are
ALREADY APPLIED in this repository working tree (uncommitted) and
syntax-verified (esbuild / node --check). If you are applying them to another
copy of the repo by hand, follow the placement notes exactly.

Quick map:

| Patch | File | Purpose |
|---|---|---|
| P1a | src/lib/useOfflineTable.js | export the shared IndexedDB opener |
| P1b | src/lib/useOfflineTable.syncPatch.js | use that opener (fixes v3-vs-v5 VersionError) + stop stripping hospital_id |
| P2 | src/lib/audit.js | offline-safe audit trail |
| P3 | src/context/AuthContext.jsx | offline cold-start restore |
| P4 | src/lib/supabaseClient.js | fail loudly on missing env |
| P5 | env.example | seeder + sync-worker variables |
| CLEANUP | 6 deleted dead files | see list at the end |
| P6 (recipe, NOT applied) | useOfflineTable.js + useOfflineTable.syncPatch.js + conflictResolver.js | wire conflict detection into the queue — Stage 1.4 decision |
| SQL | patches/supabase-fixes-stage0d.sql | cloud repairs C1–C5 — proposal, NOT executed |

---

## P1a — src/lib/useOfflineTable.js

WHERE: line 73, the `OPEN INDEXED DB` section. The function declaration only.

BEFORE:
```js
function openDB() {
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) {
```

AFTER (replace those first 3 lines):
```js
// EXPORTED: useOfflineTable.syncPatch.js reuses this exact opener so the
// whole app opens IndexedDB at ONE version (5) with the same index setup.
// The syncPatch previously opened the DB at v3 with its own opener, which
// threw VersionError on every device already at v5 and silently killed
// useSyncHealth / the queue viewer / conflict polling.
export function openDB() {
  return new Promise((resolve, reject) => {
    if (!window.indexedDB) {
```
(nothing else in this 1,672-line file changed)

---

## P1b — src/lib/useOfflineTable.syncPatch.js (3 small portions)

**Portion 1 — top of file.** Right after the existing conflictResolver import
(lines 19–23), ADD one import (do not touch the existing ones):

```js
// FIX (Stage 0D): reuse the ONE shared IndexedDB opener from useOfflineTable.
// This file used to declare its own DB_NAME/DB_VERSION(3)/openDBSync() which
// threw VersionError on every device whose database is already at v5 —
// useSyncHealth, getQueueStats, retryRecord and discardPendingRecord then
// silently never worked. Importing the shared opener also guarantees the
// store + its indexes exist before we read from them.
```
and REPLACE the whole block near line 129:
```js
const DB_NAME = 'HospitalOfflineDB';
const DB_VERSION = 3;
const STORE_NAME = 'offline_records';

function openDBSync() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
```
WITH (place it just after `import { useState, useEffect } from 'react';`):
```js
import { openDB } from './useOfflineTable';

// Backwards-compatible alias: everything below still calls openDBSync(),
// but it now resolves to the shared v5 opener (same store, same indexes).
const openDBSync = openDB;
```

**Portion 2 — `stripMetadataForWrite()` (line ~100).** Replace:
```js
  delete out._deleted;
  delete out.table_name;
  delete out.hospital_id;
  delete out.created_at;
  delete out.updated_at;
  return out;
```
WITH:
```js
  delete out._deleted;
  delete out.table_name;
  // FIX (Stage 0D): hospital_id must NOT be stripped. Every RLS policy on
  // the server checks hospital_id, and an upsert that INSERTS a new row
  // without it fails with a not-null violation. The old version deleted it,
  // so any versionAwareUpsert of a not-yet-persisted row could never sync.
  delete out.created_at;
  delete out.updated_at;
  return out;
```

WHY: the sync health indicator, queue viewer and conflict polling were dead
on every device whose IndexedDB was already at v5 (which is all of them).

---

## P2 — src/lib/audit.js (2 portions)

**Portion 1 — very top.** AFTER `import { supabase } from './supabaseClient'`
ADD:
```js
// Stage 0D FIX: audit rows written while offline used to be dropped on the
// floor (the direct insert failed and the event vanished). We now reuse the
// SAME IndexedDB opener the offline sync layer uses, so a failed/offline
// audit write is parked in the offline queue and drains with it.
// (No circular import: useOfflineTable never imports audit.js.)
import { openDB } from './useOfflineTable'

const OFFLINE_STORE = 'offline_records'
```

**Portion 2 — inside `writeAudit()`.** Replace the two failure exits:

REPLACE (in the `if (error)` branch):
```js
      console.warn('writeAudit could not save audit event:', error.message)
      return false
```
WITH:
```js
      console.warn('writeAudit could not save audit event:', error.message)
      // Stage 0D FIX: a plain network failure must not destroy the trail.
      // Park the row locally (it drains with the normal sync queue).
      const parked = await parkAuditEventOffline(payload)
      if (parked) return true
      return false
```

REPLACE (in the outer `catch`):
```js
  } catch (err) {
    console.warn('writeAudit failed:', err?.message || err)
    return false
  }
}
```
WITH:
```js
  } catch (err) {
    console.warn('writeAudit failed:', err?.message || err)
    const parked = await parkAuditEventOffline({
      hospital_id: hospitalId,
      facility_id: facilityId || null,
      actor_id: actor?.id || null,
      actor_role: actor?.role || null,
      actor_name: actor?.full_name || null,
      action,
      entity_type: entityType,
      entity_id: entityId || null,
      patient_id: patientId || null,
      summary: summary || null,
      metadata,
    })
    return parked
  }
}

// ---------------------------------------------------------------------
// Stage 0D FIX — OFFLINE AUDIT PARKING (append this NEW function at the
// very bottom of audit.js)
// ---------------------------------------------------------------------
async function parkAuditEventOffline(payload) {
  try {
    if (!payload?.hospital_id) return false
    if (typeof window === 'undefined' || !window.indexedDB) return false
    const db = await openDB()
    const record = {
      id: (crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(16).slice(2)}`),
      ...payload,
      table_name: 'audit_events',
      hospital_id: payload.hospital_id,
      _synced: false,
      _deleted: false,
      _syncError: false,
      _syncErrorMessage: null,
      _syncErrorKind: null,
      _syncAttempts: 0,
      created_at: payload.created_at || new Date().toISOString(),
    }
    await new Promise((resolve, reject) => {
      const tx = db.transaction(OFFLINE_STORE, 'readwrite')
      tx.objectStore(OFFLINE_STORE).put(record)
      tx.oncomplete = resolve
      tx.onerror = () => reject(tx.error)
    })
    return true
  } catch (err) {
    console.warn('Could not park audit event offline:', err?.message || err)
    return false
  }
}
```

WHY: ~40 components call writeAudit; offline actions produced no audit
events at all. audit_events is already exempt from the subscription lock and
in TABLE_SYNC_ORDER, so parked rows drain with the normal queue.

---

## P3 — src/context/AuthContext.jsx (4 portions)

**Portion 1 —** after `const PROFILE_COLUMNS = [...].join(',')` (line 32),
ADD:
```js
// =====================================================================
// Stage 0D FIX — OFFLINE SESSION CACHE
// Reloading while offline used to leave profile=null and hospital=null,
// so every module rendered with no data context even though IndexedDB
// held a full offline copy. We persist the last loaded profile/hospital
// in localStorage and restore them when the live load fails.
// =====================================================================
const AUTH_CACHE_KEY = 'gmh.auth.cache.v1'

function readAuthCache(){
  try {
    const raw = localStorage.getItem(AUTH_CACHE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!parsed?.savedAt || (Date.now() - new Date(parsed.savedAt).getTime()) > 7 * 24 * 3600 * 1000) return null
    return parsed
  } catch { return null }
}

function writeAuthCache(patch){
  try {
    const next = { ...readAuthCache(), ...patch, savedAt: new Date().toISOString() }
    localStorage.setItem(AUTH_CACHE_KEY, JSON.stringify(next))
  } catch { /* storage full/blocked — offline restore is best-effort */ }
}
```

**Portion 2 —** in `loadProfileAndHospital()`, in the failure branch
(`if (profileErr || !profileData) { ... }`), REPLACE the tail:
```js
      setProfile(null)
      setHospital(null)
      return
    }
```
WITH:
```js
      // Stage 0D FIX: offline (or unreachable) cold start. Restore the last
      // known profile/hospital from localStorage instead of rendering with
      // no data context. A live refresh will overwrite this on reconnect.
      const cached = readAuthCache()
      if (cached?.profile?.id === userId) {
        console.warn('AuthContext: could not reach Supabase — restoring cached profile/hospital for offline mode.')
        setProfile(cached.profile)
        setUserRole(cached.profile.role)
        if (cached.profile.role === 'owner' && !cached.profile.hospital_id) {
          setOwnerHospitals(cached.ownerHospitals || [])
          if (cached.selectedHospitalId && cached.hospital) {
            setOwnerSelectedHospitalId(cached.selectedHospitalId)
            setHospital(cached.hospital)
            previousHospitalRef.current = cached.hospital.id
          } else {
            setHospital(null)
          }
        } else {
          setHospital(cached.hospital || null)
          previousHospitalRef.current = cached.hospital?.id || null
        }
        return
      }
      setProfile(null)
      setHospital(null)
      return
    }
```

**Portion 3 —** three one-line additions as cache writers:
- after `setProfile(profileData); setUserRole(profileData.role);` ADD
  `writeAuthCache({ profile: profileData })`
- in `loadHospitalById()`, after `setHospital(hospitalData || null)` ADD
  `writeAuthCache({ hospital: hospitalData || null })`
- in `loadOwnerHospitals()`, inside the success `if` ADD
  `writeAuthCache({ ownerHospitals: data })`
- in `selectOwnerHospital()`, before `await loadHospitalById(hospitalId)` ADD
  `writeAuthCache({ selectedHospitalId: hospitalId })`

**Portion 4 —** in `signOut()`, inside the localStorage cleanup block, ADD:
```js
      // Stage 0D FIX: a new user must never inherit the previous user's
      // cached profile/hospital — clear the offline auth cache on sign-out.
      localStorage.removeItem(AUTH_CACHE_KEY)
```

WHY: offline reload previously bricked the whole UI. Now the last session
context is restored (7-day staleness cap; cleared on sign-out; authorization
itself remains server/RLS-owned).

---

## P4 — src/lib/supabaseClient.js (whole file is 6→20 lines; shown in full
only because it IS the changed portion — nothing was lost)

```js
import { createClient } from '@supabase/supabase-js'

// Stage 0D FIX: fail loudly and clearly when the env vars are missing.
const supabaseUrl = import.meta.env.VITE_SUPABASE_URL
const supabaseAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY

if (!supabaseUrl || !supabaseAnonKey) {
  throw new Error(
    'Supabase is not configured. Define VITE_SUPABASE_URL and ' +
    'VITE_SUPABASE_ANON_KEY in your .env file (see env.example), then ' +
    'restart the dev server / rebuild.'
  )
}

export const supabase = createClient(supabaseUrl, supabaseAnonKey)
```

## P5 — env.example (append at the end)

```env
# Optional seeder overrides (used only by `npm run seed` inside server/).
SEED_EMAIL=
SEED_PASSWORD=

# --- Cloud sync worker (server/sync-worker.js) - Stage 0D ---
SUPABASE_URL=
# Service-role key. DANGER: full admin access. Lives ONLY in this file on the
# LAN server. Never commit it, never put it in the browser app.
SUPABASE_SYNC_KEY=
HOSPITAL_ID=
BATCH_SIZE=200
INTERVAL_MS=30000
PULL_OVERLAP_MINUTES=5
OUTBOX_MAX_ATTEMPTS=10
```

---

## CLEANUP — 6 files deleted (all verified unreferenced; git-recoverable)

```
git rm "src/pages/dashboard/Overview.jsx#U2060"        # duplicate, invisible char in name
git rm "src/pages/dashboard/Overview.jsx⁠"              # byte-identical duplicate
git rm  src/components/dashboard/DashboardOverview.legacy.jsx   # empty, unimported
git rm  src/lib/db/localDb.js                          # empty, unimported
git rm  src/lib/db/syncEngine.js                       # empty, unimported
git rm  public/sw.js                                   # 1-byte stub; vite-plugin-pwa generates the real one
```

---

## P6 — RECIPE ONLY (NOT applied): wire conflict detection into the queue

Deliberately deferred to Stage 1.4 because today's `versionAwareUpsert`
bypasses three protections the queue depends on (schema-column retry,
billable_charges twin reconciliation, permission auto-discard) and
`isOptimisticLockError` misclassifies duplicate-key errors (message contains
"conflict"/"23505"). When approved, in order:

1. conflictResolver.js — replace `isOptimisticLockError` body with:
```js
export function isOptimisticLockError(error) {
  if (!error) return false;
  const code = String(error.code || '');
  const msg = (error.message || '').toLowerCase();
  // Real optimistic-lock signals only: an explicit 409 from PostgREST or a
  // trigger-raised version error. Duplicate-key (23505) is NOT a lock error —
  // the queue reconciles those separately.
  return code === '409' || /version (mismatch|conflict)|concurrent update/i.test(msg);
}
```
2. useOfflineTable.js — inside `flushTableQueue`, in the write branch, wrap
   the upsert: if the record carries `_version` and the table is in
   `CONFLICT_SENSITIVE_TABLES`, call `versionAwareUpsert(record.table_name,
   record)` first; on `result.conflict` mark the local record
   `_conflict: true, _conflictReason: 'version'` and `continue` (do not
   mark synced).
3. syncPatch.js `versionAwareUpsert` — keep `hospital_id` in the payload
   (already fixed by P1b) and pass the payload through
   `cleanSupabasePayload` instead of the local stripper so the PGRST204
   retry path still applies.

## SQL — patches/supabase-fixes-stage0d.sql (proposal, NOT executed)

Covers: E19 invoice_reminders rebuild, E20 writeoffs normalization, E22
search_path ×14 + EXECUTE grants + record_conflict_resolution allow-list +
_last_editor stamping, E24 invoices.finalized_by, E17 the 4 missed version
tables. Read its header before running anything.
