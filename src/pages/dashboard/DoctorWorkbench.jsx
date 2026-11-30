import { useState, useMemo, useEffect } from 'react'
import { useAuth } from '../../context/AuthContext'
import { useOfflineTable } from '../../lib/useOfflineTable'
import { useLazyTable } from '../../lib/useLazyTable'
import { useRealtimeAlert } from '../../lib/useRealtimeAlert'
import TrashIcon from '../../components/icons/TrashIcon'
import AppIcon from '../../components/icons'
import { formatDate, formatDateTime, getTimezone, calculateAge } from '../../lib/datetime'
import { TagAutocomplete } from '../../components/ClinicalAutocomplete'
import Autocomplete from '../../components/common/Autocomplete'
import LabResultViewer from '../../components/LabResultViewer'
import { writeAudit } from '../../lib/audit'
// Drug Chart workflow integration — creates a linked
// patient_drug_charts entry the moment a prescription is saved,
// so the nurse sees the order on the chart immediately. Idempotent:
// retries / reconnects after an offline save do NOT create duplicates.
import { createDrugChartFromPrescription } from '../../lib/drugChartWorkflow'
// Explicit supabase import — needed by createDrugChartFromPrescription's
// idempotent server-side lookup, and also fixes a latent bug where
// `supabase` was referenced in handleMedicationOverride and the
// virtual-consultation handler without an explicit import.
import { supabase } from '../../lib/supabaseClient'
import { escapeHtml } from '../../lib/escapeHtml'
import { labStage, normalizeLabRow, LAB_STAGE_LABEL } from '../../lib/lab'
import { SYMPTOM_OPTIONS, DIAGNOSIS_OPTIONS, FREQUENCY_OPTIONS, ROUTE_OPTIONS, DEFAULT_TEMPLATES } from '../../lib/clinicalData'
import AdmissionRequestModal from '../../components/AdmissionRequestModal'
import LabTestPicker from '../../components/LabTestPicker'
import { useBillingCatalog, formatMoney } from '../../lib/billingService'
import AiDiagnostics from './AiDiagnostics'
import CodeSuggestionPanel from '../../components/ai/CodeSuggestionPanel'
import VirtualConsultation from '../../components/VirtualConsultation'
import MedicationSafetyAlert from '../../components/MedicationSafetyAlert'
import { checkMedicationSafety } from '../../lib/drugInteractionEngine'

// NEW: Global Medication Reference List (allows searching even if hospital has 0 stock)
const GLOBAL_MEDICATIONS = [
  { id: 'GMED-001', name: 'Ceftriaxone 1g Injection', generic: 'Ceftriaxone', strength: '1g', form: 'Injection', route: 'IV/IM' },
  { id: 'GMED-002', name: 'Ceftriaxone 500mg Injection', generic: 'Ceftriaxone', strength: '500mg', form: 'Injection', route: 'IV/IM' },
  { id: 'GMED-003', name: 'Amoxicillin 500mg Capsule', generic: 'Amoxicillin', strength: '500mg', form: 'Capsule', route: 'Oral' },
  { id: 'GMED-004', name: 'Paracetamol 500mg Tablet', generic: 'Paracetamol', strength: '500mg', form: 'Tablet', route: 'Oral' },
  { id: 'GMED-005', name: 'Artesunate 120mg Injection', generic: 'Artesunate', strength: '120mg', form: 'Injection', route: 'IV' },
  { id: 'GMED-006', name: 'Methyldopa 250mg Tablet', generic: 'Methyldopa', strength: '250mg', form: 'Tablet', route: 'Oral' },
  // Can be expanded or moved to a database table later
]

// Matches the hospital's printed Laboratory Test Request Form categories,
// so a doctor can select several tests at once instead of one at a time.
const LAB_TEST_CATEGORIES = [
  { category: 'Haematology', tests: ['Full Blood Count (FBC)', 'ESR', 'Peripheral Smear', 'Bleeding Time', 'Clotting Time', 'PCV/Haematocrit', 'Blood Group & Rh'] },
  { category: 'Chemistry', tests: ['Fasting Blood Sugar', 'Random Blood Sugar', 'HbA1c', 'Urea', 'Creatinine', 'Uric Acid', 'Lipid Profile', 'Liver Function Test', 'Electrolytes (Na, K, Cl, HCO3)', 'Calcium', 'Phosphorus'] },
  { category: 'Serology / Immunology', tests: ['HIV 1 & 2', 'Hepatitis B (HBsAg)', 'Hepatitis C (HCV)', 'VDRL', 'Widal Test', 'ASO Titre', 'CRP', 'RF Factor', 'Malaria Parasite', 'Typhoid IgM / IgG', 'Dengue NS1 / IgM / IgG'] },
  { category: 'Microbiology', tests: ['Urine MCS', 'Stool MCS', 'Sputum MCS', 'Wound Swab MCS', 'Blood Culture', 'High Vaginal Swab', 'GeneXpert (TB)'] },
  { category: 'Urinalysis', tests: ['Urinalysis (Routine)', 'Pregnancy Test (Urine)', 'Microalbumin'] },
  { category: 'Parasitology', tests: ['Stool Ova & Parasite', 'Malaria Parasite (Stool/Blood)'] },
]

const EMPTY_MED = { 
  inventory_item_id: null, global_med_id: null, drugName: '', dose: '', route: '', frequency: '', frequencyCustom: '', 
  duration: '', quantity: '', instructions: '', stock_at_prescription: 0, 
  availability_status: null, accepted_unavailable: false 
}

