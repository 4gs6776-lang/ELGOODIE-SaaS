import React from 'react'
import ReactDOM from 'react-dom/client'
import { registerSW } from 'virtual:pwa-register'
import App from './App'
import './theme/globals.css'
import './theme/components.css'
import './theme/dashboard.css'
import './theme/owner.css'
import './theme/billing.css'
import './theme/premium-global.css'
import './theme/login-neo.css'
import './theme/handover.css'
import './theme/hospital-dash.css'
// Liquid Glass sits AFTER hospital-dash.css (its glass surfaces must win
// the cascade over the flat card backgrounds) and BEFORE pagination.css /
// mobile.css — mobile.css must stay last, its own header demands it: the
// whole responsive layer loses the cascade otherwise — e.g.
// premium-global.css's unconditional .dash-modal{border-radius:14px} was
// overriding the phone bottom-sheet radius from mobile.css.
import './theme/liquid-glass.css'
import './theme/pagination.css'
import './theme/mobile.css'
import LiquidGlassSVG from './components/LiquidGlassSVG'

// Apply the saved theme immediately, before any page renders. Dark is
// the app-wide default — light mode only turns on if the person has
// explicitly toggled it before (Dashboard.jsx's sun/moon switch writes
// this same key). Doing it here — not just inside Dashboard.jsx — means
// every route (Login, Owner Portal, every dashboard section) starts
// dark and stays consistent, instead of only the Dashboard applying it.
try {
  const savedTheme = localStorage.getItem('gmedhub-theme')
  document.documentElement.classList.toggle('light-mode', savedTheme === 'light')
} catch {}

// Liquid Glass refraction: only Chromium on a fine-pointer (mouse)
// device applies backdrop-filter: url(#…). Every other browser keeps
// the plain blur from liquid-glass.css, and lg-ambient gives the glass
// a soft light to refract. Both classes are inert without the CSS file,
// so failure here changes nothing.
try {
  const chromium = navigator.userAgentData?.brands?.some((b) => b.brand === 'Chromium')
  if (chromium && window.matchMedia('(pointer:fine)').matches) {
    document.documentElement.classList.add('lg-refract', 'lg-ambient')
  }
} catch {}

registerSW({ immediate: true })

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    {/* LiquidGlassSVG injects the SVG feDisplacementMap filters once at
        app root. It is invisible (0x0 size) and only provides the
        #lg-panel / #lg-tile / #liquid-refraction filters that
        liquid-glass.css references via backdrop-filter: url(#…). */}
    <LiquidGlassSVG />
    <App />
  </React.StrictMode>
)
