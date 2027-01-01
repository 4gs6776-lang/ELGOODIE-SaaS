// =====================================================================
// GOODIE-MEDHUB — Anatomy command-centre panel
//
// Composition (left → right on wide screens):
//   [ region rail (vertical list) | stage (3D hologram OR SVG) | region context card ]
//
// Renderer selection follows the fallback ladder documented in
// AnatomyHologram.jsx; this panel always renders something useful and
// keeps the dashboard fully functional when 3D is unavailable.
//
// CLINICAL INTEGRITY
//   - The figure is an illustrative orientation aid, not a diagnostic
//     display; the caption says so in plain words.
//   - Only cardio-respiratory early-warning alerts reach the Thorax
//     region (real patient_vitals_alerts rows, real severity).
//   - No medication, inventory or derived figures are painted onto the
//     body as though they were clinical findings.
// =====================================================================
import { Suspense, lazy, useEffect, useMemo, useState } from 'react'
import { REGIONS, regionByKey } from '../../../lib/anatomy/anatomyRegions'
import { useSelectedRegion, setSelectedRegion } from '../../../lib/anatomy/anatomyState'
import { fallbackReason, prefersReducedMotion } from '../../../lib/anatomy/anatomyCapabilities'
import { Skeleton } from '../hospital/widgets'
import AnatomySvgFigure from './AnatomySvgFigure'
import AnatomyErrorBoundary from './AnatomyErrorBoundary'

// The 3D hologram (three.js + React Three Fiber + Drei) lives in its own
// lazy chunk — it never blocks the dashboard's first paint, works
// offline through the PWA precache, and simply doesn't mount when the
// SVG fallback is chosen (see the import guard below).
const AnatomyHologram = lazy(() => import('./AnatomyHologram'))

export default function AnatomyCentre({ thoraxAlertCount = 0, ready }) {
  const selectedKey = useSelectedRegion()
  const region = regionByKey(selectedKey)

  // Decide the starting renderer once per mount. The 3D chunk can still
  // fail later — this component owns the ladder from there:
  //   '3d'      → the lazy hologram (inside the error boundary)
  //   'svg'     → permanent fallback (device constraints or a failed
  //               chunk retry or a runtime scene failure)
  const [mode, setMode] = useState(() => (fallbackReason() ? 'svg' : '3d'))
  const [retryKey, setRetryKey] = useState(0)

  const handleOutcome = useMemo(() => (kind) => {
    // Ladder level 4: a chunk/download failure gets ONE retry (the PWA
    // may have finished caching by now, or the network hiccup passed).
    if (kind === 'chunk-failed' && retryKey < 1) {
      setRetryKey((k) => k + 1)
      return
    }
    // Levels 4-after-retry, 6 (context loss, second time) and 7
    // (runtime scene failure) → permanent SVG.
    setMode('svg')
  }, [retryKey])

  // Ladder level 6, part 2: AnatomyHologram reports a SECOND WebGL
  // context loss after its one recovery remount.
  useEffect(() => {
    if (mode !== '3d') return undefined
    const onFallback = () => setMode('svg')
    window.addEventListener('gm:anatomy-fallback', onFallback)
    return () => window.removeEventListener('gm:anatomy-fallback', onFallback)
  }, [mode])

  const svgStage = <AnatomySvgFigure thoraxAlertCount={thoraxAlertCount} />

  return (
    <section
      className="hd-card hd-panel hd-anatomy hd-in"
      style={{ '--i': 5 }}
      aria-label="Anatomical orientation panel"
    >
      <header className="hd-panel-head">
        <div>
          <h3>Anatomy centre</h3>
          <p>Illustrative orientation aid — not a diagnostic display. Select a region.</p>
        </div>
        {mode === '3d' && (
          <span className="an-mode-chip" title="3D hologram rendering">3D hologram</span>
        )}
        {mode === 'svg' && (
          <span className="an-mode-chip alt" title="3D unavailable on this device — simplified rendering in use">Simplified view</span>
        )}
      </header>

      <div className="an-layout">
        {/* ---- region rail ---- */}
        <div className="an-rail" role="listbox" aria-label="Anatomical regions">
          {REGIONS.map((r) => (
            <button
              key={r.key}
              type="button"
              role="option"
              aria-selected={selectedKey === r.key}
              className={`an-rail-btn ${selectedKey === r.key ? 'sel' : ''}`}
              onClick={() => setSelectedRegion(selectedKey === r.key ? null : r.key)}
            >
              {r.key === 'thorax' && thoraxAlertCount > 0 && <i className="an-rail-dot" aria-hidden="true" />}
              <span>{r.short}</span>
            </button>
          ))}
        </div>

        {/* ---- stage ---- */}
        <div className="an-stage" aria-live="polite">
          {mode === '3d' ? (
            <AnatomyErrorBoundary key={`an-retry-${retryKey}`} fallback={svgStage} onOutcome={handleOutcome}>
              <Suspense fallback={svgStage}>
                <AnatomyHologram thoraxAlertCount={thoraxAlertCount} />
              </Suspense>
            </AnatomyErrorBoundary>
          ) : (
            svgStage
          )}
        </div>

        {/* ---- region context card ---- */}
        <div className="an-context">
          {!ready ? (
            <>
              <Skeleton w="70%" h={16} />
              <Skeleton w="100%" h={44} />
              <Skeleton w="60%" h={12} />
            </>
          ) : region ? (
            <>
              <span className="an-kicker">Selected region</span>
              <h4>{region.label}</h4>
              <p className="an-systems">{region.systems}</p>
              {region.key === 'thorax' && (
                <div className={`an-alertbox ${thoraxAlertCount > 0 ? 'has' : ''}`} role="status">
                  {thoraxAlertCount > 0 ? (
                    <>
                      <strong>{thoraxAlertCount} active cardio-respiratory alert{thoraxAlertCount === 1 ? '' : 's'}</strong>
                      <span>Live early-warning alerts against the hospital’s configured vital limits (blood pressure, pulse, SpO₂, respiratory rate). See the alert panel below for details.</span>
                    </>
                  ) : (
                    <strong>No active cardio-respiratory early-warning alerts.</strong>
                  )}
                </div>
              )}
              <p className="an-note">{region.note}</p>
            </>
          ) : (
            <>
              <span className="an-kicker">Full-body view</span>
              <h4>Illness does not live in one box</h4>
              <p className="an-systems">Pick a body region to orient the ward picture: the heart glows at the centre of the hologram; cardio-respiratory early-warning alerts surface on the thorax.</p>
              {thoraxAlertCount > 0 && (
                <div className="an-alertbox has" role="status">
                  <strong>{thoraxAlertCount} active cardio-respiratory alert{thoraxAlertCount === 1 ? '' : 's'}</strong>
                  <span>Select Thorax to see what they mean and where they are listed.</span>
                </div>
              )}
              <p className="an-note">
                The hologram is an illustrative interface. Clinical decisions belong in the patient’s record — this panel never diagnoses, and only verified early-warning alerts are shown.
              </p>
            </>
          )}
          {prefersReducedMotion() && (
            <p className="an-motion">Reduced motion is on — idle animation is disabled.</p>
          )}
        </div>
      </div>
    </section>
  )
}