export default function DoctorWorkbench() {
  const { profile, hospital } = useAuth()
  const timezone = getTimezone(hospital)
  // PERFORMANCE: patients + vitals stay eager — needed for the queue
  // list that the doctor sees immediately on opening Workbench.
  const { records: patients, loading: loadingPatients, updateRecord: updatePatient, syncFromServer: syncPatients } = useOfflineTable('patients', hospital?.id)
  const { records: vitals, loading: loadingVitals, updateRecord: updateVitals, syncFromServer: syncVitals } = useOfflineTable('patient_vitals', hospital?.id)

  // PERFORMANCE: The following tables are LAZY-LOADED — they only fetch
  // data when the doctor opens a consultation (activeVitalsId is set).
  // Before this change, all 6 tables loaded on every Workbench mount,
  // pulling thousands of rows even if the doctor just wanted to see
  // the queue. Now they load only when needed.
  //
  // The addRecord/updateRecord/deleteRecord functions still work even
  // when disabled (they write to IndexedDB regardless) — only the
  // read side (records array) is gated.
  const [activeVitalsId, setActiveVitalsId] = useState(null)
  const hasActiveConsult = !!activeVitalsId

  const { records: labOrders, loading: loadingLabOrders, addRecord: addLabOrder, syncFromServer: syncLabOrders } = useLazyTable('lab_orders', hospital?.id, { enabled: hasActiveConsult })
  const { records: labTests, syncFromServer: syncLabTests } = useLazyTable('lab_tests', hospital?.id, { enabled: hasActiveConsult })
  const { records: prescriptions, loading: loadingPrescriptions, addRecord: addPrescription, updateRecord: updatePrescription, deleteRecord: deletePrescription, syncFromServer: syncPrescriptions } = useLazyTable('prescriptions', hospital?.id, { enabled: hasActiveConsult })

  // ---- Drug Chart hook ------------------------------------------------
  // We need addRecord + records here so createDrugChartFromPrescription
  // can (a) idempotently look up an existing chart entry in the local
  // cache, and (b) insert a new one if none exists. The hook is always
  // enabled (not gated by hasActiveConsult) because a doctor may save
  // a prescription at any time during the consult.
  const {
    records: drugChartEntries,
    addRecord: addDrugChartEntry,
  } = useOfflineTable('patient_drug_charts', hospital?.id)
  const { records: inventoryItems } = useLazyTable('inventory_items', hospital?.id, { enabled: hasActiveConsult })
  const { records: hospitalTemplates, addRecord: addTemplate } = useLazyTable('prescription_templates', hospital?.id, { enabled: hasActiveConsult })
  const { records: admissionRequests, addRecord: addAdmissionRequest } = useLazyTable('admission_requests', hospital?.id, { enabled: hasActiveConsult })

  // Write-only tables — these don't need to load records, they just
  // need the addRecord function. Keep them as useOfflineTable (not
  // lazy) because the write path doesn't depend on `enabled`.
  const { addRecord: addTimelineEvent } = useOfflineTable('admission_timeline_events', hospital?.id)
  const { addRecord: addPharmacyOrder } = useOfflineTable('pharmacy_orders', hospital?.id)
  
  const [showAdmissionModal, setShowAdmissionModal] = useState(false)
  const [showAiDiagnostics, setShowAiDiagnostics] = useState(false)
  const [showCodePanel, setShowCodePanel] = useState(false)
  const [showVirtualConsult, setShowVirtualConsult] = useState(false)
  const [virtualConsultData, setVirtualConsultData] = useState(null)
  const [showPatientHistory, setShowPatientHistory] = useState(false)
  const [medicationAlerts, setMedicationAlerts] = useState(null)
  const loading = loadingPatients || loadingVitals || loadingLabOrders || loadingPrescriptions
  // activeVitalsId was moved up to line 70 (needed for lazy-table gating)
  const [toast, setToast] = useState(null)
  const [completing, setCompleting] = useState(false)

  const [chiefComplaints, setChiefComplaints] = useState(() => {
    try { return sessionStorage.getItem('dw_chiefComplaints') || '' } catch { return '' }
  })
  const [historyPresenting, setHistoryPresenting] = useState(() => {
    try { return sessionStorage.getItem('dw_historyPresenting') || '' } catch { return '' }
  })
  const [pastMedicalHistory, setPastMedicalHistory] = useState(() => {
    try { return sessionStorage.getItem('dw_pastMedicalHistory') || '' } catch { return '' }
  })
  const [pastSurgicalHistory, setPastSurgicalHistory] = useState(() => {
    try { return sessionStorage.getItem('dw_pastSurgicalHistory') || '' } catch { return '' }
  })
  const [drugHistory, setDrugHistory] = useState(() => {
    try { return sessionStorage.getItem('dw_drugHistory') || '' } catch { return '' }
  })
  const [allergyHistory, setAllergyHistory] = useState(() => {
    try { return sessionStorage.getItem('dw_allergyHistory') || '' } catch { return '' }
  })
  const [familySocialHistory, setFamilySocialHistory] = useState(() => {
    try { return sessionStorage.getItem('dw_familySocialHistory') || '' } catch { return '' }
  })
  const [examinationFindings, setExaminationFindings] = useState(() => {
    try { return sessionStorage.getItem('dw_examinationFindings') || '' } catch { return '' }
  })
  const [clinicalNotes, setClinicalNotes] = useState(() => {
    try { return sessionStorage.getItem('dw_clinicalNotes') || '' } catch { return '' }
  })
  const [treatmentPlan, setTreatmentPlan] = useState(() => {
    try { return sessionStorage.getItem('dw_treatmentPlan') || '' } catch { return '' }
  })
  const [followUpNotes, setFollowUpNotes] = useState(() => {
    try { return sessionStorage.getItem('dw_followUpNotes') || '' } catch { return '' }
  })
  const [symptoms, setSymptoms] = useState(() => {
    try { return JSON.parse(sessionStorage.getItem('dw_symptoms') || '[]') } catch { return [] }
  })
  const [diagnoses, setDiagnoses] = useState(() => {
    try { return JSON.parse(sessionStorage.getItem('dw_diagnoses') || '[]') } catch { return [] }
  })

  const [selectedLabTests, setSelectedLabTests] = useState([])
  const [otherLabTests, setOtherLabTests] = useState('')
  const [labPriority, setLabPriority] = useState('routine')
  const [labNotes, setLabNotes] = useState('')
  const [savingLabOrder, setSavingLabOrder] = useState(false)
  // ---- LabTestPicker modal state (Section 2 upgrade) ----
  // Replaces the hardcoded LAB_TEST_CATEGORIES checkbox grid with a
  // catalog-driven multi-select modal. Resolves prices + HMO split per
  // test using the same useBillingCatalog hook as the cashier.
  const [showLabPicker, setShowLabPicker] = useState(false)
  const [pendingLabSelection, setPendingLabSelection] = useState([])
  const { catalog, priceLists, priceListItems, contracts } = useBillingCatalog()

  // ---- Expandable action workspaces (UI redesign) ----
  // Lab Orders and Prescription forms used to be permanently rendered
  // and consumed a lot of vertical space. They are now collapsed into
  // two compact action tiles (Row 6) that expand an inline workspace
  // below the tiles when clicked.
  //
  // IMPORTANT state rules:
  //   • The two toggles are INDEPENDENT — opening Lab does not close
  //     Prescription and vice versa. A doctor can keep both open.
  //   • Closing a workspace only hides its JSX; it NEVER clears the
  //     underlying form state (selectedLabTests, pendingLabSelection,
  //     otherLabTests, labPriority, labNotes, medications, medBuilder,
  //     …). All of those live in component state / sessionStorage, so
  //     re-opening the workspace restores exactly what was entered.
  //   • handleConfirmLabTests auto-opens the Lab workspace so the
  //     doctor lands right on the "Send Lab Order" button.
  const [showLabWorkspace, setShowLabWorkspace] = useState(false)
  const [showPrescriptionWorkspace, setShowPrescriptionWorkspace] = useState(false)

  const [medications, setMedications] = useState([])
  const [medBuilder, setMedBuilder] = useState(EMPTY_MED)
  const [editingMedLocalId, setEditingMedLocalId] = useState(null)
  const [selectedTemplateId, setSelectedTemplateId] = useState('')
  const [showPreview, setShowPreview] = useState(false)
  const [savingPrescriptions, setSavingPrescriptions] = useState(false)

  // ---- Drug Interaction Engine reference data ----
  // These are shared reference tables (not hospital-scoped) — loaded
  // once per session and cached in IndexedDB via useOfflineTable.
  // Pass null as hospitalId since they're reference data.
  const { records: drugInteractionData } = useOfflineTable('drug_interactions', null)
  const { records: allergyClassData } = useOfflineTable('drug_allergy_classes', null)

  // Lab Result Viewer (shared with the Laboratory module)
  const [viewRow, setViewRow] = useState(null)
  const [viewHistory, setViewHistory] = useState([])

  const showToast = (msg) => { setToast(msg); setTimeout(() => setToast(null), 3600) }

  // Realtime: the instant the laboratory completes a result for THIS
  // hospital, re-sync and — if it belongs to the selected patient —
  // announce it. UPDATE events need migration 008 (replica identity
  // full + publication); without it the 30s poll below still delivers.
  useRealtimeAlert('lab_orders', hospital?.id, (row) => {
    syncLabOrders()
    if (labStage(row.status) === 'completed' && row.patient_id === activePatient?.id) {
      showToast(`Lab result ready: ${row.test_name} — ${row.patient_name}`)
    }
  }, { event: 'UPDATE' })
  useRealtimeAlert('lab_tests', hospital?.id, (row) => {
    syncLabTests()
    if (labStage(row.status) === 'completed' && row.patient_id === activePatient?.id) {
      showToast(`Lab result ready: ${row.test_name} — ${row.patient_name}`)
    }
  }, { event: 'UPDATE' })

  // ---- Realtime: nurse just recorded vitals OR sent patient to doctor ----
  // INSERT fires when nurse saves a new vitals record (new encounter).
  // UPDATE fires when nurse updates the vitals record (e.g. marks it
  // "sent to doctor" / changes queue_status). Either way the doctor's
  // patient list must refresh — previously they had to F5.
  useRealtimeAlert('patient_vitals', hospital?.id, (row) => {
    syncVitals()
    syncPatients()  // queue_status may have changed on the patient row too
    // Only toast if this is an actual queue entry — NOT a "recorded"
    // vitals entry from the Patient Profile (which has status='recorded').
    // PatientProfile.jsx's handleSaveVitals uses status='recorded' to
    // avoid auto-queueing; only Nursing triage + the explicit "Send to
    // Doctor" button use status='waiting'.
    if (row.status === 'waiting' && row.patient_name) {
      showToast(`New vitals ready: ${row.patient_name}`)
    }
  }, { event: 'INSERT' })
  useRealtimeAlert('patient_vitals', hospital?.id, (row) => {
    syncVitals()
    syncPatients()
    // Only toast if the patient was just sent to the doctor queue
    // (status changed to "waiting" via the "Send to Doctor" button,
    // OR queue_status === "with_doctor")
    if (row.queue_status === 'with_doctor' || row.status === 'sent_to_doctor' || row.status === 'waiting') {
      showToast(`Patient sent to your queue: ${row.patient_name || 'a patient'}`)
    }
  }, { event: 'UPDATE' })

  // ---- Realtime: prescription changes (nurse cancelled/added) -----------
  useRealtimeAlert('prescriptions', hospital?.id, (row) => {
    syncPrescriptions()
  }, { event: 'INSERT' })
  useRealtimeAlert('prescriptions', hospital?.id, (row) => {
    syncPrescriptions()
  }, { event: 'UPDATE' })

  // ---- Realtime: patient queue status changes ---------------------------
  // When nurse moves a patient through the queue (waiting → triaged →
  // with_doctor), this refreshes the doctor's patient list instantly.
  useRealtimeAlert('patients', hospital?.id, (row) => {
    syncPatients()
  }, { event: 'UPDATE' })

  // ---- Auto-save consultation draft to sessionStorage ----
  // This prevents data loss when the doctor accidentally clicks away,
  // the system goes to sleep, or the browser tab is refreshed.
  // The draft is cleared when the consultation is completed (in handleCompleteConsultation)
  // or when the doctor opens a new patient (in openConsultation).
  useEffect(() => {
    const fields = {
      dw_chiefComplaints: chiefComplaints,
      dw_historyPresenting: historyPresenting,
      dw_pastMedicalHistory: pastMedicalHistory,
      dw_pastSurgicalHistory: pastSurgicalHistory,
      dw_drugHistory: drugHistory,
      dw_allergyHistory: allergyHistory,
      dw_familySocialHistory: familySocialHistory,
      dw_examinationFindings: examinationFindings,
      dw_clinicalNotes: clinicalNotes,
      dw_treatmentPlan: treatmentPlan,
      dw_followUpNotes: followUpNotes,
    }
    try {
      Object.entries(fields).forEach(([k, v]) => sessionStorage.setItem(k, v || ''))
      sessionStorage.setItem('dw_symptoms', JSON.stringify(symptoms || []))
      sessionStorage.setItem('dw_diagnoses', JSON.stringify(diagnoses || []))
    } catch {}
  }, [chiefComplaints, historyPresenting, pastMedicalHistory, pastSurgicalHistory, drugHistory, allergyHistory, familySocialHistory, examinationFindings, clinicalNotes, treatmentPlan, followUpNotes, symptoms, diagnoses])

  // ---- Safety net when realtime is unavailable ----
  // flaky connection): poll quietly while a consultation is open.
  // Also polls vitals + prescriptions so the doctor's queue refreshes
  // even if the realtime subscription fails.
  useEffect(() => {
    if (!hospital?.id) return
    // Always poll the patient + vitals lists while DoctorWorkbench is open
    const id = setInterval(() => {
      syncPatients()
      syncVitals()
      syncPrescriptions()
      // Only sync labs while a consultation is active (heavier query)
      if (activeVitalsId) {
        syncLabOrders()
        syncLabTests()
      }
    }, 30000)  // 30s — same cadence as before, just expanded scope
    return () => clearInterval(id)
  }, [activeVitalsId, hospital?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  // NEW: Drug options = Hospital Inventory first, then the global
  // reference list (so doctors can prescribe even with 0 stock).
  // Filtering happens inside the shared Autocomplete; the option's right
  // slot carries live stock so similar names stay distinguishable.
  const drugOptions = useMemo(() => {
    const map = new Map()
    const push = (key, opt) => { if (!map.has(key)) map.set(key, opt) }

    inventoryItems.forEach(it => {
      if (String(it.category).toLowerCase() !== 'drug') return
      push(String(it.name).toLowerCase(), {
        id: `inv-${it.id}`, inventoryId: it.id, globalMedId: null,
        label: it.name, generic: it.generic_name || 'Generic',
        strength: it.strength || '', form: it.dosage_form || '', route: it.route || '',
        stock: Number(it.quantity || 0),
      })
    })

    GLOBAL_MEDICATIONS.forEach(gm => {
      const hospMatch = inventoryItems.find(it =>
        String(it.name).toLowerCase() === gm.name.toLowerCase() && String(it.category).toLowerCase() === 'drug')
      push(gm.name.toLowerCase(), {
        id: `gmed-${gm.id}`, inventoryId: hospMatch?.id || null, globalMedId: gm.id,
        label: gm.name, generic: gm.generic, strength: gm.strength, form: gm.form, route: gm.route,
        stock: hospMatch ? Number(hospMatch.quantity || 0) : 0,
      })
    })

    return [...map.values()].map(o => ({
      ...o,
      sublabel: [o.generic, o.form, o.strength].filter(Boolean).join(' · '),
      right: o.stock > 0 ? `In stock: ${o.stock}` : 'Out of stock',
      rightTone: o.stock > 0 ? 'good' : 'bad',
    }))
  }, [inventoryItems])

  function selectDrug(item) {
    setMedBuilder(b => ({
      ...b,
      inventory_item_id: item.inventoryId ?? null,
      global_med_id: item.globalMedId ?? null,
      drugName: item.label,
      dose: item.strength || b.dose,
      route: item.route || item.form || b.route,
      stock_at_prescription: item.stock || 0,
      availability_status: (item.stock || 0) > 0 ? 'AVAILABLE' : 'UNAVAILABLE',
      accepted_unavailable: false
    }))
  }

  const queue = vitals.filter(v => v.status === 'waiting').sort((a, b) => {
    const order = { Emergency: 0, Urgent: 1, Routine: 2 }
    const urgencyDiff = (order[a.urgency] ?? 3) - (order[b.urgency] ?? 3)
    if (urgencyDiff !== 0) return urgencyDiff
    return new Date(a.recorded_at || a.created_at) - new Date(b.recorded_at || b.created_at)
  })

  const activeVitals = vitals.find(v => v.id === activeVitalsId) || null
  const activePatient = activeVitals ? patients.find(p => p.id === activeVitals.patient_id) || null : null
  const activePatientLabOrders = activeVitals ? labOrders.filter(o => o.patient_vitals_id === activeVitals.id) : []

  // NEW: Patient age, shown to the doctor throughout the consultation.
  // `age` is stored directly on the patient record at registration, but
  // some older/imported records may only have `date_of_birth` — so we
  // fall back to calculating it from that when `age` itself is empty.
  // Returns something like "34y · Male", or '' when nothing is known.
  function patientMeta(p) {
    if (!p) return ''
    const age = p.age ?? (p.date_of_birth ? calculateAge(p.date_of_birth) : null)
    const parts = []
    if (age !== null && age !== undefined && age !== '') parts.push(`${age}y`)
    if (p.gender) parts.push(p.gender)
    return parts.join(' · ')
  }

  // ---- ANC info for the active patient (Section 4 enhancement) ----
  // If the patient is an ANC registrant, compute gestational age +
  // trimester + days-to-EDD from their stored anc_lmp / anc_edd so the
  // doctor sees the obstetric context at the top of the workbench.
  // Returns null for non-ANC patients.
  function ancInfo(p) {
    if (!p || p.category !== 'anc' || !p.anc_lmp) return null
    const lmp = new Date(p.anc_lmp + 'T12:00:00')
    if (isNaN(lmp.getTime())) return null
    const now = new Date()
    const daysPregnant = Math.floor((now - lmp) / (24 * 60 * 60 * 1000))
    const weeksPregnant = Math.floor(daysPregnant / 7)
    const trimester = weeksPregnant < 13 ? 1 : weeksPregnant < 28 ? 2 : 3
    const edd = p.anc_edd ? new Date(p.anc_edd + 'T12:00:00') : null
    const daysToEdd = edd ? Math.floor((edd - now) / (24 * 60 * 60 * 1000)) : null
    return {
      lmp: p.anc_lmp,
      edd: p.anc_edd,
      weeksPregnant,
      trimester,
      daysToEdd,
      isOverdue: daysToEdd !== null && daysToEdd < 0,
    }
  }

  // Laboratory results for the selected patient — across ALL encounters,
  // from both doctor orders (lab_orders) and lab-raised requests
  // (lab_tests). Completed results surface on top; in-progress orders
  // show the pipeline stage so the doctor knows what is pending.
  const patientLabRows = useMemo(() => {
    if (!activePatient) return { completed: [], active: [] }
    const rows = [
      ...labOrders.filter(r => r.patient_id === activePatient.id).map(r => normalizeLabRow(r, 'doctor')),
      ...labTests.filter(r => r.patient_id === activePatient.id).map(r => normalizeLabRow(r, 'lab')),
    ].filter(Boolean)
    const completed = rows.filter(r => r.stage === 'completed')
      .sort((a, b) => new Date(b.resultedAt || 0) - new Date(a.resultedAt || 0))
    const active = rows.filter(r => r.stage !== 'completed' && r.stage !== 'cancelled')
      .sort((a, b) => new Date(b.requestedAt || 0) - new Date(a.requestedAt || 0))
    return { completed, active }
  }, [activePatient, labOrders, labTests])

  // Abnormal results lead the list — the doctor sees the red flags first.
  const sortedCompletedResults = useMemo(
    () => [...patientLabRows.completed].sort((a, b) => {
      const rank = f => (f === 'critical' ? 0 : f === 'high' || f === 'low' ? 1 : 2)
      const abn = rank(a.abnormalFlag) - rank(b.abnormalFlag)
      if (abn !== 0) return abn
      return new Date(b.resultedAt || 0) - new Date(a.resultedAt || 0)
    }),
    [patientLabRows.completed]
  )

  function openLabViewer(row){
    const patient = patients.find(p => p.id === row.patientId) || null
    const history = patientLabRows.completed.filter(r => r.id !== row.id && r.testName === row.testName)
    setViewHistory(history)
    setViewRow({ ...row, patient })
  }

  const allTemplates = [...DEFAULT_TEMPLATES, ...hospitalTemplates.map(t => ({ ...t, builtin: false }))]

  function openConsultation(v) {
    setActiveVitalsId(v.id)
    setChiefComplaints(v.chief_complaints || ''); setHistoryPresenting(v.history_presenting_complaint || '')
    setPastMedicalHistory(v.past_medical_history || ''); setPastSurgicalHistory(v.past_surgical_history || '')
    setDrugHistory(v.drug_history || ''); setAllergyHistory(v.allergy_history || '')
    setFamilySocialHistory(v.family_social_history || ''); setExaminationFindings(v.examination_findings || v.observations || '')
    setClinicalNotes(v.clinical_notes || ''); setTreatmentPlan(v.treatment_plan || ''); setFollowUpNotes(v.follow_up_notes || '')
    setSymptoms(Array.isArray(v.symptoms) ? v.symptoms : []); setDiagnoses(Array.isArray(v.diagnoses) ? v.diagnoses : [])
    
    const existing = prescriptions.filter(p => p.patient_vitals_id === v.id && p.status !== 'cancelled').map(p => ({
      localId: p.id, dbId: p.id, inventory_item_id: p.inventory_item_id, drugName: p.drug_name, dose: p.dosage, 
      route: p.route || '', frequency: p.frequency || '', frequencyCustom: '', duration: p.duration || '', 
      quantity: p.quantity || '', instructions: p.instructions || '', stock_at_prescription: p.stock_at_prescription || 0,
      availability_status: p.availability_status || 'AVAILABLE', accepted_unavailable: p.availability_status === 'UNAVAILABLE'
    }))
    setMedications(existing); resetMedBuilder(); setShowPreview(false); setSelectedTemplateId('')
  }

  function clearWorkbench() {
    setActiveVitalsId(null); setChiefComplaints(''); setHistoryPresenting(''); setPastMedicalHistory(''); setPastSurgicalHistory('')
    setDrugHistory(''); setAllergyHistory(''); setFamilySocialHistory(''); setExaminationFindings(''); setClinicalNotes('')
    setTreatmentPlan(''); setFollowUpNotes(''); setSymptoms([]); setDiagnoses([]); setSelectedLabTests([]); setOtherLabTests(''); setLabPriority('routine'); setLabNotes('')
    setMedications([]); resetMedBuilder(); setSelectedTemplateId(''); setShowPreview(false)
    // Clear the auto-saved draft from sessionStorage so the next consultation starts fresh
    try {
      ['dw_chiefComplaints','dw_historyPresenting','dw_pastMedicalHistory','dw_pastSurgicalHistory','dw_drugHistory','dw_allergyHistory','dw_familySocialHistory','dw_examinationFindings','dw_clinicalNotes','dw_treatmentPlan','dw_followUpNotes','dw_symptoms','dw_diagnoses'].forEach(k => sessionStorage.removeItem(k))
    } catch {}
  }

  function resetMedBuilder() { setMedBuilder(EMPTY_MED); setEditingMedLocalId(null) }

  function toggleLabTest(name) {
    setSelectedLabTests(prev => prev.includes(name) ? prev.filter(t => t !== name) : [...prev, name])
  }

  async function handleSendLabOrders(e) {
    e.preventDefault()
    // ---- Build the test list from either source ----
    // 1. pendingLabSelection: rich test objects from the new LabTestPicker
    //    modal (each has { id, name, code, price, patientAmount, hmoAmount,
    //    sample_type, requires_pre_auth, contractId, ... })
    // 2. selectedLabTests: legacy bare test-name strings (kept for
    //    backward compat — the old checkbox grid is gone but the state
    //    is still wired in case any external code sets it)
    // 3. otherLabTests: comma-separated free-text extras
    const extras = otherLabTests.split(',').map(s => s.trim()).filter(Boolean)
    const catalogTests = pendingLabSelection.map(t => t.name)
    const allTests = [...catalogTests, ...extras]
    if (!activeVitals || allTests.length === 0) return
    if (!hospital || !profile) return showToast('Still loading your account...')
    setSavingLabOrder(true)
    try {
      // Every test in this submission shares one request_group id, so
      // Laboratory can treat them as a single request even though each
      // test is still its own row (needed for individual result entry).
      const requestGroup = crypto.randomUUID()

      // Insert each lab order row. Catalog-picked tests carry the
      // resolved price + HMO split + sample type + pre-auth requirement
      // so the lab and cashier can see the expected cost without
      // re-resolving. Free-text extras (otherLabTests) only carry the
      // test name — the lab can price them at result-entry time.
      for (let i = 0; i < catalogTests.length; i++) {
        const testName = catalogTests[i]
        const t = pendingLabSelection[i]
        await addLabOrder({
          patient_vitals_id: activeVitals.id,
          patient_id: activePatient?.id || activeVitals.patient_id,
          patient_name: activePatient?.full_name || 'Unknown',
          test_name: testName,
          test_code: t?.code || null,
          sample_type: t?.sample_type || null,
          notes: labNotes || null,
          priority: labPriority,
          request_group: requestGroup,
          status: 'requested',
          requested_at: new Date().toISOString(),
          created_by: profile.id,
          // NEW: capture the resolved price + HMO split so the lab and
          // cashier can see the expected cost without re-resolving.
          estimated_price: t?.price || null,
          hmo_amount: t?.hmoAmount || 0,
          patient_amount: t?.patientAmount || t?.price || 0,
          hmo_contract_id: t?.contractId || null,
          requires_pre_auth: t?.requiresPreAuth || false,
        })
      }
      // Free-text extras — no catalog entry, no price resolution
      for (const testName of extras) {
        await addLabOrder({
          patient_vitals_id: activeVitals.id,
          patient_id: activePatient?.id || activeVitals.patient_id,
          patient_name: activePatient?.full_name || 'Unknown',
          test_name: testName,
          notes: labNotes || null,
          priority: labPriority,
          request_group: requestGroup,
          status: 'requested',
          requested_at: new Date().toISOString(),
          created_by: profile.id,
        })
      }
      writeAudit({
        hospitalId: hospital.id, actor: profile, action: 'lab_order.sent',
        entityType: 'lab_order', entityId: requestGroup, patientId: activePatient?.id || activeVitals.patient_id,
        summary: `${allTests.length} lab test(s) ordered for ${activePatient?.full_name || 'patient'} (${labPriority})`,
        metadata: { tests: allTests, priority: labPriority, request_group: requestGroup },
      })
      // Clear state — picker selection + free-text extras + notes
      setPendingLabSelection([])
      setSelectedLabTests([])
      setOtherLabTests('')
      setLabPriority('routine')
      setLabNotes('')
      setShowLabPicker(false)
      showToast(`${allTests.length} lab test${allTests.length === 1 ? '' : 's'} sent to laboratory`)
    } catch (err) { showToast(err.message) } finally { setSavingLabOrder(false) }
  }

  // Called by LabTestPicker when the doctor clicks "Confirm"
  function handleConfirmLabTests({ tests, priority, clinicalNotes }) {
    setPendingLabSelection(tests)
    setLabPriority(priority)
    setLabNotes(clinicalNotes)
    setShowLabPicker(false)
    // Auto-open the expandable Lab workspace so the doctor lands right
    // on the selection + "Send Lab Order" button. (The workspace JSX
    // carries data-lab-panel; the scroll below then brings it into view.)
    setShowLabWorkspace(true)
    // Auto-scroll the lab panel into view so the doctor sees the selection
    // and can click "Send Lab Order" to commit.
    setTimeout(() => {
      const labPanel = document.querySelector('[data-lab-panel]')
      if (labPanel) labPanel.scrollIntoView({ behavior: 'smooth', block: 'center' })
    }, 80)
  }

  function handleAddOrUpdateMedToDraft() {
    if (!medBuilder.drugName.trim() || !medBuilder.dose.trim()) return showToast('Drug name and dose are required')
    if (medBuilder.availability_status === 'UNAVAILABLE' && !medBuilder.accepted_unavailable) return showToast('Please choose whether to continue prescribing or remove the unavailable medication.')

    // ---- DRUG INTERACTION ENGINE ----
    // Run safety checks before adding the medication to the prescription.
    // If alerts are found, show them in the MedicationSafetyAlert component.
    // The doctor can override (with a reason for hard alerts) or cancel.
    if (activePatient && !medicationAlerts) {
      const patientCtx = {
        patient: activePatient,
        allergyHistory,
        pastMedicalHistory,
        familySocialHistory,
        drugHistory,
      }
      const alerts = checkMedicationSafety({
        drugName: medBuilder.drugName,
        patientCtx,
        activeMeds: medications,
        labOrders: activePatientLabOrders,
        drugInteractions: drugInteractionData || [],
        allergyClasses: allergyClassData || [],
      })
      if (alerts.length > 0) {
        setMedicationAlerts(alerts)
        return // Don't add the medication yet — wait for the doctor's decision
      }
    }

    // If we get here (no alerts or override was processed), add the medication
    if (editingMedLocalId) {
      setMedications(meds => meds.map(m => m.localId === editingMedLocalId ? { ...m, ...medBuilder, localId: m.localId, dbId: m.dbId } : m))
    } else {
      setMedications(meds => [...meds, { ...medBuilder, localId: crypto.randomUUID(), dbId: null }])
    }
    resetMedBuilder()
  }

  // Handle the doctor's override decision from MedicationSafetyAlert
  async function handleMedicationOverride(alerts, reason) {
    // Log all alerts to the medication_safety_alerts table
    for (const alert of alerts) {
      try {
        await supabase.from('medication_safety_alerts').insert({
          hospital_id: hospital.id,
          patient_id: activePatient.id,
          consultation_id: activeVitals?.id || null,
          alert_type: alert.type,
          severity: alert.severity,
          drug_name: alert.drugName,
          interacting_with: alert.interactingWith,
          mechanism: alert.mechanism,
          recommendation: alert.recommendation,
          was_overridden: true,
          override_reason: reason,
          overridden_by: profile.id,
          overridden_at: new Date().toISOString(),
        })
      } catch (e) {
        console.warn('Could not log medication safety alert:', e.message)
      }
    }

    writeAudit({
      hospitalId: hospital.id, actor: profile,
      action: 'medication.override',
      entityType: 'patient_vitals', entityId: activeVitals?.id || null,
      patientId: activePatient?.id,
      summary: `Overrode ${alerts.length} medication safety alert(s) for ${medBuilder.drugName}: ${reason}`,
      metadata: {
        drug_name: medBuilder.drugName,
        alert_count: alerts.length,
        alert_types: alerts.map(a => a.type),
        override_reason: reason,
      },
    })

    // Clear the alerts + add the medication
    setMedicationAlerts(null)
    if (editingMedLocalId) {
      setMedications(meds => meds.map(m => m.localId === editingMedLocalId ? { ...m, ...medBuilder, localId: m.localId, dbId: m.dbId } : m))
    } else {
      setMedications(meds => [...meds, { ...medBuilder, localId: crypto.randomUUID(), dbId: null }])
    }
    resetMedBuilder()
  }

  function handleMedicationAbort() {
    setMedicationAlerts(null)
    showToast('Medication not added — safety alert not overridden')
  }

  function getActiveAdmissionRequest(patientId) {
    if (!patientId) return null
    return admissionRequests.filter(r => r.patient_id === patientId && r.status !== 'cancelled' && r.status !== 'rejected').sort((a, b) => new Date(b.created_at) - new Date(a.created_at))[0] || null
  }

  async function handleSubmitAdmissionRequest(payload) {
    if (!activePatient || !hospital || !profile) return showToast('Still loading your account...')
    const request = await addAdmissionRequest({ patient_id: activePatient.id, doctor_id: profile.id, doctor_name: profile.full_name || null, status: 'pending', ...payload })
    try { await addTimelineEvent({ patient_id: activePatient.id, admission_request_id: request?.id || null, event_type: 'recommended', description: `Dr. ${profile.full_name || 'Unknown'} recommended admission${payload.diagnosis ? ` — ${payload.diagnosis}` : ''}.`, created_by: profile.id }) } catch {}
    setShowAdmissionModal(false); showToast('Admission recommendation submitted.')
  }

  function handleEditMed(m) {
    setMedBuilder({ ...m }); setEditingMedLocalId(m.localId)
  }

  async function handleRemoveMed(m) {
    if (m.dbId) { if (!confirm(`Remove ${m.drugName}?`)) return; await deletePrescription(m.dbId) }
    setMedications(meds => meds.filter(x => x.localId !== m.localId))
    if (editingMedLocalId === m.localId) resetMedBuilder()
  }

  function handleApplyTemplate() {
    const template = allTemplates.find(t => t.id === selectedTemplateId)
    if (!template) return
    const loaded = template.medications.map(med => ({ localId: crypto.randomUUID(), dbId: null, inventory_item_id: null, drugName: med.drug_name, dose: med.dose, route: med.route || '', frequency: med.frequency || '', frequencyCustom: '', duration: med.duration || '', quantity: med.quantity || '', instructions: med.instructions || '', stock_at_prescription: 0, availability_status: 'AVAILABLE', accepted_unavailable: false }))
    setMedications(meds => [...meds, ...loaded]); setSelectedTemplateId(''); showToast(`Loaded "${template.name}"`)
  }

  async function handleSaveAsTemplate() {
    if (medications.length === 0) return
    const name = prompt('Template name:')
    if (!name) return
    const category = prompt('Category (optional):') || null
    try {
      await addTemplate({ name, category, medications: medications.map(m => ({ drug_name: m.drugName, dose: m.dose, route: m.route, frequency: m.frequency === 'Custom' ? m.frequencyCustom : m.frequency, duration: m.duration, quantity: m.quantity, instructions: m.instructions })), created_by: profile?.id })
      showToast('Template saved')
    } catch (err) { showToast(err.message) }
  }

  async function handleSavePrescriptions(status) {
    if (!activeVitals || medications.length === 0) return
    if (!hospital || !profile) return showToast('Still loading account...')
    
    const unaccepted = medications.find(m => m.availability_status === 'UNAVAILABLE' && !m.accepted_unavailable)
    if (unaccepted) return showToast('Some medications are unavailable. Please accept or remove them first.')

    setSavingPrescriptions(true)
    try {
      const updated = []
      for (const m of medications) {
        const payload = {
          patient_vitals_id: activeVitals.id, patient_id: activeVitals.patient_id, patient_name: activePatient?.full_name || 'Unknown',
          encounter_id: activeVitals.id, doctor_id: profile?.id, inventory_item_id: m.inventory_item_id, drug_name: m.drugName,
          dosage: m.dose, route: m.route || null, frequency: (m.frequency === 'Custom' ? m.frequencyCustom : m.frequency) || null,
          duration: m.duration || null, quantity: m.quantity || null, instructions: m.instructions || null,
          availability_status: m.availability_status || 'AVAILABLE', stock_at_prescription: m.stock_at_prescription || 0,
          status, prescribed_at: new Date().toISOString(), created_by: profile.id
        }
        if (m.dbId) { await updatePrescription(m.dbId, payload); updated.push(m) } 
        else {
          const saved = await addPrescription(payload)
          if (status === 'active' && saved?.id) {
            await addPharmacyOrder({ hospital_id: hospital.id, prescription_id: saved.id, patient_id: activeVitals.patient_id, patient_name: payload.patient_name, encounter_id: activeVitals.id, doctor_id: profile?.id, doctor_name: profile?.full_name, status: 'pending_pharmacy' })

            // ---- Drug Chart workflow integration ---------------------------
            // Persist the prescription FIRST, get the returned UUID, then
            // create exactly ONE linked patient_drug_charts entry using
            // that exact prescription_id. Idempotent: a retry / reconnect
            // after an offline save does NOT create a duplicate — the
            // helper looks up an existing chart entry by (prescription_id,
            // patient_id, hospital_id) before inserting.
            //
            // We only create the chart entry when the prescription is
            // 'active' (sent to pharmacy). Drafts do NOT generate chart
            // rows — the nurse should not see a draft on the chart.
            try {
              const chartResult = await createDrugChartFromPrescription({
                supabase,
                hospital,
                prescription: {
                  ...saved,
                  // Carry the original payload fields the helper needs
                  // for the field mapping (drug_name, dosage, route,
                  // frequency, duration) — `saved` may not always
                  // echo them back depending on the backend response.
                  drug_name: payload.drug_name,
                  dosage: payload.dosage,
                  route: payload.route,
                  frequency: payload.frequency,
                  duration: payload.duration,
                  patient_id: payload.patient_id,
                  hospital_id: hospital.id,
                  doctor_id: payload.doctor_id,
                  created_by: payload.created_by,
                  instructions: payload.instructions,
                },
                patientId: payload.patient_id,
                patientName: payload.patient_name,
                doctorInstructions: payload.instructions || null,
                addDrugChartEntry,
                existingChartEntries: drugChartEntries,
              })
              if (chartResult.error) {
                // Non-fatal — the prescription was saved; the chart
                // entry will be created on retry. Log for visibility.
                console.warn(
                  `[drug-chart] Could not create chart entry for prescription ${saved.id}:`,
                  chartResult.error
                )
              }
            } catch (chartErr) {
              // Same: never block the prescription save on the chart
              // creation. The user can retry via the Sync Queue panel.
              console.warn(
                `[drug-chart] Exception creating chart entry for prescription ${saved.id}:`,
                chartErr
              )
            }
          }
          updated.push({ ...m, dbId: saved?.id || null })
        }
      }
      setMedications(updated)
      if (status === 'active') {
        writeAudit({
          hospitalId: hospital.id, actor: profile, action: 'prescription.finalized',
          entityType: 'prescription', entityId: activeVitals.id, patientId: activeVitals.patient_id,
          summary: `Prescription finalized for ${activePatient?.full_name || 'Unknown'} (${medications.length} medication${medications.length === 1 ? '' : 's'})`,
          metadata: { drugs: medications.map(m => m.drugName) },
        })
      }
      showToast(status === 'draft' ? 'Draft saved' : 'Prescription finalized & sent to Pharmacy')
    } catch (err) { showToast(err.message) } finally { setSavingPrescriptions(false) }
  }

  function handlePrint() {
    if (medications.length === 0) return
    const patientName = activePatient?.full_name || 'Patient'
    const rows = medications.map((m, i) => `<li><strong>${i + 1}. ${escapeHtml(m.drugName)}</strong><br/>${escapeHtml(m.dose)} ${escapeHtml(m.route || '')} ${escapeHtml(m.frequency || '')}${m.duration ? ` for ${escapeHtml(m.duration)}` : ''}.${m.instructions ? `<br/><em>${escapeHtml(m.instructions)}</em>` : ''}</li>`).join('')
    const html = `<html><head><title>Prescription</title><style>body{font-family:sans-serif;padding:32px;color:#111}h1{font-size:18px}.meta{color:#555;font-size:13px;margin-bottom:20px}ol{padding-left:20px}li{margin-bottom:14px}</style></head><body><h1>${escapeHtml(hospital?.name || 'Prescription')}</h1><div class="meta">Patient: ${escapeHtml(patientName)} · Date: ${formatDate(new Date(), getTimezone(hospital))} · Dr: ${escapeHtml(profile?.full_name || '')}</div><ol>${rows}</ol></body></html>`
    const win = window.open('', '_blank'); if (!win) return; win.document.write(html); win.document.close(); win.focus(); win.print()
  }

  async function handleCompleteConsultation() {
    if (!activeVitals) return
    if (!confirm(`Complete consultation for ${activePatient?.full_name}?`)) return
    setCompleting(true)
    try {
      if (medications.length > 0) await handleSavePrescriptions('active')
      const diagnosisSummary = diagnoses.map(d => d.code ? `${d.label} — ${d.code}` : d.label).join('; ')
      await updateVitals(activeVitals.id, {
        status: 'completed', chief_complaints: chiefComplaints || null, history_presenting_complaint: historyPresenting || null,
        past_medical_history: pastMedicalHistory || null, past_surgical_history: pastSurgicalHistory || null, drug_history: drugHistory || null,
        allergy_history: allergyHistory || null, family_social_history: familySocialHistory || null, examination_findings: examinationFindings || null,
        observations: examinationFindings || null, clinical_notes: clinicalNotes || null, treatment_plan: treatmentPlan || null,
        follow_up_notes: followUpNotes || null, symptoms, diagnoses, diagnosis: diagnosisSummary || null,
        completed_at: new Date().toISOString(), completed_by: profile?.id || null,
        // completed_by_name — surfaced on the patient's History tab so the
        // attending doctor is visible without a separate profiles lookup.
        completed_by_name: profile?.full_name || null,
      })
      if (activePatient) {
        const hasLabOrders = activePatientLabOrders.length > 0
        const hasPrescriptions = medications.length > 0
        await updatePatient(activePatient.id, { queue_status: (hasLabOrders || hasPrescriptions) ? 'in_lab' : 'discharged', queue_updated_at: new Date().toISOString() })
      }
      // Audit trail — previously absent, so the consultation-complete action
      // was invisible in the audit log. Now logs every consultation with
      // the diagnosis summary + encounter ID so it can be traced.
      writeAudit({
        hospitalId: hospital?.id, actor: profile,
        action: 'consultation.completed',
        entityType: 'patient_vitals', entityId: activeVitals.id,
        patientId: activePatient?.id || null,
        summary: `Completed consultation for ${activePatient?.full_name || 'patient'}${diagnosisSummary ? ` — ${diagnosisSummary}` : ''}`,
        metadata: {
          patient_id: activePatient?.id,
          patient_vitals_id: activeVitals.id,
          chief_complaint: chiefComplaints || null,
          diagnosis: diagnosisSummary || null,
          has_prescriptions: medications.length > 0,
          has_lab_orders: activePatientLabOrders.length > 0,
          prescription_count: medications.length,
          lab_order_count: activePatientLabOrders.length,
        },
      })
      showToast('Consultation completed'); clearWorkbench()
    } catch (err) { showToast(err.message) } finally { setCompleting(false) }
  }

  function vitalRow(label, value, unit) {
    return <div><div style={{ fontSize: 11, color: 'var(--muted)', textTransform: 'uppercase', marginBottom: 4 }}>{label}</div><div style={{ fontSize: 14, fontWeight: 700 }}>{value ? `${value}${unit ? ' ' + unit : ''}` : '—'}</div></div>
  }
  function summaryRow(label, value) {
    return <div style={{ display: 'flex', gap: 12, paddingBottom: 10, borderBottom: '1px solid var(--line-soft)' }}><div style={{ width: 120, color: 'var(--muted)', fontSize: 11, textTransform: 'uppercase' }}>{label}</div><div style={{ flex: 1, fontSize: 13 }}>{value || <span style={{ color: 'var(--muted)' }}>—</span>}</div></div>
  }

  const historySummary = [chiefComplaints && `Chief complaint: ${chiefComplaints}`, historyPresenting && `HPC: ${historyPresenting}`, pastMedicalHistory && `PMH: ${pastMedicalHistory}`, pastSurgicalHistory && `PSH: ${pastSurgicalHistory}`, drugHistory && `Drug Hx: ${drugHistory}`, allergyHistory && `Allergies: ${allergyHistory}`, familySocialHistory && `Family/Social: ${familySocialHistory}`].filter(Boolean).join(' · ')
  // ---- Redesign layout helpers ---------------------------------------
  // A two-column responsive grid used for the "side-by-side" rows. We
  // build it with inline styles (not a new CSS class) so the change is
  // scoped to this page and cannot bleed into Nursing / Notifications /
  // other dashboards that reuse `.dash-row-2` (which has no CSS rule
  // of its own and therefore stacks vertically today).
  const twoCol = { display: 'grid', gridTemplateColumns: 'minmax(0, 1.4fr) minmax(0, 1fr)', gap: 16, marginTop: 16 }
  const twoColEven = { display: 'grid', gridTemplateColumns: 'minmax(0,1fr) minmax(0,1fr)', gap: 16, marginTop: 16 }
  const panelTight = { padding: 14, marginTop: 16 }
  const compactField = { marginBottom: 10 }
  // Wrap a textarea so it stays comfortable to type in (never below ~64px)
  // while taking less vertical room than the old rows={3} default.
  const noteArea = { minHeight: 56, resize: 'vertical' }

  return (
    <>
      {/* ===================== ROW 1 — compact KPI tiles =====================
          Same three statistics, same calculations — just shorter. The
          admission recommendation that used to live inside the Active
          Consultation stat card has moved to the Quick Actions toolbar
          (Row 5) per the redesign brief. */}
      <div className="dash-stats" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', marginBottom: 4, gap: 12 }}>
        <div className="dash-stat-card" style={{ padding: '12px 14px', minHeight: 'auto' }}>
          <div className="dash-stat-icon" style={{ width: 34, height: 34, background: 'rgba(139,124,246,0.14)', color: 'var(--violet)' }}><AppIcon name="users" size={16} /></div>
          <div><div className="dash-stat-label">Waiting for Doctor</div><div className="dash-stat-value">{queue.length}</div><div className="dash-stat-delta" style={{ color: 'var(--gold)' }}>triaged</div></div>
        </div>
        <div className="dash-stat-card" style={{ padding: '12px 14px', minHeight: 'auto' }}>
          <div className="dash-stat-icon" style={{ width: 34, height: 34, background: 'var(--teal-soft)', color: 'var(--teal)' }}><AppIcon name="check" size={16} /></div>
          <div><div className="dash-stat-label">Completed</div><div className="dash-stat-value">{vitals.filter(v => v.status === 'completed').length}</div><div className="dash-stat-delta">total</div></div>
        </div>
        <div className="dash-stat-card" style={{ padding: '12px 14px', minHeight: 'auto' }}>
          <div className="dash-stat-icon" style={{ width: 34, height: 34, background: 'rgba(201,169,97,0.14)', color: 'var(--gold)' }}><AppIcon name="clipboard" size={16} /></div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div className="dash-stat-label">Active Consultation</div>
            <div className="dash-stat-value" style={{ fontSize: 16, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{activePatient?.full_name || 'None'}</div>
            {activePatient && patientMeta(activePatient) && <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--muted)', marginTop: 1 }}>{patientMeta(activePatient)}</div>}
            <div className="dash-stat-delta">{activeVitals ? 'in progress' : 'select a patient'}</div>
          </div>
        </div>
      </div>

      {/* ===================== ROW 2 — Queue + Recorded Vitals ===================== */}
      <div className="dw-grid-2" style={twoCol}>
        <div className="dash-panel" style={{ padding: 14, marginTop: 16 }}>
          <div className="dash-panel-head" style={{ marginBottom: 10 }}><div><div className="dash-panel-title">Consultation Queue</div><div className="dash-panel-sub">Triaged patients</div></div></div>
          {loading ? <div style={{ textAlign: 'center', padding: 28, color: 'var(--muted)' }}>Loading…</div> : queue.length === 0 ? <div style={{ textAlign: 'center', padding: 28, color: 'var(--muted)' }}>No patients waiting.</div> : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {queue.map(v => {
                const p = patients.find(pt => pt.id === v.patient_id)
                const isActive = activeVitalsId === v.id
                return (
                  <div key={v.id} role="button" tabIndex={0} aria-label={`Open consultation for ${p?.full_name || v.patient_name}`} onClick={() => openConsultation(v)} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openConsultation(v) } }}
                    style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, cursor: 'pointer', padding: '8px 12px', borderRadius: 9, background: isActive ? 'var(--teal-soft)' : 'var(--bg-elevated)', border: isActive ? '1px solid var(--teal)' : '1px solid var(--line-soft)' }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: 13, color: isActive ? 'var(--teal)' : undefined, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p?.full_name || v.patient_name}{patientMeta(p) && <span style={{ marginLeft: 6, fontSize: 10.5, fontWeight: 600, color: 'var(--muted)' }}>({patientMeta(p)})</span>}</div>
                      <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>BP {v.blood_pressure || '—'} · Pulse {v.pulse_rate || '—'}</div>
                    </div>
                    <span style={{ fontSize: 10.5, fontWeight: 700, color: v.urgency === 'Emergency' ? 'var(--danger)' : 'var(--gold)', flexShrink: 0, padding: '3px 8px', borderRadius: 12, background: v.urgency === 'Emergency' ? 'var(--danger-soft)' : 'rgba(232,184,46,0.10)' }}>{v.urgency || 'Waiting'}</span>
                  </div>
                )
              })}
            </div>
          )}
        </div>
        <div className="dash-panel" style={{ padding: 14, marginTop: 16 }}>
          <div className="dash-panel-head" style={{ marginBottom: 10 }}><div><div className="dash-panel-title">Recorded Vitals</div><div className="dash-panel-sub">{activePatient ? `${activePatient.full_name}${patientMeta(activePatient) ? ' · ' + patientMeta(activePatient) : ''}` : 'No patient selected'}</div></div></div>
          {!activeVitals ? <div style={{ textAlign: 'center', padding: 28, color: 'var(--muted)' }}>Select a patient from the queue.</div> : (
            <>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 10 }}>
                {vitalRow('Blood Pressure', activeVitals.blood_pressure)}
                {vitalRow('Pulse', activeVitals.pulse_rate, 'bpm')}
                {vitalRow('Temperature', activeVitals.temperature, '°C')}
                {vitalRow('SpO2', activeVitals.spo2, '%')}
                {vitalRow('Resp Rate', activeVitals.respiratory_rate, 'bpm')}
                {vitalRow('Weight', activeVitals.weight, 'kg')}
                {vitalRow('Height', activeVitals.height, 'cm')}
                {vitalRow('Urgency', activeVitals.urgency)}
              </div>
              {activeVitals.nurse_notes && <div style={{ marginTop: 12, paddingTop: 10, borderTop: '1px solid var(--line-soft)', fontSize: 12, color: 'var(--muted)', fontStyle: 'italic' }}>Nurse note: “{activeVitals.nurse_notes}”</div>}
            </>
          )}
        </div>
      </div>

      {activeVitals && (
        <>
          {/* ===================== ROW 3 — Patient Overview + History =====================
              Patient Overview: demographics in a clean two-column grid
              (drawn from the already-loaded `activePatient` record — no
              new fetch). Patient History: a compact timeline of this
              patient's previously completed consultations, derived from
              the already-loaded `vitals` table (status='completed' for
              this patient, newest first). Both panels only render while
              a consultation is open. */}
          <div className="dw-grid-2" style={twoCol}>
            <div className="dash-panel" style={{ padding: 14, marginTop: 16 }}>
              <div className="dash-panel-head" style={{ marginBottom: 10 }}><div><div className="dash-panel-title">Patient Overview</div><div className="dash-panel-sub">{activePatient?.full_name || 'No patient selected'}</div></div></div>
              {activePatient ? (
                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px 16px' }}>
                  <div><div style={{ fontSize: 10, color: 'var(--muted)', textTransform: 'uppercase' }}>Full Name</div><div style={{ fontSize: 13, fontWeight: 600 }}>{activePatient.full_name || '—'}</div></div>
                  <div><div style={{ fontSize: 10, color: 'var(--muted)', textTransform: 'uppercase' }}>Age / Gender</div><div style={{ fontSize: 13, fontWeight: 600 }}>{patientMeta(activePatient) || '—'}</div></div>
                  <div><div style={{ fontSize: 10, color: 'var(--muted)', textTransform: 'uppercase' }}>Phone</div><div style={{ fontSize: 13 }}>{activePatient.phone || '—'}</div></div>
                  <div><div style={{ fontSize: 10, color: 'var(--muted)', textTransform: 'uppercase' }}>Category</div><div style={{ fontSize: 13 }}>{activePatient.category || 'general'}</div></div>
                  <div><div style={{ fontSize: 10, color: 'var(--muted)', textTransform: 'uppercase' }}>Folder</div><div style={{ fontSize: 13 }}>{activePatient.folder || 'personal'}</div></div>
                  {activePatient.hmo_provider && <div><div style={{ fontSize: 10, color: 'var(--muted)', textTransform: 'uppercase' }}>HMO</div><div style={{ fontSize: 13 }}>{activePatient.hmo_provider}</div></div>}
                  {activePatient.blood_group && <div><div style={{ fontSize: 10, color: 'var(--muted)', textTransform: 'uppercase' }}>Blood Group</div><div style={{ fontSize: 13 }}>{activePatient.blood_group}</div></div>}
                  <div><div style={{ fontSize: 10, color: 'var(--muted)', textTransform: 'uppercase' }}>Queue Status</div><div style={{ fontSize: 13 }}>{activePatient.queue_status || '—'}</div></div>
                </div>
              ) : <div style={{ color: 'var(--muted)', fontSize: 12.5 }}>Select a patient from the queue.</div>}
            </div>
            <div className="dash-panel" style={{ padding: 14, marginTop: 16, cursor: 'pointer', transition: 'border-color 0.15s' }} onClick={() => activePatient && setShowPatientHistory(true)} title={activePatient ? 'Click to view full clinical history' : ''}>
              <div className="dash-panel-head" style={{ marginBottom: 10 }}><div><div className="dash-panel-title">Patient History</div><div className="dash-panel-sub">Past consultations — click to view full history</div></div>{activePatient && <AppIcon name="chevron" size={16} style={{ color: 'var(--muted)' }} />}</div>
              {(() => {
                const past = activePatient ? vitals.filter(v => v.patient_id === activePatient.id && v.status === 'completed').sort((a, b) => new Date(b.completed_at || b.updated_at || 0) - new Date(a.completed_at || a.updated_at || 0)).slice(0, 6) : []
                if (past.length === 0) return <div style={{ color: 'var(--muted)', fontSize: 12.5 }}>No previous consultations on record.</div>
                return (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {past.map(v => (
                      <div key={v.id} style={{ padding: '7px 10px', borderRadius: 8, background: 'var(--bg-elevated)', border: '1px solid var(--line-soft)' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, alignItems: 'baseline' }}>
                          <div style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--teal)' }}>{v.completed_at ? formatDate(v.completed_at, timezone) : (v.updated_at ? formatDate(v.updated_at, timezone) : '—')}</div>
                          {v.completed_by_name && <div style={{ fontSize: 11, color: 'var(--muted)' }}>Dr {v.completed_by_name}</div>}
                        </div>
                        {v.diagnosis && <div style={{ fontSize: 12, marginTop: 2 }}>{v.diagnosis}</div>}
                        {v.chief_complaints && !v.diagnosis && <div style={{ fontSize: 12, marginTop: 2, color: 'var(--muted)' }}>{v.chief_complaints}</div>}
                      </div>
                    ))}
                    <div style={{ textAlign: 'center', fontSize: 11, fontWeight: 700, color: 'var(--teal)', padding: '4px 0 0', textTransform: 'uppercase', letterSpacing: 0.5 }}>View Full History →</div>
                  </div>
                )
              })()}
            </div>
          </div>

          {/* ---- ANC banner (Section 4 enhancement) ----
              When the active patient is an ANC registrant, surface their
              obstetric context (LMP, EDD, gestational age, trimester,
              days-to-EDD) above the consultation form so the doctor has
              the pregnancy context immediately visible. */}
          {activePatient && ancInfo(activePatient) && (
            <div style={{
              marginTop: 16, padding: '12px 16px', borderRadius: 10,
              background: 'rgba(232,184,46,0.06)', border: '1px solid rgba(232,184,46,0.25)',
              display: 'flex', gap: 18, flexWrap: 'wrap', alignItems: 'center', fontSize: 12.5,
            }}>
              <div style={{ fontWeight: 700, color: 'var(--gold)', letterSpacing: '.02em' }}>
                🤰 ANC Patient
              </div>
              <div><span style={{ color: 'var(--muted)' }}>LMP:</span> <strong style={{ color: 'var(--ivory)' }}>{ancInfo(activePatient).lmp}</strong></div>
              <div><span style={{ color: 'var(--muted)' }}>EDD:</span> <strong style={{ color: 'var(--ivory)' }}>{ancInfo(activePatient).edd || '—'}</strong></div>
              <div><span style={{ color: 'var(--muted)' }}>Gest age:</span> <strong style={{ color: 'var(--ivory)' }}>{ancInfo(activePatient).weeksPregnant}w</strong></div>
              <div><span style={{ color: 'var(--muted)' }}>Trimester:</span> <strong style={{ color: 'var(--ivory)' }}>{ancInfo(activePatient).trimester}</strong></div>
              {ancInfo(activePatient).daysToEdd !== null && (
                <div style={{
                  padding: '3px 10px', borderRadius: 8, fontWeight: 700,
                  background: ancInfo(activePatient).isOverdue ? 'var(--danger-soft)' : ancInfo(activePatient).daysToEdd <= 14 ? 'var(--warning-soft)' : 'rgba(0,199,199,0.10)',
                  color: ancInfo(activePatient).isOverdue ? 'var(--danger)' : ancInfo(activePatient).daysToEdd <= 14 ? 'var(--warning)' : 'var(--teal)',
                }}>
                  {ancInfo(activePatient).isOverdue
                    ? `${Math.abs(ancInfo(activePatient).daysToEdd)} day${Math.abs(ancInfo(activePatient).daysToEdd) === 1 ? '' : 's'} overdue`
                    : `${ancInfo(activePatient).daysToEdd} day${ancInfo(activePatient).daysToEdd === 1 ? '' : 's'} to EDD`}
                </div>
              )}
            </div>
          )}

          <div className="dash-panel" style={panelTight}>
            <div className="dash-panel-head" style={{ marginBottom: 10 }}><div><div className="dash-panel-title">History & Clinical Notes</div><div className="dash-panel-sub">Consultation record</div></div></div>
            {/* Presenting complaint spans full width (it's the headline). */}
            <div className="field" style={compactField}><label>Chief Complaint</label><textarea rows={2} style={noteArea} value={chiefComplaints} onChange={e => setChiefComplaints(e.target.value)} placeholder="e.g. Fever and headache for 3 days" /></div>
            <div className="field" style={compactField}><label>History of Presenting Complaint</label><textarea rows={3} style={noteArea} value={historyPresenting} onChange={e => setHistoryPresenting(e.target.value)} placeholder="Onset, duration, character, associated symptoms…" /></div>
            {/* Two-column grid for related history pairs. */}
            <div className="dw-notes-grid" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <div className="field" style={compactField}><label>Past Medical History</label><textarea rows={2} style={noteArea} value={pastMedicalHistory} onChange={e => setPastMedicalHistory(e.target.value)} placeholder="e.g. Hypertension diagnosed 2019" /></div>
              <div className="field" style={compactField}><label>Past Surgical History</label><textarea rows={2} style={noteArea} value={pastSurgicalHistory} onChange={e => setPastSurgicalHistory(e.target.value)} placeholder="e.g. Appendectomy 2015" /></div>
              <div className="field" style={compactField}><label>Drug History</label><textarea rows={2} style={noteArea} value={drugHistory} onChange={e => setDrugHistory(e.target.value)} placeholder="Current / regular medications" /></div>
              <div className="field" style={compactField}><label>Allergy History</label><textarea rows={2} style={noteArea} value={allergyHistory} onChange={e => setAllergyHistory(e.target.value)} placeholder="e.g. Penicillin — rash" /></div>
            </div>
            <div className="field" style={compactField}><label>Family / Social History</label><textarea rows={2} style={noteArea} value={familySocialHistory} onChange={e => setFamilySocialHistory(e.target.value)} placeholder="Smoking, alcohol, occupation, family conditions…" /></div>
            <div className="dw-notes-grid" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <div className="field" style={compactField}><label>Symptoms</label><TagAutocomplete options={SYMPTOM_OPTIONS} value={symptoms} onChange={setSymptoms} placeholder="Type to search symptoms, e.g. fev…" /></div>
              <div className="field" style={compactField}><label>Diagnosis</label><TagAutocomplete options={DIAGNOSIS_OPTIONS} value={diagnoses} onChange={setDiagnoses} placeholder="Type to search diagnoses, e.g. mala…" /></div>
            </div>
            <div className="dw-notes-grid" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <div className="field" style={compactField}><label>Examination Findings</label><textarea rows={3} style={noteArea} value={examinationFindings} onChange={e => setExaminationFindings(e.target.value)} placeholder="On examination…" /></div>
              <div className="field" style={compactField}><label>Clinical Notes</label><textarea rows={3} style={noteArea} value={clinicalNotes} onChange={e => setClinicalNotes(e.target.value)} placeholder="Additional notes…" /></div>
            </div>
            <div className="dw-notes-grid" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
              <div className="field" style={compactField}><label>Treatment Plan</label><textarea rows={2} style={noteArea} value={treatmentPlan} onChange={e => setTreatmentPlan(e.target.value)} placeholder="e.g. Antipyretics, rest, review in 3 days" /></div>
              <div className="field" style={compactField}><label>Follow-up Notes</label><textarea rows={2} style={noteArea} value={followUpNotes} onChange={e => setFollowUpNotes(e.target.value)} placeholder="e.g. Return in 1 week, sooner if symptoms worsen" /></div>
            </div>
          </div>

          {/* ===================== ROW 5 — Quick Actions toolbar =====================
              Compact toolbar of action buttons, always visible while a
              consultation is open. The "Recommend Admission" button is
              the headline change of the redesign: it used to be buried
              inside the Active Consultation stat card; it now sits in
              the Quick Actions area alongside AI Assist / AI Codes /
              Virtual Consult, with a clear bed icon and a live admission
              status badge. It opens the existing AdmissionRequestModal
              (no second admission system) and is disabled — with a hint
              — when no patient is selected. */}
          <div className="dash-panel" style={{ marginTop: 16, padding: 12 }}>
            <div className="dw-quick-actions" style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: 0.5, marginRight: 4 }}>
                Quick Actions
              </div>
              <button type="button" className="btn btn-primary" style={{ width: 'auto', padding: '7px 13px', fontSize: 12.5, background: 'var(--violet)', color: '#fff', display: 'inline-flex', alignItems: 'center', gap: 6 }} onClick={() => setShowAiDiagnostics(true)} disabled={!activePatient} title="Get AI-assisted differential diagnosis and recommendations">
                <AppIcon name="stethoscope" size={14} /> AI Assist
              </button>
              <button type="button" className="btn btn-ghost" style={{ width: 'auto', padding: '7px 13px', fontSize: 12.5, display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--violet)', borderColor: 'rgba(118,87,232,0.3)' }} onClick={() => setShowCodePanel(s => !s)} disabled={!activeVitals} title="Get AI-suggested ICD-10 codes + discharge summary">
                <AppIcon name="clipboard" size={14} /> AI Codes
              </button>
              <button type="button" className="btn btn-ghost" style={{ width: 'auto', padding: '7px 13px', fontSize: 12.5, display: 'inline-flex', alignItems: 'center', gap: 6, color: 'var(--teal)', borderColor: 'var(--teal-border)' }} onClick={async () => {
                if (!activePatient) {
                  setToast('Select a patient from the queue first')
                  setTimeout(() => setToast(null), 3000)
                  return
                }
                try {
                  const roomId = `vc-${activePatient.id}-${Date.now()}`
                  const { data, error } = await supabase.from('virtual_consultations').insert({
                    hospital_id: hospital.id,
                    patient_id: activePatient.id,
                    patient_name: activePatient.full_name,
                    doctor_id: profile.id,
                    doctor_name: profile.full_name,
                    status: 'scheduled',
                    room_id: roomId,
                    scheduled_start: new Date().toISOString(),
                  }).select().single()
                  if (error) throw error
                  if (data) {
                    setVirtualConsultData({ consultationId: data.id, roomId })
                    setShowVirtualConsult(true)
                  }
                } catch (err) {
                  setToast('Could not start virtual consultation: ' + (err.message || 'Unknown error'))
                  setTimeout(() => setToast(null), 5000)
                }
              }} disabled={!activePatient} title="Start a video consultation with this patient">
                <AppIcon name="camera" size={14} /> Virtual Consult
              </button>

              {/* ---- Recommend Admission — prominent, bed-iconed, status-aware ----
                  Opens the EXISTING AdmissionRequestModal with the active
                  patient + consultation ID + pre-filled diagnosis (from the
                  current diagnoses list). If the patient already has an
                  active admission request, show its status as a badge
                  instead of letting the doctor submit a duplicate. When no
                  patient is selected the button is disabled with a hint. */}
              <div className="dw-admission-wrap" style={{ display: 'inline-flex', alignItems: 'center', gap: 8, marginLeft: 'auto' }}>
                {activePatient && (() => {
                  const req = getActiveAdmissionRequest(activePatient.id)
                  if (req) {
                    const l = { pending: 'Requested', approved: 'Approved', converted: 'Admitted' }
                    const c = { pending: 'var(--gold)', approved: 'var(--teal)', converted: 'var(--teal)' }
                    return (
                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '5px 11px', borderRadius: 8, fontSize: 11.5, fontWeight: 700, color: c[req.status] || 'var(--muted)', background: 'var(--bg-elevated)', border: `1px solid ${c[req.status] || 'var(--line)'}` }} title={`Admission ${l[req.status] || req.status}`}>
                        <AppIcon name="bed" size={13} /> Admission: {l[req.status] || req.status}
                      </span>
                    )
                  }
                  return null
                })()}
                <button type="button" className="btn btn-primary" style={{ width: 'auto', padding: '7px 14px', fontSize: 12.5, background: 'var(--gold)', color: '#1a1a1a', display: 'inline-flex', alignItems: 'center', gap: 6, fontWeight: 700 }} onClick={() => setShowAdmissionModal(true)} disabled={!activePatient} title={activePatient ? 'Recommend this patient for admission' : 'Select a patient from the queue first'}>
                  <AppIcon name="bed" size={15} /> Recommend Admission
                </button>
                {!activePatient && <span style={{ fontSize: 11, color: 'var(--muted)', fontStyle: 'italic' }}>select a patient first</span>}
              </div>
            </div>
          </div>

          {/* ===================== ROW 6 — Lab Orders + Prescription action tiles =====================
              Two compact, attractive tiles replace the permanently-expanded
              Lab Orders + Prescription forms (which used to dominate the
              screen). Each tile is a functional button that toggles its own
              expandable workspace (Row 7). The two workspaces are
              INDEPENDENT (opening one does not close the other) and closing
              either one ONLY hides its JSX — the underlying form state
              (selectedLabTests, pendingLabSelection, otherLabTests,
              labPriority, labNotes, medications, medBuilder, …) is untouched,
              so re-opening restores exactly what was entered. */}
          <div className="dw-tiles" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 16, marginTop: 16 }}>
            {/* TILE A — LAB ORDERS (blue/teal) */}
            <button
              type="button"
              onClick={() => setShowLabWorkspace(s => !s)}
              disabled={!activeVitals}
              aria-expanded={showLabWorkspace}
              title={activeVitals ? (showLabWorkspace ? 'Collapse lab orders' : 'Expand to order laboratory investigations') : 'Select a patient first'}
              style={{
                display: 'flex', alignItems: 'center', gap: 14, width: '100%',
                padding: '16px 18px', borderRadius: 12, cursor: activeVitals ? 'pointer' : 'not-allowed',
                textAlign: 'left', fontFamily: 'inherit',
                background: showLabWorkspace ? 'rgba(0,199,199,0.10)' : 'var(--bg-card)',
                border: `1px solid ${showLabWorkspace ? 'var(--teal)' : 'var(--teal-border)'}`,
                transition: 'border-color .18s, transform .18s, background .18s',
              }}
            >
              <div style={{ width: 46, height: 46, borderRadius: 11, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'var(--teal-soft)', color: 'var(--teal)' }}>
                <AppIcon name="lab" size={22} />
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--teal)' }}>Lab Orders</div>
                <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                  {pendingLabSelection.length > 0
                    ? `${pendingLabSelection.length} test${pendingLabSelection.length === 1 ? '' : 's'} selected`
                    : 'Order laboratory investigations'}
                </div>
              </div>
              <AppIcon name="chevron" size={18} style={{ transform: showLabWorkspace ? 'rotate(90deg)' : 'none', transition: 'transform .18s', color: 'var(--teal)' }} />
            </button>

            {/* TILE B — PRESCRIPTION (purple) */}
            <button
              type="button"
              onClick={() => setShowPrescriptionWorkspace(s => !s)}
              disabled={!activeVitals}
              aria-expanded={showPrescriptionWorkspace}
              title={activeVitals ? (showPrescriptionWorkspace ? 'Collapse prescription' : 'Expand to prescribe medications') : 'Select a patient first'}
              style={{
                display: 'flex', alignItems: 'center', gap: 14, width: '100%',
                padding: '16px 18px', borderRadius: 12, cursor: activeVitals ? 'pointer' : 'not-allowed',
                textAlign: 'left', fontFamily: 'inherit',
                background: showPrescriptionWorkspace ? 'rgba(139,124,246,0.10)' : 'var(--bg-card)',
                border: `1px solid ${showPrescriptionWorkspace ? 'var(--violet)' : 'rgba(118,87,232,0.30)'}`,
                transition: 'border-color .18s, transform .18s, background .18s',
              }}
            >
              <div style={{ width: 46, height: 46, borderRadius: 11, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center', background: 'rgba(139,124,246,0.14)', color: 'var(--violet)' }}>
                <AppIcon name="pharmacy" size={22} />
              </div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 14.5, fontWeight: 700, color: 'var(--violet)' }}>Prescription</div>
                <div style={{ fontSize: 12, color: 'var(--muted)', marginTop: 2 }}>
                  {medications.length > 0
                    ? `${medications.length} medication${medications.length === 1 ? '' : 's'} in draft`
                    : 'Prescribe medications'}
                </div>
              </div>
              <AppIcon name="chevron" size={18} style={{ transform: showPrescriptionWorkspace ? 'rotate(90deg)' : 'none', transition: 'transform .18s', color: 'var(--violet)' }} />
            </button>
          </div>

          {/* ===================== ROW 7a — expandable Lab Orders workspace =====================
              Renders only when showLabWorkspace is true. The `data-lab-panel`
              attribute is preserved so handleConfirmLabTests can scroll the
              workspace into view after the doctor confirms a selection. All
              state below (pendingLabSelection, otherLabTests, labPriority,
              labNotes, savingLabOrder, activePatientLabOrders) survives a
              collapse/re-expand because it lives in component state. */}
          {showLabWorkspace && (
            <div className="dash-panel" data-lab-panel style={{ padding: 16, marginTop: 16 }}>
              <div className="dash-panel-head">
                <div>
                  <div className="dash-panel-title">Lab Orders</div>
                  <div className="dash-panel-sub">Select tests from the catalog — sent as one request</div>
                </div>
                <button
                  type="button"
                  className="btn btn-primary"
                  style={{ width: 'auto', padding: '7px 14px', fontSize: 12 }}
                  onClick={() => setShowLabPicker(true)}
                  disabled={!activeVitals}
                  title="Open the lab test catalog picker"
                >
                  <AppIcon name="plus" size={14} /> Select Laboratory Tests
                </button>
              </div>

              {/* ---- Pending selection review (from LabTestPicker) ---- */}
              {pendingLabSelection.length > 0 ? (
                <div style={{ padding: 12, borderRadius: 10, background: 'rgba(0,199,199,0.06)', border: '1px solid var(--teal-border)', marginBottom: 12 }}>
                  <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--teal)', textTransform: 'uppercase', letterSpacing: 1, marginBottom: 8 }}>
                    {pendingLabSelection.length} test{pendingLabSelection.length === 1 ? '' : 's'} selected
                  </div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {pendingLabSelection.map(t => (
                      <div key={t.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 12.5, padding: '4px 0' }}>
                        <div>
                          <span style={{ fontWeight: 600, color: 'var(--ivory)' }}>{t.name}</span>
                          {t.code && <span style={{ marginLeft: 8, fontFamily: 'var(--font-mono)', fontSize: 10.5, color: 'var(--muted)' }}>{t.code}</span>}
                          {t.sample_type && <span style={{ marginLeft: 8, fontSize: 10.5, color: 'var(--gold)' }}>· {t.sample_type}</span>}
                          {t.requiresPreAuth && <span style={{ marginLeft: 8, fontSize: 10.5, color: 'var(--violet)', fontWeight: 600 }}>· pre-auth</span>}
                        </div>
                        <div style={{ fontFamily: 'var(--font-mono)', color: 'var(--teal)', fontWeight: 700 }}>
                          {formatMoney(t.patientAmount)}
                          {t.hmoAmount > 0 && <span style={{ color: 'var(--muted)', fontWeight: 500, marginLeft: 6 }}>+ HMO {formatMoney(t.hmoAmount)}</span>}
                        </div>
                      </div>
                    ))}
                  </div>
                  <div style={{ marginTop: 8, paddingTop: 8, borderTop: '1px dashed var(--line-soft)', display: 'flex', justifyContent: 'space-between', fontSize: 12.5, fontWeight: 700 }}>
                    <span style={{ color: 'var(--muted)' }}>Patient total</span>
                    <span style={{ color: 'var(--teal)', fontFamily: 'var(--font-mono)' }}>
                      {formatMoney(pendingLabSelection.reduce((s, t) => s + Number(t.patientAmount || 0), 0))}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    style={{ width: 'auto', padding: '5px 10px', fontSize: 11, marginTop: 8 }}
                    onClick={() => setShowLabPicker(true)}
                  >
                    Edit selection
                  </button>
                </div>
              ) : (
                <div style={{ padding: 14, borderRadius: 10, background: 'var(--bg-elevated)', border: '1px dashed var(--line)', fontSize: 12.5, color: 'var(--muted)', marginBottom: 12 }}>
                  No tests selected yet. Click <strong style={{ color: 'var(--teal)' }}>Select Laboratory Tests</strong> above to open the catalog picker.
                </div>
              )}

              <form onSubmit={handleSendLabOrders}>
                {/* Free-text extras (kept for non-catalog tests) */}
                <div className="field"><label>Other Tests (not in catalog)</label><input value={otherLabTests} onChange={e => setOtherLabTests(e.target.value)} placeholder="Comma-separated, e.g. Special Stain" /></div>
                <div className="dw-notes-grid" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                  <div className="field">
                    <label>Priority</label>
                    <select value={labPriority} onChange={e => setLabPriority(e.target.value)}>
                      <option value="routine">Routine</option>
                      <option value="urgent">Urgent</option>
                      <option value="stat">Stat (Very Urgent)</option>
                    </select>
                  </div>
                  <div className="field"><label>Clinical Notes</label><input value={labNotes} onChange={e => setLabNotes(e.target.value)} placeholder="Optional" /></div>
                </div>
                {(() => {
                  const extraCount = otherLabTests.split(',').map(s => s.trim()).filter(Boolean).length
                  const total = pendingLabSelection.length + extraCount
                  return total > 0 && <div style={{ fontSize: 11.5, color: 'var(--muted)', marginBottom: 10 }}>{total} test{total === 1 ? '' : 's'} ready to send</div>
                })()}
                <button type="submit" className="btn btn-primary" disabled={savingLabOrder || (pendingLabSelection.length === 0 && !otherLabTests.trim())}>{savingLabOrder ? 'Sending…' : 'Send Lab Order'}</button>
              </form>
              {activePatientLabOrders.length > 0 && <ul className="dash-legend" style={{ marginTop: 16 }}>{activePatientLabOrders.map(o => { const stage = labStage(o.status); return <li key={o.id}><span className="dash-legend-name"><span className="dash-legend-dot" style={{ background: o.priority === 'stat' ? 'var(--danger)' : o.priority === 'urgent' ? 'var(--gold)' : 'var(--teal)' }} />{o.test_name}</span><span className="dash-legend-val" style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}><span className={`lab-stage is-${stage}`}>{LAB_STAGE_LABEL[stage]}</span>{stage === 'completed' && <button type="button" className="btn btn-ghost" style={{ width: 'auto', padding: '3px 9px', fontSize: 11 }} onClick={() => openLabViewer(normalizeLabRow(o, 'doctor'))} aria-label={`View completed result for ${o.test_name}`}>View Result</button>}</span></li> })}</ul>}
            </div>
          )}

          {/* ===================== ROW 7b — expandable Prescription workspace =====================
              Renders only when showPrescriptionWorkspace is true. Independent
              of the Lab workspace. All medication state (medications,
              medBuilder, editingMedLocalId, medicationAlerts, showPreview,
              savingPrescriptions) survives a collapse/re-expand because it
              lives in component state. */}
          {showPrescriptionWorkspace && (
            <div className="dash-panel" style={{ padding: 16, marginTop: 16 }}>
              <div className="dash-panel-head"><div><div className="dash-panel-title">Prescription</div><div className="dash-panel-sub">Build medications</div></div></div>
              <div className="field"><label>Load Template</label><div style={{ display: 'flex', gap: 8 }}><select value={selectedTemplateId} onChange={e => setSelectedTemplateId(e.target.value)} style={{ flex: 1 }}><option value="">Select…</option><optgroup label="Built-in">{DEFAULT_TEMPLATES.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</optgroup>{hospitalTemplates.length > 0 && <optgroup label="Hospital">{hospitalTemplates.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</optgroup>}</select><button type="button" className="btn btn-ghost" style={{ width: 'auto' }} onClick={handleApplyTemplate} disabled={!selectedTemplateId}>Load</button></div></div>

              <div style={{ borderTop: '1px solid var(--line-soft)', paddingTop: 14, marginTop: 6 }}>
                <div className="field">
                  <label>Drug / Medication Search</label>
                  {/* Shared combobox (global rule): one dropdown behaviour,
                      keyboard + touch + ARIA; stock shown per option so
                      similar names are distinguishable. Unmatched queries
                      can continue as free-typed medication. */}
                  <Autocomplete
                    options={drugOptions}
                    value={null}
                    onChange={item => { if (item) selectDrug(item) }}
                    placeholder="Search medication by generic or brand name…"
                    allowFreeText
                    freeTextLabel='Keep "{query}" as free-typed medication'
                    emptyText="No match in hospital inventory or the global reference list"
                    ariaLabel="Medication search"
                  />
                </div>

                {medBuilder.availability_status === 'UNAVAILABLE' && (
                  <div style={{ border: '1px solid var(--danger)', background: 'rgba(235,87,87,0.05)', borderRadius: 8, padding: 14, marginBottom: 16 }}>
                    <div style={{ color: 'var(--danger)', fontWeight: 800, marginBottom: 6, display: 'inline-flex', alignItems: 'center', gap: 6 }}><AppIcon name="alert" size={14} /> Medication Unavailable</div>
                    <div style={{ fontSize: 13, marginBottom: 8 }}>This medication is not available in the hospital.</div>
                    <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 12 }}>Current hospital stock: 0</div>
                    <div style={{ display: 'flex', gap: 8 }}>
                      <button type="button" className="btn btn-primary" style={{ width: 'auto', padding: '6px 12px', fontSize: 12 }} onClick={() => setMedBuilder(b => ({ ...b, accepted_unavailable: true }))}>Continue Prescribing</button>
                      <button type="button" className="btn btn-ghost" style={{ width: 'auto', padding: '6px 12px', fontSize: 12, border: '1px solid var(--danger)', color: 'var(--danger)' }} onClick={resetMedBuilder}>Remove Medication</button>
                    </div>
                  </div>
                )}
                {medBuilder.accepted_unavailable && <div style={{ fontSize: 12, color: 'var(--gold)', marginBottom: 12, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 6 }}><AppIcon name="warning" size={13} /> UNAVAILABLE AT TIME OF PRESCRIPTION</div>}
                {medBuilder.availability_status === 'AVAILABLE' && medBuilder.drugName && <div style={{ fontSize: 12, color: 'var(--teal)', marginBottom: 12, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 6 }}><AppIcon name="check" size={13} /> AVAILABLE (Hospital Stock: {medBuilder.stock_at_prescription})</div>}

                <div className="dw-notes-grid" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 12 }}>
                  <div className="field"><label>Dose</label><input value={medBuilder.dose} onChange={e => setMedBuilder(b => ({ ...b, dose: e.target.value }))} placeholder="e.g. 500 mg" /></div>
                  <div className="field"><label>Route</label><select value={medBuilder.route} onChange={e => setMedBuilder(b => ({ ...b, route: e.target.value }))}><option value="">Select route…</option>{ROUTE_OPTIONS.map(r => <option key={r} value={r}>{r}</option>)}</select></div>
                  <div className="field"><label>Frequency</label><select value={medBuilder.frequency} onChange={e => setMedBuilder(b => ({ ...b, frequency: e.target.value }))}><option value="">Select frequency…</option>{FREQUENCY_OPTIONS.map(f => <option key={f} value={f}>{f}</option>)}</select></div>
                  {medBuilder.frequency === 'Custom' && <div className="field"><label>Custom Freq</label><input value={medBuilder.frequencyCustom} onChange={e => setMedBuilder(b => ({ ...b, frequencyCustom: e.target.value }))} placeholder="e.g. Every other day" /></div>}
                  <div className="field"><label>Duration</label><input value={medBuilder.duration} onChange={e => setMedBuilder(b => ({ ...b, duration: e.target.value }))} placeholder="e.g. 7 days" /></div>
                  <div className="field"><label>Quantity</label><input value={medBuilder.quantity} onChange={e => setMedBuilder(b => ({ ...b, quantity: e.target.value }))} placeholder="e.g. 21 tablets" /></div>
                </div>
                <div className="field"><label>Instructions</label><input value={medBuilder.instructions} onChange={e => setMedBuilder(b => ({ ...b, instructions: e.target.value }))} placeholder="e.g. Take 1 tablet after meals" /></div>
                <button type="button" className="btn btn-primary" onClick={handleAddOrUpdateMedToDraft}>{editingMedLocalId ? 'Update Medication' : '+ Add Medication'}</button>
                {editingMedLocalId && <button type="button" className="btn btn-ghost" style={{ marginTop: 8 }} onClick={resetMedBuilder}>Cancel Edit</button>}

                {/* Drug Interaction Engine — shows alerts when the engine finds issues */}
                {medicationAlerts && medicationAlerts.length > 0 && (
                  <MedicationSafetyAlert
                    alerts={medicationAlerts}
                    onOverride={handleMedicationOverride}
                    onAbort={handleMedicationAbort}
                  />
                )}
              </div>

              {medications.length > 0 && (
                <div style={{ marginTop: 18 }}>
                  <div style={{ fontSize: 11, color: 'var(--muted)', textTransform: 'uppercase', marginBottom: 8 }}>Medications ({medications.length})</div>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                    {medications.map(m => (
                      <div key={m.localId} style={{ padding: '10px 14px', borderRadius: 10, background: 'var(--bg-elevated)', border: '1px solid var(--line-soft)' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 10 }}>
                          <div>
                            <div style={{ fontWeight: 700, fontSize: 13.5 }}>{m.drugName}</div>
                            <div style={{ fontSize: 12, color: 'var(--muted)' }}>{m.dose} · {m.route || '—'} · {m.frequency}{m.duration ? ` · ${m.duration}` : ''}</div>
                            {m.availability_status === 'AVAILABLE' && <div style={{ fontSize: 11, color: 'var(--teal)', marginTop: 6, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 5 }}><AppIcon name="check" size={11} /> AVAILABLE</div>}
                            {m.availability_status === 'UNAVAILABLE' && m.accepted_unavailable && <div style={{ fontSize: 11, color: 'var(--gold)', marginTop: 6, fontWeight: 700, display: 'inline-flex', alignItems: 'center', gap: 5 }}><AppIcon name="warning" size={11} /> UNAVAILABLE AT TIME OF PRESCRIPTION</div>}
                          </div>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <button type="button" onClick={() => handleEditMed(m)} className="btn btn-ghost" style={{ width: 'auto', padding: '4px 10px', fontSize: 11 }}>Edit</button>
                            <button type="button" onClick={() => handleRemoveMed(m)} className="icon-btn-delete" style={{ width: 28, height: 28 }}><TrashIcon size={13}/></button>
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                  <div style={{ display: 'flex', gap: 10, marginTop: 16, flexWrap: 'wrap' }}>
                    <button type="button" className="btn btn-ghost" style={{ width: 'auto' }} onClick={() => setShowPreview(s => !s)}>{showPreview ? 'Hide' : 'Preview'}</button>
                    <button type="button" className="btn btn-ghost" style={{ width: 'auto' }} onClick={() => handleSavePrescriptions('draft')} disabled={savingPrescriptions}>Save Draft</button>
                    <button type="button" className="btn btn-primary" style={{ width: 'auto' }} onClick={() => handleSavePrescriptions('active')} disabled={savingPrescriptions}>Finalize</button>
                    <button type="button" className="btn btn-ghost" style={{ width: 'auto' }} onClick={handlePrint}>Print</button>
                    <button type="button" className="btn btn-ghost" style={{ width: 'auto' }} onClick={handleSaveAsTemplate}>Save as Template</button>
                  </div>
                  {showPreview && <div style={{ marginTop: 16, padding: 16, borderRadius: 10, background: 'var(--bg-elevated)' }}><ol style={{ paddingLeft: 20 }}>{medications.map(m => <li key={m.localId} style={{ fontSize: 13.5, marginBottom: 8 }}><strong>{m.drugName}</strong> - {m.dose} {m.route} {m.frequency}</li>)}</ol></div>}
                </div>
              )}
            </div>
          )}


          {/* ===================== ROW 8 — Laboratory Results + Consultation Summary =====================
              Side-by-side on desktop. Lab Results keeps every behaviour
              (completed + in-progress, abnormal flags lead, realtime +
              30s poll, opens LabResultViewer). Summary keeps all seven
              rows. Both are tightened (smaller paddings, tighter rows). */}
          <div className="dw-grid-2" style={twoColEven}>
            <div className="dash-panel" style={{ padding: 14, marginTop: 16 }}>
              <div className="dash-panel-head" style={{ marginBottom: 10, flexWrap: 'wrap', gap: 8 }}>
                <div>
                  <div className="dash-panel-title">Laboratory Results</div>
                  <div className="dash-panel-sub">{activePatient ? `${activePatient.full_name}${patientMeta(activePatient) ? ' · ' + patientMeta(activePatient) : ''}` : 'No patient selected'} · completed &amp; verified, newest first</div>
                </div>
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ width: 'auto', padding: '5px 10px', fontSize: 11.5, display: 'inline-flex', alignItems: 'center', gap: 6 }}
                  onClick={() => { syncLabOrders(); syncLabTests() }}
                  aria-label="Refresh laboratory results"
                >
                  <AppIcon name="refresh" size={14} /> Refresh
                </button>
              </div>

              {!activeVitals ? (
                <div style={{ textAlign: 'center', padding: 24, color: 'var(--muted)' }}>Select a patient from the queue to see their lab results.</div>
              ) : sortedCompletedResults.length === 0 && patientLabRows.active.length === 0 ? (
                <div style={{ textAlign: 'center', padding: 24, color: 'var(--muted)' }}>No lab results for this patient yet. Order tests from the Lab Orders tile.</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {sortedCompletedResults.map(r => (
                    <div
                      key={r.id}
                      role="button"
                      tabIndex={0}
                      aria-label={`Open result for ${r.testName}${r.abnormalFlag && r.abnormalFlag !== 'normal' ? ` (${r.abnormalFlag})` : ''}`}
                      onClick={() => openLabViewer(r)}
                      onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openLabViewer(r) } }}
                      style={{
                        display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10,
                        padding: '8px 12px', borderRadius: 9, cursor: 'pointer',
                        background: r.abnormalFlag && r.abnormalFlag !== 'normal' ? 'var(--danger-soft)' : 'var(--bg-elevated)',
                        border: r.abnormalFlag && r.abnormalFlag !== 'normal' ? '1px solid rgba(240,79,95,0.35)' : '1px solid var(--line-soft)',
                      }}
                    >
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 700, fontSize: 13, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          {r.testName}
                          {r.abnormalFlag && r.abnormalFlag !== 'normal' && <span className={`lab-flag is-${r.abnormalFlag}`}>{r.abnormalFlag}</span>}
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>
                          Resulted {r.resultedAt ? formatDateTime(r.resultedAt, timezone) : '—'}
                          {r.verifiedBy ? ` · by ${r.verifiedBy}` : ''}
                        </div>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                        <span style={{ fontFamily: 'var(--font-mono)', fontSize: 12, fontWeight: 700, maxWidth: 150, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                          {r.result || '—'}{r.resultUnit ? ` ${r.resultUnit}` : ''}
                        </span>
                        <AppIcon name="chevron" size={14} />
                      </div>
                    </div>
                  ))}
                  {patientLabRows.active.length > 0 && (
                    <div style={{ marginTop: 4 }}>
                      <div style={{ fontSize: 10, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: 1, margin: '4px 0' }}>In progress</div>
                      {patientLabRows.active.map(r => (
                        <div key={r.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, padding: '7px 12px', borderRadius: 9, background: 'var(--bg-elevated)', border: '1px solid var(--line-soft)', marginBottom: 5 }}>
                          <div style={{ minWidth: 0 }}>
                            <div style={{ fontWeight: 700, fontSize: 12.5 }}>{r.testName}{r.origin === 'lab' ? <span style={{ marginLeft: 8, fontSize: 9.5, fontWeight: 700, padding: '2px 7px', borderRadius: 20, background: 'rgba(201,169,97,0.14)', color: 'var(--gold)', verticalAlign: 'middle' }}>LAB-RAISED</span> : null}</div>
                            <div style={{ fontSize: 11, color: 'var(--muted)' }}>Requested {r.requestedAt ? formatDateTime(r.requestedAt, timezone) : '—'}</div>
                          </div>
                          <span className={`lab-stage is-${r.stage}`} style={{ flexShrink: 0 }}>{LAB_STAGE_LABEL[r.stage]}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="dash-panel" style={{ padding: 14, marginTop: 16 }}>
              <div className="dash-panel-head" style={{ marginBottom: 8 }}><div><div className="dash-panel-title">Consultation Summary</div><div className="dash-panel-sub">At-a-glance</div></div></div>
              <div>{summaryRow('Patient', activePatient ? `${activePatient.full_name}${patientMeta(activePatient) ? ' · ' + patientMeta(activePatient) : ''}` : null)}{summaryRow('History', historySummary)}{summaryRow('Symptoms', symptoms.map(s => s.label).join(', '))}{summaryRow('Vitals', `BP ${activeVitals.blood_pressure || '—'} · Pulse ${activeVitals.pulse_rate || '—'}`)}{summaryRow('Diagnosis', diagnoses.map(d => d.label).join(', '))}{summaryRow('Prescription', medications.map(m => m.drugName).join('; '))}{summaryRow('Plan', treatmentPlan)}</div>
            </div>
          </div>

          {/* ===================== ROW 9 — Finish Up ===================== */}
          <div className="dash-panel" style={{ marginTop: 16, padding: '12px 14px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
            <div><div className="dash-panel-title">Finish Up</div><div className="dash-panel-sub">Finalizes meds and completes visit</div></div>
            <div style={{ display: 'flex', gap: 10 }}>
              <button type="button" className="btn btn-ghost" onClick={clearWorkbench}>Cancel</button>
              <button type="button" className="btn btn-primary" style={{ width: 'auto' }} onClick={handleCompleteConsultation} disabled={completing}>{completing ? 'Completing…' : 'Complete Consultation'}</button>
            </div>
          </div>
        </>
      )}

      {toast && <div className="dash-toast dash-toast-success" role="status">{toast}</div>}
      {viewRow && (
        <LabResultViewer
          row={viewRow}
          patient={viewRow.patient}
          history={viewHistory}
          hospital={hospital}
          onClose={() => { setViewRow(null); setViewHistory([]) }}
        />
      )}
      {showAdmissionModal && activePatient && <AdmissionRequestModal patient={activePatient} consultationId={activeVitals?.id} prefillDiagnosis={diagnoses.map(d => d.label).join(', ')} onSubmit={handleSubmitAdmissionRequest} onClose={() => setShowAdmissionModal(false)} />}

      {/* ---- LabTestPicker modal (Section 2 upgrade) ----
          Catalog-driven multi-select for lab tests. Replaces the old
          hardcoded LAB_TEST_CATEGORIES checkbox grid. */}
      {showLabPicker && (
        <LabTestPicker
          catalog={catalog}
          priceLists={priceLists}
          priceListItems={priceListItems}
          contracts={contracts}
          patient={activePatient}
          initialSelected={pendingLabSelection.map(t => t.id)}
          onConfirm={handleConfirmLabTests}
          onClose={() => setShowLabPicker(false)}
        />
      )}

      {showAiDiagnostics && (
        <AiDiagnostics
          patientId={activePatient?.id || null}
          encounterId={activeVitals?.id || null}
          assessmentType="consultation"
          onClose={() => setShowAiDiagnostics(false)}
        />
      )}

      {/* AI Code Suggestion Panel — ICD-10 + procedure codes + discharge summary */}
      {showCodePanel && activeVitals && activePatient && (
        <CodeSuggestionPanel
          activeVitals={activeVitals}
          activePatient={activePatient}
          onClose={() => setShowCodePanel(false)}
        />
      )}

      {/* Virtual Consultation — full-screen video call overlay */}
      {showVirtualConsult && virtualConsultData && (
        <VirtualConsultation
          patient={activePatient}
          hospital={hospital}
          consultationId={virtualConsultData.consultationId}
          roomId={virtualConsultData.roomId}
          onClose={() => { setShowVirtualConsult(false); setVirtualConsultData(null) }}
        />
      )}

      {/* ---- Patient History modal ----
          Opens when the doctor clicks the "Patient History" card in
          Row 3. Shows the active patient's FULL clinical history:
          past consultations, all lab results (lab_orders + lab_tests
          merged), and all prescriptions — grouped by encounter.
          The CURRENT encounter is excluded from the consultations list
          so the doctor sees only PREVIOUS history. */}
      {showPatientHistory && activePatient && (
        <PatientHistoryModal
          patient={activePatient}
          vitals={vitals}
          labOrders={labOrders}
          labTests={labTests}
          prescriptions={prescriptions}
          currentVitalsId={activeVitals?.id || null}
          timezone={timezone}
          hospital={hospital}
          onOpenLabResult={(row) => { openLabViewer(row) }}
          onClose={() => setShowPatientHistory(false)}
        />
      )}
    </>
  )
}

// =====================================================================
// PatientHistoryModal — full clinical history for the active patient.
//
// Three tabs in a scrollable modal:
//   1. Consultations — past completed encounters (excludes current),
//      showing complaint, diagnosis, vitals, treatment plan, and meds.
//   2. Lab Results — all lab_orders + lab_tests merged, completed first.
//      Clicking a completed row opens the shared LabResultViewer.
//   3. Prescriptions — every prescription, grouped by encounter.
// =====================================================================
function PatientHistoryModal({ patient, vitals, labOrders, labTests, prescriptions, currentVitalsId, timezone, hospital, onOpenLabResult, onClose }) {
  const [activeTab, setActiveTab] = useState('consultations')

  const pastConsultations = useMemo(() => {
    if (!patient) return []
    return vitals
      .filter(v => v.patient_id === patient.id && v.id !== currentVitalsId && v.status === 'completed')
      .sort((a, b) => new Date(b.completed_at || b.created_at) - new Date(a.completed_at || a.created_at))
  }, [patient, vitals, currentVitalsId])

  const allLabResults = useMemo(() => {
    if (!patient) return { completed: [], active: [] }
    const rows = [
      ...labOrders.filter(r => r.patient_id === patient.id).map(r => normalizeLabRow(r, 'doctor')),
      ...labTests.filter(r => r.patient_id === patient.id).map(r => normalizeLabRow(r, 'lab')),
    ].filter(Boolean)
    return {
      completed: rows.filter(r => r.stage === 'completed')
        .sort((a, b) => new Date(b.resultedAt || 0) - new Date(a.resultedAt || 0)),
      active: rows.filter(r => r.stage !== 'completed' && r.stage !== 'cancelled')
        .sort((a, b) => new Date(b.requestedAt || 0) - new Date(a.requestedAt || 0)),
    }
  }, [patient, labOrders, labTests])

  const allPrescriptions = useMemo(() => {
    if (!patient) return []
    return prescriptions
      .filter(rx => rx.patient_id === patient.id || rx.patient_name === patient.full_name)
      .sort((a, b) => new Date(b.prescribed_at || b.created_at) - new Date(a.prescribed_at || a.created_at))
  }, [patient, prescriptions])

  const prescriptionsByEncounter = useMemo(() => {
    const groups = {}
    allPrescriptions.forEach(rx => {
      const key = rx.patient_vitals_id || rx.encounter_id || 'ungrouped'
      if (!groups[key]) groups[key] = []
      groups[key].push(rx)
    })
    return Object.entries(groups)
      .map(([encounterId, meds]) => {
        const encounter = encounterId !== 'ungrouped' ? vitals.find(v => v.id === encounterId) : null
        return { encounterId, encounter, meds, date: encounter?.completed_at || encounter?.created_at || meds[0]?.prescribed_at || meds[0]?.created_at }
      })
      .sort((a, b) => new Date(b.date || 0) - new Date(a.date || 0))
  }, [allPrescriptions, vitals])

  const age = patient?.age ?? (patient?.date_of_birth ? calculateAge(patient.date_of_birth) : null)

  const TABS = [
    { id: 'consultations', label: `Consultations (${pastConsultations.length})` },
    { id: 'labs', label: `Lab Results (${allLabResults.completed.length + allLabResults.active.length})` },
    { id: 'prescriptions', label: `Prescriptions (${allPrescriptions.length})` },
  ]

  return (
    <div className="dash-modal-backdrop" onClick={e => { if (e.target === e.currentTarget) onClose() }}>
      <div className="card dash-modal" style={{ maxWidth: 820, maxHeight: '90vh', display: 'flex', flexDirection: 'column' }} role="dialog" aria-label={`Patient history for ${patient?.full_name}`}>
        <div className="dash-modal-title" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexShrink: 0 }}>
          <div>
            <div style={{ fontSize: 17, fontWeight: 800 }}>Patient History</div>
            <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--ivory)', marginTop: 4 }}>
              {patient?.full_name}
              {age !== null && age !== undefined && age !== '' && <span style={{ color: 'var(--muted)', marginLeft: 8 }}>{age}y</span>}
              {patient?.gender && <span style={{ color: 'var(--muted)', marginLeft: 8 }}>{patient.gender}</span>}
            </div>
            {patient?.phone && <div style={{ fontSize: 11.5, color: 'var(--muted)', marginTop: 2 }}>{patient.phone}</div>}
          </div>
          <button type="button" className="field-clear-btn" style={{ position: 'static' }} onClick={onClose} aria-label="Close patient history">
            <AppIcon name="close" size={16} />
          </button>
        </div>

        <div style={{ display: 'flex', gap: 4, borderBottom: '1px solid var(--line)', marginBottom: 12, flexShrink: 0 }}>
          {TABS.map(tab => (
            <button key={tab.id} type="button" onClick={() => setActiveTab(tab.id)} style={{ padding: '8px 14px', fontSize: 12.5, fontWeight: 700, cursor: 'pointer', background: 'transparent', border: 'none', borderBottom: activeTab === tab.id ? '2px solid var(--teal)' : '2px solid transparent', color: activeTab === tab.id ? 'var(--teal)' : 'var(--muted)', marginBottom: -1 }}>{tab.label}</button>
          ))}
        </div>

        <div className="dash-modal-body" style={{ overflowY: 'auto', flex: 1 }}>
          {activeTab === 'consultations' && (
            pastConsultations.length === 0 ? (
              <div style={{ textAlign: 'center', padding: 32, color: 'var(--muted)' }}>No previous consultations recorded for this patient.</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {pastConsultations.map(v => {
                  const encounterRx = prescriptions.filter(rx => rx.patient_vitals_id === v.id)
                  return (
                    <div key={v.id} style={{ padding: 14, borderRadius: 10, background: 'var(--bg-elevated)', border: '1px solid var(--line-soft)' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 10, marginBottom: 8 }}>
                        <div style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--teal)' }}>{formatDateTime(v.completed_at || v.created_at, timezone)}</div>
                        {v.urgency && <span style={{ fontSize: 10.5, fontWeight: 700, color: v.urgency === 'Emergency' ? 'var(--danger)' : 'var(--gold)' }}>{v.urgency}</span>}
                      </div>
                      {v.chief_complaints && <div style={{ fontSize: 13, marginBottom: 4 }}><strong style={{ color: 'var(--muted)', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.5 }}>Complaint:</strong> {v.chief_complaints}</div>}
                      {v.diagnosis && <div style={{ fontSize: 13, marginBottom: 4 }}><strong style={{ color: 'var(--muted)', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.5 }}>Diagnosis:</strong> {v.diagnosis}</div>}
                      <div style={{ fontSize: 12, color: 'var(--muted)', display: 'flex', gap: 14, flexWrap: 'wrap' }}>
                        {v.blood_pressure && <span>BP {v.blood_pressure}</span>}
                        {v.pulse_rate && <span>Pulse {v.pulse_rate}</span>}
                        {v.temperature && <span>Temp {v.temperature}</span>}
                        {v.weight && <span>Wt {v.weight}kg</span>}
                      </div>
                      {v.treatment_plan && <div style={{ fontSize: 12.5, marginTop: 6, paddingTop: 6, borderTop: '1px dashed var(--line-soft)' }}><strong style={{ color: 'var(--muted)', fontSize: 11 }}>Plan:</strong> {v.treatment_plan}</div>}
                      {encounterRx.length > 0 && (
                        <div style={{ marginTop: 6, paddingTop: 6, borderTop: '1px dashed var(--line-soft)' }}>
                          <div style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: 0.5, marginBottom: 4 }}>Prescribed ({encounterRx.length})</div>
                          <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                            {encounterRx.map(rx => (
                              <div key={rx.id} style={{ fontSize: 12 }}><strong>{rx.drug_name}</strong>{rx.dose && <span style={{ color: 'var(--muted)' }}> · {rx.dose}</span>}{rx.frequency && <span style={{ color: 'var(--muted)' }}> · {rx.frequency}</span>}{rx.duration && <span style={{ color: 'var(--muted)' }}> · {rx.duration}</span>}</div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )
          )}

          {activeTab === 'labs' && (
            allLabResults.completed.length === 0 && allLabResults.active.length === 0 ? (
              <div style={{ textAlign: 'center', padding: 32, color: 'var(--muted)' }}>No lab results recorded for this patient.</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {allLabResults.completed.map(r => {
                  const abnormal = r.abnormalFlag && r.abnormalFlag !== 'normal'
                  return (
                    <div key={r.id} role="button" tabIndex={0} aria-label={`Open result for ${r.testName}`} onClick={() => onOpenLabResult(r)} onKeyDown={e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onOpenLabResult(r) } }} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, padding: '10px 14px', borderRadius: 10, cursor: 'pointer', background: abnormal ? 'var(--danger-soft)' : 'var(--bg-elevated)', border: abnormal ? '1px solid rgba(240,79,95,0.35)' : '1px solid var(--line-soft)' }}>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 700, fontSize: 13, display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                          {r.testName}
                          {abnormal && <span className={`lab-flag is-${r.abnormalFlag}`}>{r.abnormalFlag}</span>}
                          {r.origin === 'lab' && <span style={{ fontSize: 9, fontWeight: 700, padding: '2px 7px', borderRadius: 20, background: 'rgba(201,169,97,0.14)', color: 'var(--gold)' }}>WALK-IN</span>}
                        </div>
                        <div style={{ fontSize: 11.5, color: 'var(--muted)' }}>Resulted {r.resultedAt ? formatDateTime(r.resultedAt, timezone) : '—'}{r.verifiedBy ? ` · by ${r.verifiedBy}` : ''}</div>
                      </div>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
                        <span style={{ fontFamily: 'var(--font-mono)', fontSize: 12, fontWeight: 700, maxWidth: 150, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{r.result || '—'}{r.resultUnit ? ` ${r.resultUnit}` : ''}</span>
                        <AppIcon name="chevron" size={14} />
                      </div>
                    </div>
                  )
                })}
                {allLabResults.active.length > 0 && (
                  <div style={{ marginTop: 8 }}>
                    <div style={{ fontSize: 10.5, fontWeight: 700, color: 'var(--muted)', textTransform: 'uppercase', letterSpacing: 1, margin: '6px 0' }}>In progress</div>
                    {allLabResults.active.map(r => (
                      <div key={r.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, padding: '9px 14px', borderRadius: 10, background: 'var(--bg-elevated)', border: '1px solid var(--line-soft)', marginBottom: 6 }}>
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontWeight: 700, fontSize: 12.5 }}>{r.testName}</div>
                          <div style={{ fontSize: 11, color: 'var(--muted)' }}>Requested {r.requestedAt ? formatDateTime(r.requestedAt, timezone) : '—'}</div>
                        </div>
                        <span className={`lab-stage is-${r.stage}`} style={{ flexShrink: 0 }}>{LAB_STAGE_LABEL[r.stage]}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )
          )}

          {activeTab === 'prescriptions' && (
            allPrescriptions.length === 0 ? (
              <div style={{ textAlign: 'center', padding: 32, color: 'var(--muted)' }}>No prescriptions recorded for this patient.</div>
            ) : (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
                {prescriptionsByEncounter.map(group => (
                  <div key={group.encounterId} style={{ padding: 14, borderRadius: 10, background: 'var(--bg-elevated)', border: '1px solid var(--line-soft)' }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', gap: 10, marginBottom: 8 }}>
                      <div style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--teal)' }}>{group.encounter ? formatDateTime(group.date, timezone) : (group.date ? formatDateTime(group.date, timezone) : 'No date')}</div>
                      <span style={{ fontSize: 10.5, color: 'var(--muted)' }}>{group.meds.length} item{group.meds.length === 1 ? '' : 's'}</span>
                    </div>
                    {group.encounter?.chief_complaints && <div style={{ fontSize: 12, color: 'var(--muted)', marginBottom: 6 }}><strong>Complaint:</strong> {group.encounter.chief_complaints}</div>}
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                      {group.meds.map(rx => (
                        <div key={rx.id} style={{ fontSize: 12.5, padding: '6px 10px', borderRadius: 6, background: 'var(--bg)' }}>
                          <strong>{rx.drug_name}</strong>{rx.dose && <span style={{ color: 'var(--muted)' }}> · {rx.dose}</span>}{rx.route && <span style={{ color: 'var(--muted)' }}> · {rx.route}</span>}{rx.frequency && <span style={{ color: 'var(--muted)' }}> · {rx.frequency}</span>}{rx.duration && <span style={{ color: 'var(--muted)' }}> · {rx.duration}</span>}
                          {rx.instructions && <div style={{ fontSize: 11, color: 'var(--muted)', marginTop: 2, fontStyle: 'italic' }}>{rx.instructions}</div>}
                        </div>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
            )
          )}
        </div>

        <div className="dash-modal-actions" style={{ flexShrink: 0 }}>
          <button type="button" className="btn btn-primary" onClick={onClose}>Close</button>
        </div>
      </div>
    </div>
  )
}
