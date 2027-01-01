// =====================================================================
// GOODIE-MEDHUB — Anatomical region definitions (illustrative interface)
//
// The anatomy panel is an ILLUSTRATIVE ORIENTATION AID, not a diagnostic
// display. These six regions exist so clinicians can think in body
// systems while using the dashboard; nothing here diagnoses a patient.
//
// Region → alert mapping follows one strict rule (clinical integrity):
//   Only cardio-respiratory vital signs map onto the Thorax region,
//   because blood pressure, pulse, SpO₂ and respiratory rate ARE
//   cardio-respiratory measurements taken with standard equipment.
//   No other region claims vital-sign data: fever is systemic, and the
//   dashboard has no per-organ clinical data. Medication and inventory
//   warnings are NEVER mapped onto anatomical regions.
// =====================================================================

export const REGIONS = [
  {
    key: 'head',
    label: 'Head / Neuro',
    short: 'Head',
    systems: 'Neurological orientation, eyes, ears, airway',
    note: 'Illustrative region — this system does not attach vital-sign alerts to the head.',
    // svg anchors on the fallback figure (viewBox 0 0 200 460)
    anchor: { x: 100, y: 42, rx: 26, ry: 30 },
    // 3D bounds: which mesh group highlights (set in AnatomyScene)
    mesh: 'head',
  },
  {
    key: 'thorax',
    label: 'Thorax / Cardio-pulmonary',
    short: 'Thorax',
    systems: 'Heart, great vessels, lungs, oxygenation',
    note: 'Cardio-respiratory early-warning alerts (blood pressure, pulse, SpO₂, respiratory rate) are shown here against the hospital’s configured limits.',
    alertVitals: ['blood_pressure', 'systolic_bp', 'diastolic_bp', 'pulse_rate', 'spo2', 'respiratory_rate'],
    anchor: { x: 100, y: 132, rx: 34, ry: 42 },
    mesh: 'thorax',
  },
  {
    key: 'abdomen',
    label: 'Abdomen / Digestive',
    short: 'Abdomen',
    systems: 'Digestive system orientation',
    note: 'Illustrative region — this system does not attach vital-sign alerts to the abdomen.',
    anchor: { x: 100, y: 208, rx: 30, ry: 36 },
    mesh: 'abdomen',
  },
  {
    key: 'pelvis',
    label: 'Pelvis / Renal',
    short: 'Pelvis',
    systems: 'Renal and pelvic orientation',
    note: 'Illustrative region — this system does not attach vital-sign alerts to the pelvis.',
    anchor: { x: 100, y: 268, rx: 27, ry: 30 },
    mesh: 'pelvis',
  },
  {
    key: 'upper_limbs',
    label: 'Upper limbs',
    short: 'Arms',
    systems: 'Shoulders, arms, hands — IV access, infusion sites',
    note: 'Illustrative region — this system does not attach vital-sign alerts to the upper limbs.',
    anchor: { x: 152, y: 170, rx: 18, ry: 34 },
    mesh: 'upper_limbs',
  },
  {
    key: 'lower_limbs',
    label: 'Lower limbs',
    short: 'Legs',
    systems: 'Hips, legs, feet — mobility and circulation',
    note: 'Illustrative region — this system does not attach vital-sign alerts to the lower limbs.',
    anchor: { x: 86, y: 360, rx: 20, ry: 52 },
    mesh: 'lower_limbs',
  },
]

export const REGION_KEYS = REGIONS.map((r) => r.key)

export function regionByKey(key) {
  return REGIONS.find((r) => r.key === key) || null
}
