import { useMemo } from 'react'
import { useOfflineTable } from '../../../lib/useOfflineTable'
import { canAccessModule, FULL_ACCESS_ROLES } from '../../../lib/permissions'
import { getTimezone, dayKeyInZone, todayKeyInZone } from '../../../lib/datetime'
import { labStage } from '../../../lib/lab'

// =====================================================================
// GOODIE-MEDHUB — data layer for the hospital overview dashboard.
//
// Rules of this file:
//  * It only READS. It reuses useOfflineTable, so the IndexedDB cache,
//    offline reads and sync keep working exactly as before.
//  * A table is only loaded when the signed-in role may see that area
//    (passing a null hospital id makes useOfflineTable skip the table).
//  * Every number below follows a rule that already exists in the app;
//    the rule's origin is named in a comment next to it.
// =====================================================================

const DAY = 86400000
const SERIES_DAYS = 90 // history kept for sparklines, week-over-week and the chart ranges

// What may this role see on the overview? Built from the existing
// permissions.js so there is no second permission system.
// 'cmd' (Chief Medical Director) is documented as "view every module,
// read-only", so it gets the full read view here.
export function getDashboardAccess(role) {
  const viewAll = FULL_ACCESS_ROLES.includes(role) || role === 'cmd'
  const has = (k) => viewAll || canAccessModule(role, k)
  return {
    viewAll,
    patients: has('patients'),
    appointments: has('appointments'),
    triage: has('nursing') || has('doctor'),
    beds: has('admissions') || has('ipd'),
    lab: has('laboratory'),
    pharmacy: has('pharmacy') || has('inventory'),
    finance: has('billing'),
    activity: viewAll, // audit events can name patients: admins / owner / CMD only
    // Clinical early-warning alerts carry patient identity and clinical
    // values — same visibility rule as the triage encounter records
    // (Nursing / Doctor Workbench users, plus view-all roles).
    alerts: has('nursing') || has('doctor'),
    // Medication-safety signals come from the MAR chart
    // (medication_administrations), which Nursing manages.
    mar: has('nursing') || has('doctor'),
  }
}

// Count records per calendar day (hospital timezone) for the last `days`
// days, oldest first. Returns [{ key, label, value }].
function dailySeries(rows, getDate, days, tz, now) {
  const out = []
  const index = new Map()
  for (let i = days - 1; i >= 0; i--) {
    const key = dayKeyInZone(new Date(now.getTime() - i * DAY), tz)
    const point = { key, value: 0 }
    index.set(key, point)
    out.push(point)
  }
  for (const row of rows) {
    const d = getDate(row)
    if (!d) continue
    const point = index.get(dayKeyInZone(d, tz))
    if (point) point.value += 1
  }
  return out
}

function dailySum(rows, getDate, getAmount, days, tz, now) {
  const out = []
  const index = new Map()
  for (let i = days - 1; i >= 0; i--) {
    const key = dayKeyInZone(new Date(now.getTime() - i * DAY), tz)
    const point = { key, value: 0 }
    index.set(key, point)
    out.push(point)
  }
  for (const row of rows) {
    const d = getDate(row)
    if (!d) continue
    const point = index.get(dayKeyInZone(d, tz))
    if (point) point.value += Number(getAmount(row) || 0)
  }
  return out
}

// % change of the last 7 days vs the 7 days before. Returns null when
// there is no earlier history to compare with (we never invent a figure).
export function weekOverWeek(series) {
  if (!series || series.length < 14) return null
  const last = series.slice(-7).reduce((s, p) => s + p.value, 0)
  const prev = series.slice(-14, -7).reduce((s, p) => s + p.value, 0)
  if (prev <= 0) return null
  return Math.round(((last - prev) / prev) * 100)
}

