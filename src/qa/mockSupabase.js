// =====================================================================
// GOODIE MEDHUB V2 — QA-ONLY mock Supabase client
//
// This file replaces src/lib/supabaseClient.js ONLY inside the QA
// harness (qa.html + vite.qa.config.js alias). Production code never
// imports it: the production bundle keeps the real Supabase client.
//
// Purpose: render the REAL dashboard components against controlled
// synthetic data so layout, themes, empty states and the fallback
// ladder can be screenshotted and measured without touching a real
// hospital's Supabase instance. The fixtures are SYNTHETIC — they are
// not hospital data and never ship in the production bundle.
//
// Empty mode: append ?empty=1 to the harness URL to serve zero rows
// (empty-state testing).
// =====================================================================

const EMPTY_MODE = typeof window !== 'undefined' && window.location.search.includes('empty=1')
// ?seed=1: the harness writes fixtures straight into IndexedDB (bulk) and
// the mock returns zero rows, so the app reads the seeded local store
// instead of replaying the record-by-record network pull.
const SEED_MODE = typeof window !== 'undefined' && window.location.search.includes('seed=1')

// ---- synthetic fixture generator (relative to "now") -----------------
const DAY = 86400000
const NOW = Date.now()
const iso = (daysAgo, hour = 9, min = 0) => {
  const d = new Date(NOW - daysAgo * DAY)
  d.setHours(hour, min, 0, 0)
  return d.toISOString()
}
const HOSPITAL = 'hosp-qa-0001'
const uid = (() => { let n = 0; return (p) => `${p}-${String(++n).padStart(4, '0')}` })()

const FIRST = ['Goodnews', 'Chidera', 'Amina', 'Tunde', 'Fatima', 'Emeka', 'Zainab', 'Ibrahim', 'Ngozi', 'Segun', 'Halima', 'Kelechi']
const SUR = ['Adeyemi', 'Balogun', 'Okafor', 'Mohammed', 'Eze', 'Abubakar', 'Ogunleye', 'Danjuma', 'Chukwu', 'Afolabi']

