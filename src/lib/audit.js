import { supabase } from './supabaseClient'
// Stage 0D FIX: audit rows written while offline used to be dropped on the
// floor (the direct insert failed and the event vanished). We now reuse the
// SAME IndexedDB opener the offline sync layer uses, so a failed/offline
// audit write is parked in the offline queue and drains with it.
// (No circular import: useOfflineTable never imports audit.js.)
import { openDB } from './useOfflineTable'

const OFFLINE_STORE = 'offline_records'

// =====================================================================
// GOODIE-MEDHUB — Audit trail helper (Stage 1)
//
// Writes one append-only row to `audit_events` (migration 007). The
// table has no UPDATE/DELETE policies, so once written an audit event
// cannot be edited or erased through the API.
//
// writeAudit() NEVER throws. An audit failure must not block the
// clinical action that produced it — failures are logged to the
// console so they can be spotted, and the caller continues.
//
// Stage 1 wires this into the sensitive actions that already exist
// (patient archival, staff deactivation). Patient merge (Stage 2) and
// queue-priority overrides will use the same helper.
// =====================================================================

export async function writeAudit({
  hospitalId,
  facilityId = null,
  actor = null,          // the acting user's profile row (id, role, full_name)
  action,                // e.g. 'patient.archive', 'staff.deactivate'
  entityType,            // e.g. 'patient', 'staff', 'prescription'
  entityId = null,
  patientId = null,
  summary = null,        // human-readable one-liner shown in the audit list later
  metadata = {},         // structured details (before/after values etc.)
}) {
  try {
    if (!hospitalId || !action || !entityType) {
      console.warn('writeAudit skipped — hospitalId, action and entityType are required')
      return false
    }

    const payload = {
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
    }

    const { error } = await supabase.from('audit_events').insert(payload)
    if (error) {
      // Common expected cause before migration 007 has been applied:
      // the table simply does not exist yet (PGRST205).
      console.warn('writeAudit could not save audit event:', error.message)
      // Stage 0D FIX: a plain network failure must not destroy the trail.
      // Park the row locally (it drains with the normal sync queue).
      const parked = await parkAuditEventOffline(payload)
      if (parked) return true
      return false
    }
    return true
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
// Stage 0D FIX — OFFLINE AUDIT PARKING
//
// Saves one audit_events row into the app's existing offline queue store
// ('offline_records' in IndexedDB 'HospitalOfflineDB' v5) with the same
// _synced/_deleted bookkeeping fields flushTableQueue() expects. The row
// is flushed to Supabase by the normal queue drain (mount flush, online
// event, 60s retry timer, logout flush) — no extra timers needed here.
// Never throws: an audit failure must never block the clinical action.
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
