import { useEffect, useId, useMemo, useRef, useState } from 'react'
import {
  ResponsiveContainer, ComposedChart, Line, Area, XAxis, YAxis, CartesianGrid, Tooltip,
} from 'recharts'

// =====================================================================
// Small reusable pieces for the hospital overview. Nothing in here
// fetches data — every value arrives through props.
// =====================================================================

// ---- helpers -------------------------------------------------------
export function useReducedMotion() {
  const [reduced, setReduced] = useState(() =>
    typeof window !== 'undefined' && window.matchMedia
      ? window.matchMedia('(prefers-reduced-motion: reduce)').matches
      : false
  )
  useEffect(() => {
    if (!window.matchMedia) return undefined
    const mq = window.matchMedia('(prefers-reduced-motion: reduce)')
    const on = () => setReduced(mq.matches)
    mq.addEventListener?.('change', on)
    return () => mq.removeEventListener?.('change', on)
  }, [])
  return reduced
}

// Watches the existing "light-mode" class on <html> (set by the app's
// theme toggle) so chart colours can follow the theme without a second
// theme system.
export function useThemeMode() {
  const read = () => (document.documentElement.classList.contains('light-mode') ? 'light' : 'dark')
  const [mode, setMode] = useState(read)
  useEffect(() => {
    const obs = new MutationObserver(() => setMode(read()))
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
    return () => obs.disconnect()
  }, [])
  return mode
}

export const PALETTE = {
  dark: { blue: '#4169FF', cyan: '#2BE4C4', purple: '#9333EA', pink: '#F044B8', amber: '#F5C451', green: '#34D399', grid: '#1B1B24', axis: '#92929D' },
  light: { blue: '#3052E0', cyan: '#0E9C85', purple: '#7E22CE', pink: '#D6258F', amber: '#C98A0B', green: '#0F9F6E', grid: '#E4E7EE', axis: '#5E6675' },
}

export const nf = new Intl.NumberFormat('en-NG')
// Currency formatter for the hospital overview.
//
// Missing values are NOT zero — they are unknown. Mixing "no data" into
// "₦0" made empty months look like free months on the finance panel.
//   null / undefined / NaN / Infinity  →  "—"      (nothing to show)
//   "" / "   " (empty/blank strings)   →  "—"      (nothing entered yet)
//   0 / "0" (genuine zero)             →  "₦0"     (a real zero balance)
//   "1500" / 1500 / 1500.4             →  "₦1,500" (formatted as before)
export const money = (n) => {
  if (n === null || n === undefined) return '—'
  const raw = typeof n === 'string' ? n.trim() : n
  if (raw === '') return '—'
  const num = Number(raw)
  if (!Number.isFinite(num)) return '—'
  return '₦' + nf.format(Math.round(num))
}

