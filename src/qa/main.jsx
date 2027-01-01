// =====================================================================
// GOODIE MEDHUB V2 — QA harness entry (development only)
//
// Mounts the REAL DashboardOverview command centre inside mocked
// Auth/Hospital providers and with the QA Supabase mock (via the
// vite.qa.config.js alias). This is the same harness pattern the
// production AuthContext already documents:
//   "Exported so the QA harness (qa.html) can mount a mocked provider —
//    production code always uses AuthProvider/useAuth; this changes
//    nothing."
//
// Not part of the production build: `vite build` only builds index.html.
// =====================================================================
import React from 'react'
import ReactDOM from 'react-dom/client'
import { AuthContext } from '../context/AuthContext'
import { HospitalProvider } from '../context/HospitalContext'
import DashboardOverview from '../components/dashboard/DashboardOverview'
import { setSelectedRegion } from '../lib/anatomy/anatomyState'
import { fallbackReason } from '../lib/anatomy/anatomyCapabilities'
import { FIXTURES } from './mockSupabase'
import { seedFromMock } from './seedLocalDb'
import '../theme/globals.css'
import '../theme/components.css'
import '../theme/dashboard.css'
import '../theme/owner.css'
import '../theme/billing.css'
import '../theme/premium-global.css'
import '../theme/login-neo.css'
import '../theme/handover.css'
import '../theme/hospital-dash.css'
import '../theme/liquid-glass.css'
import '../theme/pagination.css'
import '../theme/mobile.css'

const params = new URLSearchParams(window.location.search)

// theme
const theme = params.get('theme') || 'dark'
document.documentElement.classList.toggle('light-mode', theme === 'light')
try { localStorage.setItem('gmedhub-theme', theme) } catch {}

// force the SVG fallback from the harness (?mode=svg) — used to
// screenshot fallback behaviour deterministically. The capability check
// reads this flag (anatomyCapabilities.fallbackReason).
if (params.get('mode') === 'svg') {
  window.__GM_FORCE_SVG__ = true
}

const ROLE = params.get('role') || 'admin'
const HOSPITAL = {
  id: 'hosp-qa-0001',
  name: "St. Luke's Medical Centre",
  timezone: 'Africa/Lagos',
}

const NAMES = {
  admin: 'Mrs. Efe Okoro',
  owner: 'Mr. G. Goodie',
  doctor: 'Dr. Bala Danjuma',
  nurse: 'Nurse Goodnews Ekanem',
  front_desk: 'Miss Ada Nwosu',
  pharmacist: 'Pharm. Sule Musa',
  billing: 'Mr. Chuks Anayo',
  cmd: 'Dr. (Cmd) A. Bello',
}

const authValue = {
  session: { user: { id: 'qa-user', email: 'qa@gmedhub.test' } },
  profile: { id: 'qa-user', full_name: NAMES[ROLE] || 'QA User', role: ROLE, hospital_id: HOSPITAL.id },
  hospital: HOSPITAL,
  loading: false,
  signOut: () => {},
  reload: () => {},
  isOwner: ROLE === 'owner',
}

// clear any region selection between QA navigations
setSelectedRegion(null)

function mount() {
  ReactDOM.createRoot(document.getElementById('root')).render(
    <React.StrictMode>
      <AuthContext.Provider value={authValue}>
        <HospitalProvider>
          <div className="dash-shell" style={{ minHeight: '100vh' }}>
            <div className="dash-content" style={{ maxWidth: 1680, margin: '0 auto', paddingTop: 24 }}>
              <DashboardOverview hospital={HOSPITAL} profile={authValue.profile} />
            </div>
          </div>
        </HospitalProvider>
      </AuthContext.Provider>
    </React.StrictMode>
  )

  // QA introspection hook — the screenshot runner reads this.
  window.__GM_QA__ = {
    role: ROLE,
    theme,
    mode: params.get('mode') || '3d',
    fallbackReason: fallbackReason(),
  }
}

// ?seed=1: bulk-write fixtures into IndexedDB first (one transaction),
// then mount — screenshots don't wait for the record-by-record pull.
if (params.get('seed') === '1') {
  seedFromMock(FIXTURES)
    .then(mount)
    .catch((err) => {
      console.error('QA seed failed, mounting without seed:', err)
      mount()
    })
} else {
  mount()
}
