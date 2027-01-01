// =====================================================================
// GOODIE-MEDHUB — SVG full-body anatomy fallback (holographic style)
//
// The permanent, always-available renderer of the anatomy centre. It is
// shown whenever the 3D hologram cannot run (offline without a cached
// bundle, no WebGL, low memory / data-saver, model problems, WebGL
// context loss, runtime errors, reduced-motion preference) and until
// the 3D scene finishes loading.
//
// It preserves EVERYTHING that matters about the experience:
//   - the same six regions, the same hit areas
//   - the same shared selection state (src/lib/anatomy/anatomyState.js)
//   - the thorax early-warning badge (real alerts only)
//
// The figure is drawn with plain SVG — no scripts, no fonts, no
// network — so it renders identically offline, in light mode and at
// every panel size.
// =====================================================================
import { REGIONS } from '../../../lib/anatomy/anatomyRegions'
import { useSelectedRegion, setSelectedRegion } from '../../../lib/anatomy/anatomyState'

export default function AnatomySvgFigure({ thoraxAlertCount = 0, compact = false }) {
  const selected = useSelectedRegion()

  const select = (key) => setSelectedRegion(selected === key ? null : key)

  return (
    <svg
      className={`an-svg ${compact ? 'compact' : ''}`}
      viewBox="0 0 200 460"
      role="group"
      aria-label="Illustrative full-body anatomical figure with six selectable regions"
    >
      <defs>
        {/* body aura */}
        <radialGradient id="an-aura" cx="50%" cy="42%" r="62%">
          <stop offset="0%" stopColor="var(--an-glow-strong)" />
          <stop offset="55%" stopColor="var(--an-glow-mid)" />
          <stop offset="100%" stopColor="transparent" />
        </radialGradient>
        {/* translucent hologram body fill */}
        <linearGradient id="an-body" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stopColor="var(--an-fill-a)" />
          <stop offset="100%" stopColor="var(--an-fill-b)" />
        </linearGradient>
        {/* heart glow */}
        <radialGradient id="an-heart" cx="50%" cy="42%" r="60%">
          <stop offset="0%" stopColor="var(--an-heart-a)" />
          <stop offset="70%" stopColor="var(--an-heart-b)" />
          <stop offset="100%" stopColor="transparent" />
        </radialGradient>
        <filter id="an-soft" x="-40%" y="-40%" width="180%" height="180%">
          <feGaussianBlur stdDeviation="2.2" />
        </filter>
      </defs>

      {/* aura behind the figure */}
      <ellipse cx="100" cy="205" rx="95" ry="190" fill="url(#an-aura)" opacity="0.5" />

      {/* ---- silhouette (one continuous hologram body) ---- */}
      <g className="an-body-g" fill="url(#an-body)" stroke="var(--an-line)" strokeWidth="1.4">
        {/* head */}
        <ellipse cx="100" cy="40" rx="23" ry="26" />
        {/* neck */}
        <rect x="92" y="62" width="16" height="14" rx="6" />
        {/* torso */}
        <path d="M74 78 C60 84, 54 104, 56 128 C58 158, 60 178, 64 200 C67 216, 70 236, 72 254 C74 272, 76 286, 80 296 L120 296 C124 286, 126 272, 128 254 C130 236, 133 216, 136 200 C140 178, 142 158, 144 128 C146 104, 140 84, 126 78 C118 74, 82 74, 74 78 Z" />
        {/* arms */}
        <path d="M60 92 C50 102, 44 122, 42 142 C40 162, 38 184, 40 206 C41 220, 44 232, 48 240 L54 236 C50 226, 48 212, 48 198 C48 178, 50 158, 53 140 C56 124, 62 108, 68 98 Z" />
        <path d="M140 92 C150 102, 156 122, 158 142 C160 162, 162 184, 160 206 C159 220, 156 232, 152 240 L146 236 C150 226, 152 212, 152 198 C152 178, 150 158, 147 140 C144 124, 138 108, 132 98 Z" />
        {/* hands */}
        <ellipse cx="49" cy="248" rx="8" ry="11" />
        <ellipse cx="151" cy="248" rx="8" ry="11" />
        {/* hips */}
        <path d="M80 296 C76 310, 78 326, 82 340 L118 340 C122 326, 124 310, 120 296 Z" />
        {/* legs */}
        <path d="M82 340 C78 366, 78 396, 80 424 C81 438, 82 448, 84 454 L92 454 C92 444, 92 430, 92 416 C92 394, 92 368, 94 344 Z" />
        <path d="M118 340 C122 366, 122 396, 120 424 C119 438, 118 448, 116 454 L108 454 C108 444, 108 430, 108 416 C108 394, 108 368, 106 344 Z" />
        {/* feet */}
        <path d="M84 454 L84 458 C84 460, 96 460, 96 458 L96 454 Z" />
        <path d="M104 454 L104 458 C104 460, 116 460, 116 458 L116 454 Z" />
      </g>

      {/* ---- inner structure: spine, rib arcs, aorta ---- */}
      <g fill="none" stroke="var(--an-detail)" strokeWidth="1.2" opacity="0.85">
        <line x1="100" y1="74" x2="100" y2="292" strokeDasharray="3 4" />
        {[96, 110, 124, 138].map((y, i) => (
          <path key={i} d={`M78 ${y} C86 ${y - 7}, 114 ${y - 7}, 122 ${y}`} opacity={0.5 + i * 0.08} />
        ))}
        {/* aorta arch */}
        <path d="M96 118 C92 106, 100 100, 106 108 C110 114, 106 124, 104 132" stroke="var(--an-vessel)" strokeWidth="1.6" />
        <path d="M104 132 C102 142, 100 150, 100 158" stroke="var(--an-vessel)" strokeWidth="1.4" />
      </g>

      {/* ---- the illuminated heart (visible through the chest) ---- */}
      <g className="an-heart-g">
        <circle cx="103" cy="130" r="13" fill="url(#an-heart)" filter="url(#an-soft)" opacity="0.9" />
        <path
          className="an-heart"
          d="M103 136 C96 130, 95 122, 100 119 C102 118, 103 120, 103 121 C103 120, 104 118, 106 119 C111 122, 110 130, 103 136 Z"
          fill="var(--an-heart-core)"
        />
      </g>

      {/* ---- selectable regions (transparent hit areas + outlines) ---- */}
      {REGIONS.map((r) => {
        const isSel = selected === r.key
        return (
          <g key={r.key} className={`an-region ${isSel ? 'sel' : ''}`}>
            <ellipse
              className="an-region-halo"
              cx={r.anchor.x}
              cy={r.anchor.y}
              rx={r.anchor.rx}
              ry={r.anchor.ry}
            />
            <ellipse
              className="an-region-outline"
              cx={r.anchor.x}
              cy={r.anchor.y}
              rx={r.anchor.rx}
              ry={r.anchor.ry}
            />
            {/* real, generous hit area */}
            <ellipse
              className="an-region-hit"
              cx={r.anchor.x}
              cy={r.anchor.y}
              rx={r.anchor.rx + 4}
              ry={r.anchor.ry + 4}
              onClick={() => select(r.key)}
              role="button"
              tabIndex={0}
              aria-pressed={isSel}
              aria-label={r.label}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault()
                  select(r.key)
                }
              }}
            />
          </g>
        )
      })}

      {/* thorax early-warning badge — REAL alerts only (cardio-respiratory) */}
      {thoraxAlertCount > 0 && (
        <g
          className="an-badge"
          onClick={() => select('thorax')}
          role="button"
          tabIndex={-1}
          aria-label={`${thoraxAlertCount} active cardio-respiratory early-warning alerts`}
        >
          <circle cx="146" cy="106" r="9" />
          <text x="146" y="110" textAnchor="middle">{thoraxAlertCount > 9 ? '9+' : thoraxAlertCount}</text>
        </g>
      )}

      {/* ---- holographic projector pedestal ---- */}
      <g className="an-pedestal">
        {/* light cone */}
        <path d="M100 306 L58 402 L142 402 Z" fill="var(--an-cone)" opacity="0.16" />
        <ellipse cx="100" cy="306" rx="26" ry="6" fill="var(--an-ring)" opacity="0.5" />
        <ellipse cx="100" cy="402" rx="42" ry="8" fill="none" stroke="var(--an-ring)" strokeWidth="1.6" />
        <ellipse cx="100" cy="402" rx="26" ry="4.5" fill="none" stroke="var(--an-ring)" strokeWidth="1" opacity="0.6" />
        {/* emission rings */}
        <ellipse className="an-ring-pulse" cx="100" cy="402" rx="42" ry="8" fill="none" stroke="var(--an-ring)" strokeWidth="1" />
      </g>
    </svg>
  )
}