// ---- animated number ----------------------------------------------
// Counts from what is currently shown to the real value. It only runs
// when the real value changes (not on every render), starts only once
// the data has loaded, and jumps straight to the value when the person
// prefers reduced motion.
export function useCountUp(target, ready, duration = 800) {
  const reduced = useReducedMotion()
  // null/undefined = "no data" (e.g. no beds configured) — preserved as
  // null so the formatter can render "—" instead of a fake zero.
  const [shown, setShown] = useState(target === null || target === undefined ? null : 0)
  const shownRef = useRef(target === null || target === undefined ? null : 0)
  useEffect(() => {
    if (!ready) return undefined
    if (target === null || target === undefined) {
      shownRef.current = null
      setShown(null)
      return undefined
    }
    const to = Number.isFinite(Number(target)) ? Number(target) : null
    if (to === null) {
      shownRef.current = null
      setShown(null)
      return undefined
    }
    if (reduced || to === shownRef.current) {
      shownRef.current = to
      setShown(to)
      return undefined
    }
    const from = shownRef.current === null ? 0 : shownRef.current
    const t0 = performance.now()
    let raf
    const step = (now) => {
      const p = Math.min((now - t0) / duration, 1)
      const eased = 1 - Math.pow(1 - p, 3)
      const v = Math.round(from + (to - from) * eased)
      shownRef.current = v
      setShown(v)
      if (p < 1) raf = requestAnimationFrame(step)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [target, ready, reduced, duration])
  return shown
}

export function AnimatedNumber({ value, ready, format = (n) => (n === null || n === undefined ? '—' : nf.format(n)) }) {
  const v = useCountUp(value, ready)
  return <span className="hd-num">{ready ? format(v) : '—'}</span>
}

// ---- sparkline (draws the real series) ----------------------------
function smoothPath(points) {
  if (points.length < 2) return ''
  let d = `M${points[0][0]},${points[0][1]}`
  for (let i = 0; i < points.length - 1; i++) {
    const p0 = points[i - 1] || points[i]
    const p1 = points[i]
    const p2 = points[i + 1]
    const p3 = points[i + 2] || p2
    const c1x = p1[0] + (p2[0] - p0[0]) / 6
    const c1y = p1[1] + (p2[1] - p0[1]) / 6
    const c2x = p2[0] - (p3[0] - p1[0]) / 6
    const c2y = p2[1] - (p3[1] - p1[1]) / 6
    d += ` C${c1x.toFixed(1)},${c1y.toFixed(1)} ${c2x.toFixed(1)},${c2y.toFixed(1)} ${p2[0]},${p2[1]}`
  }
  return d
}

export function Sparkline({ data, color, width = 96, height = 30 }) {
  const values = (data || []).map((p) => p.value)
  if (values.length < 2 || values.every((v) => v === 0)) return null
  const max = Math.max(...values)
  const pad = 3
  const pts = values.map((v, i) => [
    pad + (i * (width - pad * 2)) / (values.length - 1),
    height - pad - (v / max) * (height - pad * 2),
  ])
  return (
    <svg className="hd-spark" width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
      <path d={smoothPath(pts)} pathLength="1" fill="none" stroke={color} strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  )
}

// ---- glowing mini bars (reference: income / expense cards) ---------
export function GlowBars({ data, color, label }) {
  const values = (data || []).map((p) => p.value)
  const max = Math.max(0, ...values)
  if (!values.length || max === 0) return <div className="hd-bars-empty">No activity in this period</div>
  return (
    <div className="hd-bars" role="img" aria-label={label} style={{ '--bar': color }}>
      {values.map((v, i) => (
        <i key={i} style={{ height: `${Math.max(v === 0 ? 4 : 12, (v / max) * 100)}%`, '--i': i, opacity: v === 0 ? 0.22 : 1 }} />
      ))}
    </div>
  )
}

// ---- occupancy ring (reference: percentage ring) -------------------
export function Ring({ pct, colorA, colorB, size = 112, children }) {
  const r = 44
  const c = 2 * Math.PI * r
  const has = pct !== null && pct !== undefined
  const id = useRef(`g${Math.random().toString(36).slice(2, 8)}`).current
  return (
    <div className="hd-ring" style={{ width: size, height: size }}>
      <svg viewBox="0 0 100 100" width={size} height={size} aria-hidden="true">
        <defs>
          <linearGradient id={id} x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor={colorA} />
            <stop offset="100%" stopColor={colorB} />
          </linearGradient>
        </defs>
        <circle cx="50" cy="50" r={r} className="hd-ring-track" />
        {has && (
          <circle cx="50" cy="50" r={r} className="hd-ring-val" stroke={`url(#${id})`}
            strokeDasharray={c} strokeDashoffset={c * (1 - Math.min(100, pct) / 100)} transform="rotate(-90 50 50)" />
        )}
      </svg>
      <div className="hd-ring-center">{children}</div>
    </div>
  )
}

// ---- small UI atoms ------------------------------------------------
export function Skeleton({ w = '100%', h = 14, style }) {
  return <span className="hd-skel" style={{ width: w, height: h, ...style }} aria-hidden="true" />
}

export function Delta({ value }) {
  if (value === null || value === undefined) return null
  const up = value >= 0
  return <span className={`hd-delta ${up ? 'up' : 'down'}`} title="Last 7 days vs the 7 days before">{up ? '+' : '−'}{Math.abs(value)}%</span>
}

export function EmptyNote({ children }) {
  return <div className="hd-empty">{children}</div>
}

// ---- KPI card -------------------------------------------------------
export function KpiCard({ index = 0, label, value, ready, format, sub, tone = 'blue', spark, sparkColor, delta, wide, onClick, icon }) {
  const Tag = onClick ? 'button' : 'div'
  return (
    <Tag className={`hd-card hd-kpi hd-in ${wide ? 'wide' : ''} ${onClick ? 'is-link' : ''}`}
      style={{ '--i': index }} data-tone={tone} onClick={onClick} type={onClick ? 'button' : undefined}>
      <div className="hd-kpi-top">
        <span className="hd-label">{label}</span>
        {icon ? <span className="hd-kpi-icon">{icon}</span> : null}
      </div>
      <div className="hd-kpi-main">
        <div className="hd-kpi-value">
          {ready ? <AnimatedNumber value={value} ready={ready} format={format} /> : <Skeleton w={64} h={26} />}
        </div>
        {ready && spark ? <Sparkline data={spark} color={sparkColor} /> : null}
      </div>
      <div className="hd-kpi-foot">
        {ready ? <><span className="hd-sub">{sub}</span><Delta value={delta} /></> : <Skeleton w="60%" h={10} />}
      </div>
    </Tag>
  )
}

// ---- main activity chart -------------------------------------------
const fmtDay = (key) => {
  const d = new Date(`${key}T12:00:00`)
  return Number.isNaN(d.getTime()) ? key : d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })
}

