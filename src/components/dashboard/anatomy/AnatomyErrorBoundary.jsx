// =====================================================================
// GOODIE-MEDHUB — Anatomy error boundary (fallback ladder levels 4 & 7)
//
// Catches two very different failures around the lazy 3D hologram and
// reports them to the parent (AnatomyCentre), which owns the fallback
// decision:
//
//   4. Model/chunk download failure  — the lazy three.js chunk could not
//      be fetched (first load while offline, interrupted download,
//      corrupted deploy). The parent retries the load ONCE (a flaky
//      network often succeeds on the second attempt), then falls back
//      to the SVG figure permanently.
//
//   7. Runtime scene failure — the chunk loaded fine but the scene
//      threw (driver quirks, out-of-memory, shader compile failure).
//      No retry: straight to the SVG figure. Retrying a runtime crash
//      on the same device would just crash again.
//
// In every case the rest of the dashboard keeps working — this boundary
// only ever swaps the anatomy stage renderer.
// =====================================================================
import { Component } from 'react'

const LOAD_FAILURE_RE = /failed to fetch dynamically|dynamically imported module|error loading dynamically|importing a module|module script|fetch|network|chunk/i

export default class AnatomyErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { failed: null }
  }

  static getDerivedStateFromError(error) {
    return { failed: error }
  }

  componentDidCatch(error, info) {
    const message = String(error?.message || error || '')
    this._isLoadFailure = LOAD_FAILURE_RE.test(message)
    this._info = info
  }

  render() {
    const { failed } = this.state
    const { children, fallback, onOutcome } = this.props

    if (!failed) return children

    if (!this._reported) {
      this._reported = true
      const kind = this._isLoadFailure ? 'chunk-failed' : 'scene-failed'
      if (onOutcome) onOutcome(kind, failed, this._info)
    }
    return fallback
  }
}

export { LOAD_FAILURE_RE }