export function useHospitalDashboard(hospital, profile) {
  const role = profile?.role
  const access = useMemo(() => getDashboardAccess(role), [role])
  const tz = getTimezone(hospital)
  const hid = hospital?.id

  // Only the tables this role may see are loaded.
  const on = (allowed) => (allowed ? hid : null)
  const pts = useOfflineTable('patients', on(access.patients))
  const appts = useOfflineTable('appointments', on(access.appointments))
  const vitals = useOfflineTable('patient_vitals', on(access.triage))
  const beds = useOfflineTable('beds', on(access.beds))
  const adms = useOfflineTable('admissions', on(access.beds))
  const admReqs = useOfflineTable('admission_requests', on(access.beds))
  const labTests = useOfflineTable('lab_tests', on(access.lab))
  const labOrders = useOfflineTable('lab_orders', on(access.lab))
  const stock = useOfflineTable('inventory_items', on(access.pharmacy))
  const invoices = useOfflineTable('invoices', on(access.finance))
  const audit = useOfflineTable('audit_events', on(access.activity))
  // Command-centre additions (4B-2) — same offline gateway, same
  // hospital scoping and RLS as the tables above:
  //   patient_vitals_alerts    written by Nursing.jsx when a saved vital
  //                            crosses a configured hospital limit
  //                            (migration 058). Live clinical alerts.
  //   medication_administrations — the MAR chart (MedicationChart.jsx).
  //                            Used to DERIVE overdue-dose indicators;
  //                            they are not alert records.
  const vitalsAlerts = useOfflineTable('patient_vitals_alerts', on(access.alerts))
  const medAdmins = useOfflineTable('medication_administrations', on(access.mar))

  const all = [pts, appts, vitals, beds, adms, admReqs, labTests, labOrders, stock, invoices, audit, vitalsAlerts, medAdmins]
  const loading = all.some((t) => t.loading)
  const isOnline = pts.isOnline
  const pendingSync = pts.pendingCount

  const data = useMemo(() => {
    const now = new Date()
    const today = todayKeyInZone(tz)
    const isToday = (iso) => !!iso && dayKeyInZone(iso, tz) === today
    const m = { today }

    // ---- Patients & queue (patients.queue_status: waiting / in_consultation / discharged)
    const patients = pts.records
    m.totalPatients = patients.length
    m.registeredToday = patients.filter((p) => isToday(p.created_at)).length
    m.waitingList = patients.filter((p) => p.queue_status === 'waiting')
    m.consultList = patients.filter((p) => p.queue_status === 'in_consultation')
    m.queueDischargedToday = patients.filter(
      (p) => p.queue_status === 'discharged' && isToday(p.queue_updated_at)
    )
    m.ancCount = patients.filter((p) => p.category === 'anc').length // same rule as AncPatients.jsx
    m.registrationSeries = dailySeries(patients, (p) => p.created_at, SERIES_DAYS, tz, now)
    // Patient growth = running total of registered patients. Patients registered
    // before the 90-day window form the starting base, so the last point is
    // always the real total shown elsewhere on the dashboard.
    const registeredInWindow = m.registrationSeries.reduce((sum, pt) => sum + pt.value, 0)
    let runningTotal = m.totalPatients - registeredInWindow
    m.growthSeries = m.registrationSeries.map((pt) => { runningTotal += pt.value; return { key: pt.key, value: runningTotal } })
    const nameById = new Map(patients.map((p) => [p.id, p.full_name || [p.surname, p.other_names].filter(Boolean).join(' ')]))

    // ---- Triage / consultation records (patient_vitals rows are the encounter record)
    m.triageSeries = dailySeries(vitals.records, (v) => v.created_at, SERIES_DAYS, tz, now)
    m.triageToday = vitals.records.filter((v) => isToday(v.created_at)).length

    // ---- Appointments (statuses that exist: scheduled / completed / cancelled)
    const ap = appts.records
    const apToday = ap.filter((a) => isToday(a.appointment_time))
    m.apptToday = apToday.length
    m.apptScheduledToday = apToday.filter((a) => a.status === 'scheduled').length
    m.apptCompletedToday = apToday.filter((a) => a.status === 'completed').length
    m.apptCancelledToday = apToday.filter((a) => a.status === 'cancelled').length
    m.apptUpcoming = ap
      .filter((a) => a.status === 'scheduled' && new Date(a.appointment_time) >= new Date(now.getTime() - 15 * 60000))
      .sort((a, b) => new Date(a.appointment_time) - new Date(b.appointment_time))
      .slice(0, 6)
    m.apptSeries = dailySeries(ap, (a) => a.appointment_time, SERIES_DAYS, tz, now)

    // ---- Beds & admissions (real beds table; occupancy never guessed from patient counts)
    const bd = beds.records
    m.bedsTotal = bd.length
    m.bedsOccupied = bd.filter((b) => b.status === 'occupied').length
    m.bedsAvailable = bd.filter((b) => b.status === 'available').length
    m.bedsCleaning = bd.filter((b) => b.status === 'cleaning').length
    m.bedsReserved = bd.filter((b) => b.status === 'reserved').length
    m.occupancyPct = m.bedsTotal > 0 ? Math.round((m.bedsOccupied / m.bedsTotal) * 100) : null
    const activeAdm = adms.records.filter((a) => a.status === 'active')
    m.admittedList = activeAdm.map((a) => ({ id: a.id, name: nameById.get(a.patient_id) || 'Patient', ward: a.ward, at: a.admitted_at }))
    m.admittedCount = activeAdm.length
    m.admittedToday = adms.records.filter((a) => isToday(a.admitted_at)).length
    m.dischargedToday = adms.records.filter((a) => a.status === 'discharged' && isToday(a.discharge_date)).length
    m.pendingAdmissionRequests = admReqs.records.filter((r) => r.status === 'pending').length
    m.admissionSeries = dailySeries(adms.records, (a) => a.admitted_at, SERIES_DAYS, tz, now)
    // Patient census = how many admitted patients were still in hospital at the end of each day.
    // A stay counts if it started on/before that day and has not ended by then: it is still 'active',
    // or its discharge_date falls on a later day. Stays that ended without a recorded date are skipped
    // rather than guessed.
    const stays = adms.records
      .filter((a) => a.admitted_at)
      .map((a) => ({
        from: dayKeyInZone(a.admitted_at, tz),
        to: a.status === 'active' ? null : (a.discharge_date ? dayKeyInZone(a.discharge_date, tz) : undefined),
      }))
      .filter((st) => st.to !== undefined)
    m.censusSeries = m.admissionSeries.map((pt) => ({
      key: pt.key,
      value: stays.filter((st) => st.from <= pt.key && (st.to === null || st.to > pt.key)).length,
    }))

    // ---- Laboratory (lab_tests + lab_orders, stages from lib/lab.js — same as Laboratory.jsx)
    const labs = [...labTests.records, ...labOrders.records].filter((t) => labStage(t.status) !== 'cancelled')
    const stageCount = { ordered: 0, sample_collected: 0, processing: 0, completed: 0 }
    labs.forEach((t) => { stageCount[labStage(t.status)] += 1 })
    m.lab = stageCount
    m.labPending = stageCount.ordered + stageCount.sample_collected + stageCount.processing
    m.labCompletedToday = labs.filter((t) => labStage(t.status) === 'completed' && isToday(t.resulted_at)).length
    m.labSeries = dailySeries(labs, (t) => t.requested_at || t.created_at, SERIES_DAYS, tz, now)

    // ---- Pharmacy (inventory_items — the table Pharmacy.jsx / Inventory.jsx use)
    const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0)
    const daysToExpiry = (it) => {
      if (!it.expiry_date) return null
      const e = new Date(it.expiry_date); e.setHours(0, 0, 0, 0)
      return (e.getTime() - startOfToday.getTime()) / DAY
    }
    const items = stock.records
    m.stockOut = items.filter((i) => Number(i.quantity || 0) <= 0).length
    m.stockLow = items.filter((i) => Number(i.quantity || 0) > 0 && Number(i.quantity || 0) <= Number(i.reorder_level || 0)).length
    m.stockExpired = items.filter((i) => { const d = daysToExpiry(i); return d !== null && d < 0 }).length
    m.stockExpiring = items.filter((i) => { const d = daysToExpiry(i); return d !== null && d >= 0 && d <= 30 }).length
    m.stockAlerts = m.stockOut + m.stockLow
    m.stockTotal = items.length
    m.stockWatch = items
      .filter((i) => Number(i.quantity || 0) <= Number(i.reorder_level || 0))
      .sort((a, b) => Number(a.quantity || 0) - Number(b.quantity || 0))
      .slice(0, 4)
      .map((i) => ({ id: i.id, name: i.name, qty: Number(i.quantity || 0), reorder: Number(i.reorder_level || 0), unit: i.unit }))

    // ---- Finance (same rules as Billing.jsx: revenue = amount_paid on invoices created today;
    //      outstanding = balance of invoices not paid / cancelled)
    const inv = invoices.records
    m.revenueToday = inv.filter((i) => isToday(i.created_at)).reduce((s, i) => s + Number(i.amount_paid || 0), 0)
    m.outstanding = inv.filter((i) => i.status !== 'paid' && i.status !== 'cancelled').reduce((s, i) => s + Number(i.balance || 0), 0)
    m.outstandingCount = inv.filter((i) => i.status !== 'paid' && i.status !== 'cancelled' && Number(i.balance || 0) > 0).length
    m.invoicesToday = inv.filter((i) => isToday(i.created_at)).length
    m.revenueSeries = dailySum(inv, (i) => i.created_at, (i) => i.amount_paid, SERIES_DAYS, tz, now)

    // ---- Recent activity (audit_events; only exists for events the app already audits)
    m.activity = [...audit.records]
      .sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
      .slice(0, 8)

    // ===================================================================
    // 4B-2 command-centre additions. Every figure below comes from an
    // existing table and an existing rule; nothing is invented.
    // ===================================================================

    // ---- Appointment completion (real statuses only; null when there is
    //      nothing completed-or-cancelled to compare against, never a guess)
    m.apptCompletionToday = (m.apptCompletedToday + m.apptCancelledToday) > 0
      ? Math.round((m.apptCompletedToday / (m.apptCompletedToday + m.apptCancelledToday)) * 100)
      : null

    // ---- Revenue week-over-week (same rule as revenueSeries: amount_paid)
    const rev = m.revenueSeries
    m.revenueThisWeek = rev.slice(-7).reduce((s, p) => s + p.value, 0)
    m.revenuePrevWeek = rev.slice(-14, -7).reduce((s, p) => s + p.value, 0)

    // ---- Live clinical early-warning alerts (patient_vitals_alerts).
    //      status='active' rows are genuinely unresolved alerts created
    //      by the vitals early-warning system (Nursing, migration 058).
    const alerts = vitalsAlerts.records
    m.liveAlerts = alerts
      .filter((a) => a.status !== 'resolved')
      .sort((a, b) => new Date(b.recorded_at || b.created_at) - new Date(a.recorded_at || a.created_at))
      .slice(0, 10)
      .map((a) => ({
        id: a.id,
        patientName: a.patient_name || 'Patient',
        severity: a.severity || 'informational',
        vitalName: a.vital_name,
        value: a.vital_value,
        unit: a.vital_unit,
        direction: a.limit_direction,
        reason: a.reason,
        at: a.recorded_at || a.created_at,
        status: a.status,
      }))
    m.liveAlertsCount = alerts.filter((a) => a.status !== 'resolved').length
    m.liveAlertsCritical = alerts.filter((a) => a.status !== 'resolved' && a.severity === 'critical').length
    // Cardio-respiratory subset for the anatomy panel's Thorax region
    // (clinical integrity: ONLY these vitals map onto the thorax —
    // see src/lib/anatomy/anatomyRegions.js for the rule).
    const CARDIO_VITALS = new Set(['blood_pressure', 'systolic_bp', 'diastolic_bp', 'pulse_rate', 'spo2', 'respiratory_rate'])
    m.thoraxAlertsCount = alerts.filter((a) => a.status !== 'resolved' && CARDIO_VITALS.has(a.vital_name)).length

    // ---- Medication safety signal (DERIVED, not alert records).
    //      Same rule as the MAR chart (MedicationChart.jsx isOverdue):
    //      a dose is overdue when its next_dose time has passed and no
    //      later entry for that same drug has been logged since.
    const admins = medAdmins.records
    const latestPerDrug = new Map()
    for (const e of admins) {
      const key = String(e.drug_name || '').trim().toLowerCase()
      if (!key || !e.entry_date) continue
      const ts = new Date(`${e.entry_date}T${e.entry_time || '00:00'}`)
      if (Number.isNaN(ts.getTime())) continue
      const existing = latestPerDrug.get(key)
      if (!existing || ts > existing.ts) latestPerDrug.set(key, { id: e.id, ts, e })
    }
    m.marOverdue = admins
      .filter((e) => {
        if (!e.next_dose || !e.entry_date) return false
        const latest = latestPerDrug.get(String(e.drug_name || '').trim().toLowerCase())
        if (!latest || latest.id !== e.id) return false // a later dose was already given
        const due = new Date(`${e.entry_date}T${e.next_dose}`)
        return !Number.isNaN(due.getTime()) && due < now
      })
      .slice(0, 6)
      .map((e) => ({
        id: e.id,
        patientName: e.patient_name || 'Patient',
        drug: e.drug_name,
        due: `${e.entry_date}T${e.next_dose}`,
      }))
    m.marOverdueCount = m.marOverdue.length

    // ---- Emergency / admission queue (derived from existing records).
    //      This hospital system has no separate emergency-management
    //      module: the queue below is DERIVED from admission requests
    //      and the reception waiting list — it is not a live triage feed.
    const PRIORITY_RANK = { Emergency: 0, Urgent: 1, Normal: 2 }
    m.admissionQueue = admReqs.records
      .filter((r) => r.status === 'pending')
      .sort((a, b) => (PRIORITY_RANK[a.priority] ?? 3) - (PRIORITY_RANK[b.priority] ?? 3) || new Date(b.created_at) - new Date(a.created_at))
      .slice(0, 8)
      .map((r) => ({
        id: r.id,
        patientName: r.patient_name || nameById.get(r.patient_id) || 'Patient',
        priority: r.priority || 'Normal',
        reason: r.reason,
        ward: r.requested_ward,
        bedType: r.requested_bed_type,
        at: r.created_at,
      }))
    m.admissionQueueCount = admReqs.records.filter((r) => r.status === 'pending').length

    // Triage urgency for the waiting list comes from each patient's
    // latest vitals row (Nursing assigns Routine / Urgent / Emergency at
    // triage). Patients without a triage record show "—" — never a guess.
    const latestVitalsByPatient = new Map()
    for (const v of vitals.records) {
      if (!v.patient_id) continue
      const ts = new Date(v.recorded_at || v.created_at)
      const existing = latestVitalsByPatient.get(v.patient_id)
      if (!existing || ts > existing.ts) latestVitalsByPatient.set(v.patient_id, { ts, urgency: v.urgency })
    }
    m.waitingWithUrgency = m.waitingList
      .slice(0, 8)
      .map((p) => ({
        id: p.id,
        name: p.full_name || 'Unnamed patient',
        meta: p.hospital_number,
        at: p.queue_updated_at,
        urgency: latestVitalsByPatient.get(p.id)?.urgency || null,
      }))

    // ---- Activity by role (audit_events, last 7 days, view-all roles only)
    const weekAgo = new Date(now.getTime() - 7 * DAY)
    const roleCounts = new Map()
    for (const e of audit.records) {
      if (!e.created_at || new Date(e.created_at) < weekAgo) continue
      const key = e.actor_role || 'unassigned'
      roleCounts.set(key, (roleCounts.get(key) || 0) + 1)
    }
    m.activityByRole = [...roleCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([role, n]) => ({ role, n }))

    return m
  }, [pts.records, appts.records, vitals.records, beds.records, adms.records, admReqs.records,
      labTests.records, labOrders.records, stock.records, invoices.records, audit.records,
      vitalsAlerts.records, medAdmins.records, tz])

  return { access, data, loading, isOnline, pendingSync, tz }
}