function buildFixtures() {
  const f = {
    profiles: [], patients: [], patient_vitals: [], beds: [], admissions: [],
    admission_requests: [], lab_tests: [], lab_orders: [], inventory_items: [],
    invoices: [], audit_events: [], patient_vitals_alerts: [], medication_administrations: [],
    facilities: [], appointments: [],
  }

  // staff (audit actors) — 6 roles
  const staff = ['admin', 'doctor', 'nurse', 'front_desk', 'pharmacist', 'billing'].map((role, i) => ({
    id: uid('stf'), hospital_id: HOSPITAL, full_name: ['Mrs. Efe Okoro', 'Dr. Bala Danjuma', 'Nurse Goodnews Ekanem', 'Miss Ada Nwosu', 'Pharm. Sule Musa', 'Mr. Chuks Anayo'][i],
    role, created_at: iso(120),
  }))
  f.profiles = staff

  // patients — 84 total across 90 days; queue states for today
  for (let i = 0; i < 84; i++) {
    const daysAgo = Math.floor((i / 84) * 88) + (i % 3)
    const name = `${SUR[i % SUR.length]} ${FIRST[(i * 3) % FIRST.length]}`
    let queue_status = 'discharged'
    let queue_updated_at = iso(daysAgo, 10)
    if (i >= 78) { // today's live queue
      const s = i % 5
      queue_status = s < 2 ? 'waiting' : s < 4 ? 'in_consultation' : 'discharged'
      queue_updated_at = iso(0, 8 + (i % 4), (i * 7) % 60)
    }
    f.patients.push({
      id: uid('pat'), hospital_id: HOSPITAL, full_name: name,
      surname: SUR[i % SUR.length], other_names: FIRST[(i * 3) % FIRST.length],
      hospital_number: `GMH-${1000 + i}`,
      category: i % 11 === 0 ? 'anc' : 'general',
      queue_status, queue_updated_at,
      created_at: iso(daysAgo, 8, (i * 13) % 60),
    })
  }

  // triage vitals — urgency feeds the waiting list; several today
  const todayPatients = f.patients.filter((p) => p.queue_status !== 'discharged')
  todayPatients.forEach((p, i) => {
    f.patient_vitals.push({
      id: uid('vit'), hospital_id: HOSPITAL, patient_id: p.id, patient_name: p.full_name,
      urgency: ['Routine', 'Urgent', 'Emergency'][i % 3],
      status: p.queue_status,
      temperature: String(36.4 + (i % 3) * 0.6), blood_pressure: `${112 + i % 12}/${74 + i % 8}`,
      pulse_rate: String(72 + i % 18), respiratory_rate: String(18 + i % 4), spo2: String(96 + (i % 3)),
      recorded_at: iso(0, 8 + (i % 5), (i * 9) % 60), created_at: iso(0, 8 + (i % 5), (i * 9) % 60),
    })
  })
  // historical vitals for the triage series
  for (let d = 1; d < 60; d++) {
    const n = 2 + ((d * 7) % 4)
    for (let k = 0; k < n; k++) {
      const p = f.patients[(d * 3 + k) % f.patients.length]
      f.patient_vitals.push({
        id: uid('vit'), hospital_id: HOSPITAL, patient_id: p.id, patient_name: p.full_name,
        urgency: 'Routine', status: 'discharged', temperature: '36.8', blood_pressure: '118/76',
        pulse_rate: '76', respiratory_rate: '18', spo2: '98',
        recorded_at: iso(d, 9 + k), created_at: iso(d, 9 + k),
      })
    }
  }

  // beds — 24 beds, 17 occupied (71%), 5 available, 1 cleaning, 1 reserved
  const bedStatus = ['occupied', 'occupied', 'available', 'occupied', 'occupied', 'cleaning', 'occupied', 'available', 'occupied', 'reserved', 'occupied', 'occupied', 'available', 'occupied', 'occupied', 'occupied', 'available', 'occupied', 'occupied', 'occupied', 'available', 'occupied', 'occupied', 'occupied']
  bedStatus.forEach((status, i) => {
    const inpatient = f.patients[(i * 5) % 40]
    f.beds.push({
      id: uid('bed'), hospital_id: HOSPITAL, name: `${i < 12 ? 'A' : 'B'}-${String(i % 12 + 1).padStart(2, '0')}`,
      section: i < 12 ? 'Male Ward' : 'Female Ward', status,
      patient_id: status === 'occupied' ? inpatient.id : null,
      patient_name: status === 'occupied' ? inpatient.full_name : null,
      created_at: iso(90),
    })
  })

  // admissions — 17 active matching occupied beds + history for census
  f.beds.filter((b) => b.status === 'occupied').forEach((b, i) => {
    f.admissions.push({
      id: uid('adm'), hospital_id: HOSPITAL, patient_id: b.patient_id, patient_name: b.patient_name,
      ward: b.section, bed_id: b.id, status: 'active',
      admitted_at: iso(2 + (i % 9), 11), discharge_date: null, created_at: iso(2 + (i % 9), 11),
    })
  })
  for (let d = 1; d < 40; d++) {
    if (d % 4 === 0) continue
    const p = f.patients[(d * 9) % f.patients.length]
    const stayDays = 1 + (d % 3)
    f.admissions.push({
      id: uid('adm'), hospital_id: HOSPITAL, patient_id: p.id, patient_name: p.full_name,
      ward: 'Male Ward', status: 'discharged',
      admitted_at: iso(d + stayDays, 10), discharge_date: iso(d, 14), created_at: iso(d + stayDays, 10),
    })
  }

  // appointments — today: 6 scheduled (3 upcoming), 4 completed, 1 cancelled;
  // plus a 60-day history for the series
  const todayBase = new Date(NOW); todayBase.setHours(0, 0, 0, 0)
  const todayTimes = [9.5, 10, 10.5, 11, 11.5, 13, 14, 15, 16, 17, 9.75, 12.25]
  const todayStatus = ['scheduled', 'scheduled', 'completed', 'scheduled', 'scheduled', 'completed', 'completed', 'scheduled', 'completed', 'cancelled', 'completed', 'scheduled']
  todayStatus.forEach((status, i) => {
    const p = f.patients[60 + (i * 2) % 24]
    const when = new Date(todayBase.getTime() + todayTimes[i] * 3600000)
    f.appointments.push({
      id: uid('apt'), hospital_id: HOSPITAL, patient_id: p.id, patient_name: p.full_name,
      doctor_name: i % 2 ? 'Dr. Bala Danjuma' : 'Dr. (Mrs.) K. Ade',
      status, appointment_time: when.toISOString(), created_at: iso(3),
    })
  })
  for (let d = 1; d < 60; d++) {
    const n = 2 + ((d * 3) % 4)
    for (let k = 0; k < n; k++) {
      const p = f.patients[(d * 5 + k * 3) % f.patients.length]
      const when = new Date(todayBase.getTime() - d * DAY + (9 + k) * 3600000)
      f.appointments.push({
        id: uid('apt'), hospital_id: HOSPITAL, patient_id: p.id, patient_name: p.full_name,
        doctor_name: k % 2 ? 'Dr. Bala Danjuma' : 'Dr. (Mrs.) K. Ade',
        status: (d + k) % 6 === 0 ? 'cancelled' : 'completed', appointment_time: when.toISOString(),
        created_at: iso(d + 2),
      })
    }
  }

  // admission requests — 5 pending (Emergency/Urgent/Normal) + resolved history
  const reqPrio = [['Emergency', 'Severe malaria with anaemia, needs immediate transfusion'], ['Urgent', 'Appendicitis suspected — surgical review'], ['Normal', 'Scheduled hernia repair post-op care'], ['Urgent', 'Uncontrolled diabetes, foot ulcer'], ['Normal', 'Observation after mild head trauma']]
  reqPrio.forEach(([priority, reason], i) => {
    const p = f.patients[60 + i * 4]
    f.admission_requests.push({
      id: uid('adr'), hospital_id: HOSPITAL, patient_id: p.id, patient_name: p.full_name,
      status: 'pending', priority, reason, requested_ward: i % 2 ? 'Female Ward' : 'Male Ward',
      requested_bed_type: i % 3 === 0 ? 'Private' : 'General', created_at: iso(0, 8 + i, 12),
    })
  })
  for (let d = 3; d < 30; d += 5) {
    const p = f.patients[(d * 7) % f.patients.length]
    f.admission_requests.push({
      id: uid('adr'), hospital_id: HOSPITAL, patient_id: p.id, patient_name: p.full_name,
      status: 'approved', priority: 'Normal', reason: 'Approved earlier', requested_ward: 'Male Ward',
      created_at: iso(d, 9),
    })
  }

  // lab tests — pipeline stages + 60-day series
  const stages = ['ordered', 'sample_collected', 'processing', 'completed', 'completed', 'completed', 'cancelled']
  for (let i = 0; i < 26; i++) {
    const status = stages[i % stages.length]
    f.lab_tests.push({
      id: uid('lab'), hospital_id: HOSPITAL, patient_id: f.patients[i].id, patient_name: f.patients[i].full_name,
      test_name: ['Malaria (BF/MP)', 'FBC', 'Urinalysis', 'Blood culture', 'LFT'][i % 5],
      status, requested_at: iso(i % 2 === 0 ? 0 : i % 6, 8 + (i % 8)), resulted_at: status === 'completed' ? iso(0, 12) : null,
      created_at: iso(i % 2 === 0 ? 0 : i % 6, 8 + (i % 8)),
    })
  }
  for (let d = 1; d < 55; d++) {
    const n = 2 + ((d * 5) % 5)
    for (let k = 0; k < n; k++) {
      f.lab_orders.push({
        id: uid('lbo'), hospital_id: HOSPITAL, patient_id: f.patients[(d * 5 + k) % f.patients.length].id,
        status: 'completed', requested_at: iso(d, 9 + k), created_at: iso(d, 9 + k), resulted_at: iso(d, 13 + k),
      })
    }
  }

  // inventory — out/low/expiring/expired mix
  const items = [
    ['Paracetamol 500mg tabs', 240, 50, '2028-06-30'], ['Amoxicillin 250mg caps', 8, 20, '2027-08-12'],
    ['Gloves (nitrile, M)', 0, 100, '2029-01-15'], ['Ibuprofen 400mg tabs', 34, 40, '2027-11-05'],
    ['Normal Saline 500ml', 96, 60, '2027-09-20'], ['Gauge bandage roll', 5, 30, '2028-03-01'],
    ['Insulin (soluble) 100iu/ml', 22, 10, '2027-01-25'], ['Malaria RDT kit', 140, 80, '2027-12-31'],
    ['Suture kit 3-0', 0, 15, '2029-05-20'], ['Lidocaine 2% vial', 44, 20, '2027-02-08'],
  ]
  items.forEach(([name, qty, reorder, expiry], i) => {
    f.inventory_items.push({
      id: uid('inv'), hospital_id: HOSPITAL, name, quantity: qty, reorder_level: reorder,
      unit: i % 2 === 0 ? 'packs' : 'boxes', expiry_date: expiry, created_at: iso(80),
    })
  })

  // invoices — revenue series (amount_paid on created invoices), outstanding
  for (let d = 0; d < 60; d++) {
    const n = 2 + ((d * 3) % 4)
    for (let k = 0; k < n; k++) {
      const paid = (d + k) % 5 !== 0
      const amount = 8500 + ((d * 137 + k * 613) % 42000)
      const balance = paid ? 0 : Math.round(amount * 0.6)
      f.invoices.push({
        id: uid('inv2'), hospital_id: HOSPITAL, patient_id: f.patients[(d * 3 + k) % f.patients.length].id,
        number: `INV-${2400 + d * 4 + k}`,
        amount: amount + balance, amount_paid: amount, balance,
        status: paid ? 'paid' : 'part_payment',
        created_at: iso(d, 10 + k), created_by: staff[(d + k) % 6].id,
      })
    }
  }

  // audit events — 7 days of activity across roles
  const actions = [['patient.created', 'Registered new patient'], ['invoice.paid', 'Recorded invoice payment'], ['vitals.saved', 'Saved triage vitals'], ['lab.result.completed', 'Published lab result'], ['prescription.dispensed', 'Dispensed prescription'], ['login', 'Signed in']]
  for (let d = 0; d < 7; d++) {
    const n = 6 + ((d * 3) % 5)
    for (let k = 0; k < n; k++) {
      const actor = staff[(d + k) % 6]
      const [action, summary] = actions[(d + k * 2) % actions.length]
      f.audit_events.push({
        id: uid('aud'), hospital_id: HOSPITAL, action, summary,
        actor_id: actor.id, actor_name: actor.full_name, actor_role: actor.role,
        created_at: iso(d, 8 + (k % 10), (k * 11) % 60),
      })
    }
  }

  // vitals alerts — 3 unresolved (2 cardio → thorax badge = 2, 1 systemic)
  f.patient_vitals_alerts = [
    {
      id: uid('alr'), hospital_id: HOSPITAL, patient_id: f.patients[78].id, patient_name: f.patients[78].full_name,
      severity: 'critical', vital_name: 'spo2', vital_value: '88', vital_unit: '%',
      limit_value: '92', limit_direction: 'low', status: 'active',
      reason: 'Oxygen 88% at 09:42, below limit 92%. Previous 94% at 06:10.',
      recorded_at: iso(0, 9, 42), created_at: iso(0, 9, 42), recorded_by_name: 'Nurse Goodnews Ekanem',
    },
    {
      id: uid('alr'), hospital_id: HOSPITAL, patient_id: f.patients[80].id, patient_name: f.patients[80].full_name,
      severity: 'warning', vital_name: 'pulse_rate', vital_value: '128', vital_unit: 'bpm',
      limit_value: '120', limit_direction: 'high', status: 'active',
      reason: 'Pulse 128bpm at 10:15, above limit 120bpm.',
      recorded_at: iso(0, 10, 15), created_at: iso(0, 10, 15), recorded_by_name: 'Nurse Goodnews Ekanem',
    },
    {
      id: uid('alr'), hospital_id: HOSPITAL, patient_id: f.patients[82].id, patient_name: f.patients[82].full_name,
      severity: 'critical', vital_name: 'temperature', vital_value: '39.6', vital_unit: '°C',
      limit_value: '39', limit_direction: 'high', status: 'active',
      reason: 'Temperature 39.6°C at 08:05, above limit 39°C.',
      recorded_at: iso(0, 8, 5), created_at: iso(0, 8, 5), recorded_by_name: 'Nurse Goodnews Ekanem',
    },
  ]

  // medication administrations — one overdue dose (next_dose in the past)
  const rx = f.patients[78]
  f.medication_administrations = [
    { id: uid('mar'), hospital_id: HOSPITAL, patient_id: rx.id, patient_name: rx.full_name, drug_name: 'Ceftriaxone 1g IV', entry_date: new Date(NOW - 10 * 3600000).toISOString().slice(0, 10), entry_time: '06:00', next_dose: '08:00', dose_given: '1g', created_at: iso(0, 6) },
    { id: uid('mar'), hospital_id: HOSPITAL, patient_id: rx.id, patient_name: rx.full_name, drug_name: 'Paracetamol 1g PO', entry_date: new Date(NOW - 8 * 3600000).toISOString().slice(0, 10), entry_time: '08:10', next_dose: '14:10', dose_given: '1g', created_at: iso(0, 8) },
    { id: uid('mar'), hospital_id: HOSPITAL, patient_id: f.patients[80].id, patient_name: f.patients[80].full_name, drug_name: 'Artemether/Lumefantrine', entry_date: new Date(NOW - 26 * 3600000).toISOString().slice(0, 10), entry_time: '12:00', next_dose: '20:00', dose_given: '4 tabs', created_at: iso(1, 12) },
  ]

  return f
}