function ChartTip({ active, payload, label }) {
  if (!active || !payload?.length) return null
  const seen = new Set()
  const rows = payload.filter((p) => p.name && !seen.has(p.dataKey) && seen.add(p.dataKey))
  return (
    <div className="hd-tip">
      <div className="hd-tip-title">{label}</div>
      {rows.map((p) => (
        <div key={p.dataKey} className="hd-tip-row"><i style={{ background: p.color || p.stroke }} />{p.name}<b>{nf.format(p.value)}</b></div>
      ))}
    </div>
  )
}

const cleanId = (s) => s.replace(/[^a-zA-Z0-9]/g, '')

// Soft fade from the line colour down to transparent (the area under the curve).
function AreaGradient({ id, color, top }) {
  return (
    <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stopColor={color} stopOpacity={top} />
      <stop offset="100%" stopColor={color} stopOpacity={0} />
    </linearGradient>
  )
}

// Small glowing dots (only on short ranges) and a halo on the latest point.
function makeDot(color, total, showAll) {
  return function dot({ cx, cy, index }) {
    if (cx == null || cy == null) return null
    if (index === total - 1) {
      return (
        <g key={`d${index}`}>
          <circle className="hd-halo" cx={cx} cy={cy} r={10} fill={color} opacity={0.22} />
          <circle cx={cx} cy={cy} r={4.6} strokeWidth={2.2} style={{ fill: 'var(--hd-dotcore)', stroke: color }} />
        </g>
      )
    }
    if (!showAll) return null
    return <circle key={`d${index}`} cx={cx} cy={cy} r={3} strokeWidth={1.8} style={{ fill: 'var(--hd-dotcore)', stroke: color }} />
  }
}

// Draws for the first ~1.5 s after the page opens, then stays still so that
// switching date ranges does not replay the animation.
function useIntroAnimation() {
  const reduced = useReducedMotion()
  const [intro, setIntro] = useState(true)
  useEffect(() => { const t = setTimeout(() => setIntro(false), 1500); return () => clearTimeout(t) }, [])
  return intro && !reduced
}

