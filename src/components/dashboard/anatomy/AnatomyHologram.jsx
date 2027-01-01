// =====================================================================
// GOODIE-MEDHUB — 3D anatomy hologram (lazy chunk)
//
// This module (plus AnatomyBody.jsx and the three.js / R3F / drei
// vendor chunk) loads ASYNCHRONOUSLY — it never blocks the dashboard's
// first paint, and the PWA precaches it after install so it also works
// offline once the app has been opened online at least once.
//
// Fallback ladder ownership (see AnatomyCentre.jsx for levels 4 & 7):
//   1. Offline first load without a cached chunk → chunk import fails →
//      AnatomyErrorBoundary → retry once → SVG. (Structurally rare:
//      the hologram is procedural, so there is no separate model file
//      to download.)
//   2. WebGL unavailable → AnatomyCentre starts in SVG mode before
//      this chunk ever loads (anatomyCapabilities.fallbackReason).
//   3. Low-memory / data-saver device → same, decided up front.
//   6. WebGL context loss → this component prevents the default,
//      remounts the scene once (a GPU driver hiccup usually recovers),
//      and hands over to SVG on a second loss.
//   8. Reduced-motion → the scene renders with ALL idle animation off
//      (static pose; interactions still work).
//
// CLINICAL INTEGRITY: the hologram is decorative orientation. It shows
// no patient data and makes no diagnostic claim. The only clinical
// information anywhere in the anatomy centre is the thorax badge,
// which counts real early-warning alerts (configured vital limits).
// =====================================================================
import { useEffect, useRef, useState } from 'react'
import { Canvas, useFrame } from '@react-three/fiber'
import { OrbitControls } from '@react-three/drei'
import { prefersReducedMotion } from '../../../lib/anatomy/anatomyCapabilities'
import { useSelectedRegion, setSelectedRegion } from '../../../lib/anatomy/anatomyState'
import AnatomyBody from './AnatomyBody'

// Idle sway of the whole hologram, paused while the user is dragging
// and permanently when reduced motion is preferred.
function IdleGroup({ reduced, children }) {
  const ref = useRef()
  const draggingRef = useRef(false)

  useFrame(({ clock }) => {
    if (!ref.current || reduced || draggingRef.current) return
    ref.current.rotation.y = Math.sin(clock.elapsedTime * 0.32) * 0.28
  })

  return (
    <group
      ref={ref}
      onPointerDown={() => { draggingRef.current = true }}
      onPointerUp={() => { draggingRef.current = false }}
      onPointerLeave={() => { draggingRef.current = false }}
    >
      {children}
    </group>
  )
}

export default function AnatomyHologram({ thoraxAlertCount = 0 }) {
  const reduced = useRef(prefersReducedMotion()).current
  // 6. context-loss recovery: 0 = fresh, 1 = remounted once, 2 = hand over to SVG.
  const [ctxLosses, setCtxLosses] = useState(0)
  const [live, setLive] = useState(false)
  const selected = useSelectedRegion()

  // Second loss (or a loss after remount) → SVG, reported to the parent.
  useEffect(() => {
    if (ctxLosses >= 2) {
      window.dispatchEvent(new CustomEvent('gm:anatomy-fallback', { detail: 'context-loss' }))
    }
  }, [ctxLosses])

  const handleCreated = ({ gl }) => {
    setLive(true)
    gl.domElement.addEventListener('webglcontextlost', (e) => {
      e.preventDefault()
      setCtxLosses((n) => n + 1)
    })
  }

  // Remount the whole scene once after the first context loss.
  const remountKey = ctxLosses >= 1 ? 'recovered' : 'fresh'
  const lostAndWaiting = ctxLosses === 1

  return (
    <div className="an-canvas-wrap">
      <Canvas
        key={remountKey}
        camera={{ position: [1.7, 2.0, 4.1], fov: 38 }}
        dpr={[1, 2]}
        gl={{ antialias: true, alpha: true, powerPreference: 'low-power' }}
        onCreated={handleCreated}
        style={{ width: '100%', height: '100%' }}
      >
        <color attach="background" args={['#070709']} />
        <fog attach="fog" args={['#070709', 6.2, 11]} />

        {/* lighting: teal key + emerald rim + faint ambient */}
        <ambientLight intensity={0.35} />
        <pointLight position={[2.6, 3.4, 2.8]} intensity={2.2} color="#2BE4C4" />
        <pointLight position={[-3, 2.2, -2.4]} intensity={1.4} color="#34D399" />
        <spotLight position={[0, 4.6, 1.4]} angle={0.5} penumbra={0.9} intensity={1.6} color="#9BF3E2" />

        <IdleGroup reduced={reduced}>
          <AnatomyBody reduced={reduced} />
        </IdleGroup>

        {/* controlled interaction: rotate + zoom only, no pan, limited pitch */}
        <OrbitControls
          makeDefault
          enablePan={false}
          enableZoom
          minDistance={2.2}
          maxDistance={6.5}
          minPolarAngle={0.9}
          maxPolarAngle={Math.PI / 1.9}
          target={[0, 1.9, 0]}
          autoRotate={false}
        />
      </Canvas>

      {/* thorax badge mirrors the SVG fallback badge in 3D mode */}
      {thoraxAlertCount > 0 && live && (
        <button
          type="button"
          className="an-3d-badge"
          onClick={() => setSelectedRegion(selected === 'thorax' ? null : 'thorax')}
          aria-label={`${thoraxAlertCount} active cardio-respiratory early-warning alerts — select the thorax region`}
        >
          ♥ {thoraxAlertCount > 9 ? '9+' : thoraxAlertCount}
        </button>
      )}

      {lostAndWaiting && (
        <div className="an-recovering" role="status">Recovering 3D…</div>
      )}
    </div>
  )
}