const FIXTURES = EMPTY_MODE ? {} : buildFixtures()

// Harness consumers (qa/main.jsx) import this for bulk seeding.
export { FIXTURES }

// ---- chainable query mock ---------------------------------------------
function query(tableName) {
  const rows = SEED_MODE ? [] : (FIXTURES[tableName] || [])
  const state = { rows: [...rows] }
  const apply = () => Promise.resolve({ data: state.rows, error: null, count: state.rows.length })
  const chain = {
    select: () => chain,
    eq: (col, val) => { state.rows = state.rows.filter((r) => r[col] === val); return chain },
    order: () => chain,
    range: () => chain,
    limit: () => chain,
    maybeSingle: () => Promise.resolve({ data: state.rows[0] || null, error: null }),
    single: () => Promise.resolve({ data: state.rows[0] || null, error: null }),
    insert: (payload) => {
      const arr = Array.isArray(payload) ? payload : [payload]
      arr.forEach((row) => state.rows.push({ id: uid(tableName), created_at: new Date().toISOString(), ...row }))
      return Promise.resolve({ data: arr[0], error: null })
    },
    update: () => ({ eq: () => Promise.resolve({ data: null, error: null }) }),
    delete: () => ({ eq: () => Promise.resolve({ data: null, error: null }) }),
    upsert: () => Promise.resolve({ data: null, error: null }),
  }
  // await chain resolves like a supabase query builder. NOTE: `then`
  // must CALL the callbacks (a thenable), not return a promise —
  // returning one would leave `await chain` hanging forever.
  chain.then = (resolve, reject) => apply().then(resolve, reject)
  chain.catch = (rej) => apply().catch(rej)
  chain.finally = (fn) => apply().finally(fn)
  return chain
}

export const supabase = {
  from: (table) => query(table),
  channel: () => ({ on: function () { return this }, subscribe: function () { return this } }),
  removeChannel: () => {},
  auth: {
    getSession: () => Promise.resolve({ data: { session: null }, error: null }),
    onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
    signOut: () => Promise.resolve({ error: null }),
  },
  functions: { invoke: () => Promise.resolve({ data: null, error: null }) },
}

export default supabase