// ---- main activity chart (several lines, one gradient-filled lead) ----
export function ActivityChart({ series, loading, theme }) {
  const showAnim = useIntroAnimation()
  const colors = PALETTE[theme]
  const uid = cleanId(useId())
  const [off, setOff] = useState(() => new Set())

  // Only series that actually have data in this range get a line.
  const live = useMemo(() => series.filter((s) => s.points.some((p) => p.value > 0)), [series])
  const active = live.filter((s) => !off.has(s.key))

  const rows = useMemo(() => {
    if (!live.length) return []
    return live[0].points.map((p, i) => {
      const row = { label: fmtDay(p.key) }
      live.forEach((s) => { row[s.key] = s.points[i].value })
      return row
    })
  }, [live])

  if (loading) return <Skeleton h={250} style={{ borderRadius: 12 }} />
  if (!live.length) return <EmptyNote>No recorded activity in this period yet. Lines appear here as soon as patients are registered, appointments booked or tests requested.</EmptyNote>

  const toggle = (key) => setOff((prev) => { const n = new Set(prev); n.has(key) ? n.delete(key) : n.add(key); return n })
  const showAllDots = rows.length <= 14

  return (
    <>
      <div className="hd-chips" role="group" aria-label="Chart lines">
        {live.map((s) => (
          <button key={s.key} type="button" className={`hd-chip ${off.has(s.key) ? 'off' : ''}`} aria-pressed={!off.has(s.key)} onClick={() => toggle(s.key)}>
            <i style={{ background: colors[s.color] }} />{s.label}
          </button>
        ))}
      </div>
      <div className="hd-chart" role="img" aria-label={`Daily counts of ${active.map((s) => s.label).join(', ')}`}>
        <ResponsiveContainer width="100%" height="100%">
          <ComposedChart data={rows} margin={{ top: 10, right: 12, bottom: 0, left: -18 }}>
            <defs>
              {active.map((s, i) => <AreaGradient key={s.key} id={`${uid}-${s.key}`} color={colors[s.color]} top={i === 0 ? 0.36 : 0.12} />)}
            </defs>
            <CartesianGrid stroke={colors.grid} strokeDasharray="2 6" vertical={false} />
            <XAxis dataKey="label" tick={{ fill: colors.axis, fontSize: 11 }} tickLine={false} axisLine={false} interval="preserveStartEnd" minTickGap={28} />
            <YAxis tick={{ fill: colors.axis, fontSize: 11 }} tickLine={false} axisLine={false} allowDecimals={false} width={44} />
            <Tooltip content={<ChartTip />} cursor={{ stroke: colors.axis, strokeOpacity: 0.3 }} />
            {active.map((s) => (
              <Area key={`a-${s.key}`} type="monotone" dataKey={s.key} name={s.label} stroke="none" fill={`url(#${uid}-${s.key})`}
                tooltipType="none" activeDot={false} isAnimationActive={showAnim} animationDuration={1300} animationEasing="ease-out" />
            ))}
            {active.map((s) => (
              <Line key={s.key} className={`hd-glowline hd-glow-${s.color}`} type="monotone" dataKey={s.key} name={s.label} stroke={colors[s.color]} strokeWidth={2.4}
                dot={makeDot(colors[s.color], rows.length, showAllDots)} activeDot={{ r: 5.5 }}
                isAnimationActive={showAnim} animationDuration={1300} animationEasing="ease-out" />
            ))}
          </ComposedChart>
        </ResponsiveContainer>
      </div>
    </>
  )
}

// ---- patient growth (one smooth curve: running total of registered patients) ----
export function GrowthChart({ points, loading, theme, name = 'Total patients', tone = 'cyan', emptyText, summary = 'Total registered patients' }) {
  const showAnim = useIntroAnimation()
  const colors = PALETTE[theme]
  const uid = cleanId(useId())
  const rows = useMemo(() => (points || []).map((p) => ({ label: fmtDay(p.key), total: p.value })), [points])

  if (loading) return <Skeleton h={220} style={{ borderRadius: 12 }} />
  if (rows.length < 2 || rows.every((r) => r.total === 0)) {
    return <EmptyNote>{emptyText || 'No registered patients yet. This curve starts as soon as the first patient is registered.'}</EmptyNote>
  }
  const color = colors[tone]
  return (
    <div className="hd-chart short" role="img" aria-label={`${summary} over the last ${rows.length} days, now ${rows[rows.length - 1].total}`}>
      <ResponsiveContainer width="100%" height="100%">
        <ComposedChart data={rows} margin={{ top: 10, right: 12, bottom: 0, left: -18 }}>
          <defs><AreaGradient id={`${uid}-g`} color={color} top={0.4} /></defs>
          <CartesianGrid stroke={colors.grid} strokeDasharray="2 6" vertical={false} />
          <XAxis dataKey="label" tick={{ fill: colors.axis, fontSize: 11 }} tickLine={false} axisLine={false} interval="preserveStartEnd" minTickGap={28} />
          <YAxis tick={{ fill: colors.axis, fontSize: 11 }} tickLine={false} axisLine={false} allowDecimals={false} width={44}
            domain={[(min) => Math.max(0, Math.floor(min) - 2), (max) => Math.ceil(max) + 2]} />
          <Tooltip content={<ChartTip />} cursor={{ stroke: colors.axis, strokeOpacity: 0.3 }} />
          <Area type="monotone" dataKey="total" name={name} stroke="none" fill={`url(#${uid}-g)`} tooltipType="none" activeDot={false}
            isAnimationActive={showAnim} animationDuration={1300} animationEasing="ease-out" />
          <Line className={`hd-glowline hd-glow-${tone}`} type="monotone" dataKey="total" name={name} stroke={color} strokeWidth={2.6}
            dot={makeDot(color, rows.length, rows.length <= 14)} activeDot={{ r: 5.5 }}
            isAnimationActive={showAnim} animationDuration={1300} animationEasing="ease-out" />
        </ComposedChart>
      </ResponsiveContainer>
    </div>
  )
}
