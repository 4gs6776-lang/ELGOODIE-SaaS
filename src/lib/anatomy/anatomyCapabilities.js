// =====================================================================
// GOODIE-MEDHUB — Anatomy renderer capability detection
//
// The anatomy centre picks a renderer before anything heavy loads:
//
//   '3d'      — WebGL available, device not constrained, motion allowed
//   'svg'     — a fallback condition applies (reason is reported)
//
// The check is deliberately cheap and synchronous: it only looks at
// browser/device signals, never at the network. Whether the lazy 3D
// chunk itself loads is handled later by the retry ladder in
// AnatomyHologram.jsx — this file only decides WHERE to start.
// =====================================================================

// Does this browser expose a usable WebGL context?
// (Also true on browsers that only offer WebGL 1 — the scene targets
// WebGL1-compatible features. Three.js falls back automatically.)
export function hasWebGL() {
  try {
    const canvas = document.createElement('canvas')
    return Boolean(
      window.WebGLRenderingContext &&
      (canvas.getContext('webgl2') || canvas.getContext('webgl') || canvas.getContext('experimental-webgl'))
    )
  } catch {
    return false
  }
}

// Why the 3D hologram cannot run on this device right now.
// Returns null when 3D is allowed.
export function fallbackReason() {
  try {
    // QA hook (never set by production code): force the SVG renderer so
    // screenshots of the fallback are deterministic. See qa.html.
    if (typeof window !== 'undefined' && window.__GM_FORCE_SVG__) return 'forced-by-qa-harness'

    // 2. WebGL unavailable
    if (!hasWebGL()) return 'webgl-unavailable'

    // 3. Low-memory or data-saving device
    // (deviceMemory < 4 GB = real constrained phones. hardwareConcurrency
    // is deliberately NOT used — headless browsers and some desktops
    // report tiny core counts, which would wrongly force the fallback.)
    const nav = navigator
    const lowMemory =
      typeof nav.deviceMemory === 'number' && nav.deviceMemory > 0 && nav.deviceMemory < 4
    if (lowMemory) return 'low-memory'
    if (nav.connection?.saveData) return 'data-saver'
  } catch {
    // Any surprise here must never break the dashboard: fall back to SVG.
    return 'detection-error'
  }
  return null
}

// Reduced-motion preference (fallback level 8): 3D may still run, but
// the idle rotation and pulse animations must stay off.
export function prefersReducedMotion() {
  try {
    return Boolean(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches)
  } catch {
    return false
  }
}
