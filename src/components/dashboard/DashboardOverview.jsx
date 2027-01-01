import { useState } from 'react'
import { useHospitalDashboard, weekOverWeek } from './hospital/useHospitalDashboard'
import {
  KpiCard, GlowBars, Ring, Sparkline, Skeleton, EmptyNote, ActivityChart, GrowthChart,
  useThemeMode, PALETTE, money, nf, AnimatedNumber,
} from './hospital/widgets'
import { formatWeekdayDate, formatTime, relativeShort, relativeTime } from '../../lib/datetime'
import { ROLE_LABELS } from '../../lib/permissions'
import AnatomyCentre from './anatomy/AnatomyCentre'

// =====================================================================
// GOODIE-MEDHUB — Hospital command centre (MediCore direction, 4B-2)
//
// Layout:
//   header (greeting, identity, date/time, status)
//   → hospital pulse + KPI ribbon (real data only)
//   → anatomy centre (illustrative hologram, real early-warning alerts
//     on the thorax only)
//   → patient flow → activity chart + appointments → growth + census
//   → critical alerts + emergency queue
//   → bed occupancy + hospital analytics
//   → laboratory / pharmacy / finance / recent activity
//
// Every section is shown only if the signed-in role may see it, and
// every figure comes from useHospitalDashboard (real records only).
// Data rules: no fabricated hospital information, no fake live
// indicators, no demo arrays. Derived views (emergency queue, MAR
// overdue doses) are labelled as derived in the interface itself.
// =====================================================================

const RANGES = [
  { days: 7, label: '7D' },
  { days: 30, label: '30D' },
  { days: 90, label: '90D' },
]

const last = (series, n) => (series || []).slice(-n)

// "Good morning, Nurse Goodnews" — time of day follows the hospital's own timezone.
const ROLE_TITLES = { doctor: 'Dr.', nurse: 'Nurse', pharmacist: 'Pharmacist' }
const TITLE_WORDS = /^(dr|doctor|nurse|pharm|pharmacist|mr|mrs|ms|miss)\.?$/i

function greetingFor(profile, tz) {
  let hour = new Date().getHours()
  try {
    const h = parseInt(new Intl.DateTimeFormat('en-GB', { hour: 'numeric', hourCycle: 'h23', timeZone: tz || undefined }).format(new Date()), 10)
    if (Number.isFinite(h)) hour = h
  } catch { /* unknown timezone: fall back to the device clock */ }
  const part = hour >= 5 && hour < 12 ? 'Good morning' : hour >= 12 && hour < 17 ? 'Good afternoon' : 'Good evening'
  const words = String(profile?.full_name || '').trim().split(/\s+/).filter(Boolean)
  const name = words.find((w) => !TITLE_WORDS.test(w)) || ''
  const title = ROLE_TITLES[profile?.role] || ''
  const who = [title, name].filter(Boolean).join(' ')
  return who ? `${part}, ${who}` : part
}

function Atmosphere() {
  // Decorative only: very faint orbital linework behind the content.
  return (
    <div className="hd-atmo" aria-hidden="true">
      <svg viewBox="0 0 1200 800" preserveAspectRatio="xMidYMid slice">
        <g fill="none" stroke="currentColor" strokeWidth="1">
          <ellipse cx="980" cy="120" rx="360" ry="150" transform="rotate(-18 980 120)" />
          <ellipse cx="980" cy="120" rx="250" ry="95" transform="rotate(-18 980 120)" />
          <path d="M-40 640 C 220 520, 420 760, 700 640 S 1100 560, 1260 650" />
          <path d="M-40 690 C 240 580, 440 800, 720 690 S 1100 610, 1260 700" />
        </g>
        <g fill="currentColor">
          <circle cx="980" cy="120" r="3" /><circle cx="760" cy="196" r="2.5" /><circle cx="1180" cy="60" r="2.5" />
        </g>
      </svg>
    </div>
  )
}

function Panel({ title, sub, right, children, className = '', index = 0 }) {
  return (
    <section className={`hd-card hd-panel hd-in ${className}`} style={{ '--i': index }}>
      <header className="hd-panel-head">
        <div><h3>{title}</h3>{sub ? <p>{sub}</p> : null}</div>
        {right}
      </header>
      {children}
    </section>
  )
}

const ALERT_TONES = { critical: 'red', warning: 'amber', informational: 'blue' }
const PRIORITY_TONES = { Emergency: 'red', Urgent: 'amber', Normal: 'blue' }
const URGENCY_TONES = { Emergency: 'red', Urgent: 'amber', Routine: 'blue' }

// Operational shortcuts the role may actually open. Navigation goes
// through the gm:navigate event handled by Dashboard.jsx (same tab
// state, same role + plan gating as the sidebar menu).
const SHORTCUTS = [
  { key: 'patients', label: 'Patients', tone: 'blue', needs: 'patients' },
  { key: 'appointments', label: 'Appointments', tone: 'cyan', needs: 'appointments' },
  { key: 'reception', label: 'Reception queue', tone: 'amber', needs: 'patients' },
  { key: 'billing', label: 'Billing', tone: 'green', needs: 'finance' },
  { key: 'laboratory', label: 'Laboratory', tone: 'pink', needs: 'lab' },
  { key: 'pharmacy', label: 'Pharmacy', tone: 'purple', needs: 'pharmacy' },
  { key: 'admissions', label: 'Admissions', tone: 'cyan', needs: 'beds' },
  { key: 'nursing', label: 'Nursing / Triage', tone: 'amber', needs: 'triage' },
]

export default function DashboardOverview({ hospital, profile }) {
  const theme = useThemeMode()
  const c = PALETTE[theme]
  const [range, setRange] = useState(30)
  const [stage, setStage] = useState(null)
  const { access, data: d, loading, isOnline, pendingSync, tz } = useHospitalDashboard(hospital, profile)
  const ready = !loading

  // ---- chart series (only the areas this role may see) ----
  const chartSeries = [
    access.patients && { key: 'registrations', label: 'Registrations', color: 'cyan', points: last(d.registrationSeries, range) },
    access.appointments && { key: 'appointments', label: 'Appointments', color: 'blue', points: last(d.apptSeries, range) },
    access.triage && { key: 'triage', label: 'Triage records', color: 'purple', points: last(d.triageSeries, range) },
    access.lab && { key: 'lab', label: 'Lab requests', color: 'pink', points: last(d.labSeries, range) },
    access.beds && { key: 'admissions', label: 'Admissions', color: 'amber', points: last(d.admissionSeries, range) },
  ].filter(Boolean)

  // ---- patient flow stages (counts of what the app actually records) ----
  const flow = [
    access.patients && { key: 'registered', label: 'Registered today', n: d.registeredToday, tone: 'blue' },
    access.patients && { key: 'waiting', label: 'Waiting', n: d.waitingList.length, tone: 'amber', list: d.waitingList.map((p) => ({ id: p.id, name: p.full_name, meta: p.hospital_number, at: p.queue_updated_at })) },
    access.patients && { key: 'consult', label: 'In consultation', n: d.consultList.length, tone: 'cyan', list: d.consultList.map((p) => ({ id: p.id, name: p.full_name, meta: p.hospital_number, at: p.queue_updated_at })) },
    access.lab && { key: 'lab', label: 'Lab tests pending', n: d.labPending, tone: 'pink' },
    access.beds && access.patients && { key: 'admitted', label: 'Admitted now', n: d.admittedCount, tone: 'purple', list: d.admittedList.map((a) => ({ id: a.id, name: a.name, meta: a.ward, at: a.at })) },
    access.patients && { key: 'closed', label: 'Visit closed today', n: d.queueDischargedToday.length, tone: 'green', list: d.queueDischargedToday.map((p) => ({ id: p.id, name: p.full_name, meta: p.hospital_number, at: p.queue_updated_at })) },
  ].filter(Boolean)
  const openStage = flow.find((s) => s.key === stage)
  const newInRange = last(d.registrationSeries, range).reduce((sum, pt) => sum + pt.value, 0)

  const showPulse = access.patients || access.triage || access.appointments || access.beds
  const hasAnything = showPulse || access.lab || access.pharmacy || access.finance

  // Operational shortcuts this role may open (needs → access flag)
  const shortcuts = SHORTCUTS.filter((s) => access[s.needs])

  return (
    <div className="hd-root">
      <Atmosphere />

      {/* ---------- header ---------- */}
      <header className="hd-head hd-in" style={{ '--i': 0 }}>
        <div className="hd-head-id">
          <h1>{greetingFor(profile, tz)}</h1>
          <p className="hd-hosp-line">
            <span className="hd-hosp-name">{hospital?.name || 'Hospital overview'}</span>
            {hospital?.name ? <span className="hd-hosp-sep" aria-hidden="true">·</span> : null}
            <span>Hospital overview · {formatWeekdayDate(new Date().toISOString(), tz)}</span>
          </p>
        </div>
        <div className="hd-head-side">
          {profile?.role && (
            <span className="hd-role-chip" title="Signed-in role">{ROLE_LABELS[profile.role] || profile.role}</span>
          )}
          <span className="hd-clock" title={`Hospital time (${tz})`}>{formatTime(new Date().toISOString(), tz)}</span>
          <div className={`hd-status ${isOnline ? 'on' : 'off'}`} role="status">
            <i />{isOnline ? 'Live' : 'Offline · showing saved data'}
            {pendingSync > 0 ? <span> · {pendingSync} change{pendingSync === 1 ? '' : 's'} waiting to sync</span> : null}
          </div>
        </div>
      </header>

      {!hasAnything && (
        <EmptyNote>Your role does not include any overview widgets. Use the menu to open the modules you work in.</EmptyNote>
      )}

      {/* ---------- pulse panel + KPI ribbon ---------- */}
      {(showPulse || access.lab || access.pharmacy) && (
        <div className="hd-top">
          {showPulse && (
            <Panel title="Hospital pulse" sub="Last 14 days" className="hd-pulse" index={1}>
              <div className="hd-pulse-grid">
                {access.patients && (
                  <div className="hd-sub-card">
                    <GlowBars data={last(d.registrationSeries, 14)} color={c.amber} label="New patient registrations, last 14 days" />
                    <span className="hd-label">New registrations</span>
                    <strong>{ready ? <AnimatedNumber value={d.registeredToday} ready={ready} /> : <Skeleton w={40} h={20} />}<small> today</small></strong>
                  </div>
                )}
                {access.triage ? (
                  <div className="hd-sub-card">
                    <GlowBars data={last(d.triageSeries, 14)} color={c.green} label="Triage records, last 14 days" />
                    <span className="hd-label">Triage records</span>
                    <strong>{ready ? <AnimatedNumber value={d.triageToday} ready={ready} /> : <Skeleton w={40} h={20} />}<small> today</small></strong>
                  </div>
                ) : access.appointments ? (
                  <div className="hd-sub-card">
                    <GlowBars data={last(d.apptSeries, 14)} color={c.cyan} label="Appointments, last 14 days" />
                    <span className="hd-label">Appointments</span>
                    <strong>{ready ? <AnimatedNumber value={d.apptToday} ready={ready} /> : <Skeleton w={40} h={20} />}<small> today</small></strong>
                  </div>
                ) : null}
                {access.beds && (
                  <div className="hd-sub-card hd-bed">
                    <Ring pct={ready ? d.occupancyPct : null} colorA={c.cyan} colorB={c.purple}>
                      {ready && d.occupancyPct !== null ? <b>{d.occupancyPct}%</b> : <b>—</b>}
                      <span>occupied</span>
                    </Ring>
                    <span className="hd-label">Bed occupancy</span>
                    {ready ? (
                      d.bedsTotal > 0
                        ? <small className="hd-bed-line">{d.bedsOccupied} of {d.bedsTotal} beds · {d.bedsAvailable} free{d.bedsCleaning ? ` · ${d.bedsCleaning} cleaning` : ''}</small>
                        : <small className="hd-bed-line">No beds set up yet</small>
                    ) : <Skeleton w="70%" h={10} />}
                  </div>
                )}
              </div>
            </Panel>
          )}

          <div className="hd-kpis">
            {access.patients && <KpiCard index={2} label="Total patients" ready={ready} value={d.totalPatients} tone="blue" sub={`${d.registeredToday} registered today${d.ancCount ? ` · ${d.ancCount} ANC` : ''}`} spark={last(d.registrationSeries, 14)} sparkColor={c.blue} delta={weekOverWeek(d.registrationSeries)} onClick={() => setStage(null)} />}
            {access.patients && <KpiCard index={3} label="Waiting" ready={ready} value={d.waitingList.length} tone="amber" sub="in the queue" onClick={() => setStage('waiting')} />}
            {access.patients && <KpiCard index={4} label="In consultation" ready={ready} value={d.consultList.length} tone="cyan" sub="with a clinician" onClick={() => setStage('consult')} />}
            {access.appointments && <KpiCard index={5} label="Appointments today" ready={ready} value={d.apptToday} tone="blue" sub={d.apptCompletionToday !== null ? `${d.apptScheduledToday} scheduled · ${d.apptCompletionToday}% completed` : `${d.apptScheduledToday} scheduled · ${d.apptCompletedToday} done`} spark={last(d.apptSeries, 14)} sparkColor={c.cyan} delta={weekOverWeek(d.apptSeries)} />}
            {access.beds && <KpiCard index={6} label="Bed occupancy" ready={ready} value={d.occupancyPct === null ? null : d.occupancyPct} format={(v) => (v === null || v === undefined ? '—' : `${v}%`)} tone="purple" sub={d.bedsTotal > 0 ? `${d.bedsOccupied} of ${d.bedsTotal} beds occupied` : 'no beds configured'} />}
            {access.finance && <KpiCard index={7} label="Revenue today" ready={ready} value={d.revenueToday} format={money} tone="green" sub={`${d.invoicesToday} invoice${d.invoicesToday === 1 ? '' : 's'} raised today`} spark={last(d.revenueSeries, 14)} sparkColor={c.green} />}
            {access.finance && <KpiCard index={8} label="Outstanding" ready={ready} value={d.outstanding} format={money} tone="red" sub={`${d.outstandingCount} invoice${d.outstandingCount === 1 ? '' : 's'} with a balance`} />}
            {access.lab && <KpiCard index={9} label="Lab tests pending" ready={ready} value={d.labPending} tone="pink" sub={`${d.lab.processing} processing`} spark={last(d.labSeries, 14)} sparkColor={c.pink} />}
            {access.pharmacy && <KpiCard index={10} label="Stock alerts" ready={ready} value={d.stockAlerts} tone="amber" sub={`${d.stockOut} out · ${d.stockLow} low`} />}
          </div>
        </div>
      )}

      {/* ---------- anatomy centre (hero) ---------- */}
      {(access.alerts || access.triage || access.patients) && (
        <AnatomyCentre thoraxAlertCount={ready ? d.thoraxAlertsCount : 0} ready={ready} />
      )}

      {/* ---------- patient flow ---------- */}
      {flow.length > 0 && (
        <Panel title="Patient flow" sub="Counts from the queue, laboratory and admissions. Patients do not all follow the same path." className="hd-flowwrap" index={8}>
          <ol className="hd-flow">
            {flow.map((s, i) => {
              const clickable = !!s.list
              return (
                <li key={s.key} className={`hd-stage ${stage === s.key ? 'sel' : ''}`} data-tone={s.tone}>
                  <button type="button" disabled={!clickable} aria-pressed={stage === s.key} onClick={() => setStage(stage === s.key ? null : s.key)}>
                    <span className="hd-stage-n">{ready ? <AnimatedNumber value={s.n} ready={ready} /> : <Skeleton w={28} h={22} />}</span>
                    <span className="hd-stage-l">{s.label}</span>
                  </button>
                  {i < flow.length - 1 && <span className="hd-stage-link" aria-hidden="true" />}
                </li>
              )
            })}
          </ol>
          {openStage && (
            <div className="hd-stagelist" role="region" aria-label={`${openStage.label} patients`}>
              {openStage.list.length === 0 ? <EmptyNote>No patients in this stage right now.</EmptyNote> : openStage.list.slice(0, 8).map((p) => (
                <div key={p.id} className="hd-row"><span className="hd-row-main">{p.name || 'Unnamed patient'}</span><span className="hd-row-meta">{p.meta || ''}</span><span className="hd-row-time">{p.at ? relativeShort(p.at) : ''}</span></div>
              ))}
              {openStage.list.length > 8 && <div className="hd-more">+ {openStage.list.length - 8} more — open Reception for the full queue</div>}
            </div>
          )}
        </Panel>
      )}

      {/* ---------- chart + appointments ---------- */}
      {(chartSeries.length > 0 || access.appointments) && (
        <div className="hd-mid">
          {chartSeries.length > 0 && (
            <Panel title="Hospital activity" sub="Daily counts · tap a chip to show or hide a line" index={9}
              right={
                <div className="hd-seg" role="group" aria-label="Date range">
                  {RANGES.map((r) => (
                    <button key={r.days} type="button" aria-pressed={range === r.days} className={range === r.days ? 'on' : ''} onClick={() => setRange(r.days)}>{r.label}</button>
                  ))}
                </div>
              }>
              <ActivityChart series={chartSeries} loading={!ready} theme={theme} />
            </Panel>
          )}

          {access.appointments && (
            <Panel title="Appointments" sub="Next scheduled visits" index={10}>
              <div className="hd-apt-sum">
                <span><b>{ready ? d.apptScheduledToday : '–'}</b> scheduled</span>
                <span><b>{ready ? d.apptCompletedToday : '–'}</b> completed</span>
                <span><b>{ready ? d.apptCancelledToday : '–'}</b> cancelled</span>
              </div>
              {!ready ? <Skeleton h={120} /> : d.apptUpcoming.length === 0 ? (
                <EmptyNote>No upcoming scheduled appointments.</EmptyNote>
              ) : (
                <ul className="hd-timeline">
                  {d.apptUpcoming.map((a) => (
                    <li key={a.id}>
                      <time>{formatTime(a.appointment_time, tz)}</time>
                      <div><strong>{a.patient_name}</strong><small>{a.doctor_name || 'No doctor assigned'}</small></div>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
          )}
        </div>
      )}

      {/* ---------- patient growth + census ---------- */}
      {(access.patients || access.beds) && (
        <div className="hd-duo">
          {access.patients && (
            <Panel title="Patient growth" index={11}
              sub={ready ? `${nf.format(d.totalPatients)} registered in total · ${newInRange > 0 ? `+${nf.format(newInRange)}` : 'no new patients'} in the last ${range} days` : 'Total registered patients over time'}>
              <GrowthChart points={last(d.growthSeries, range)} loading={!ready} theme={theme} />
            </Panel>
          )}
          {access.beds && (
            <Panel title="Patient census" index={12}
              sub={ready ? `${nf.format(d.admittedCount)} admitted right now · patients in hospital at the end of each day` : 'Admitted patients per day'}>
              <GrowthChart points={last(d.censusSeries, range)} loading={!ready} theme={theme} tone="blue" name="Patients admitted" summary="Admitted patients"
                emptyText="No admissions recorded in this period. The census curve fills in as patients are admitted and discharged." />
            </Panel>
          )}
        </div>
      )}

      {/* ---------- critical alerts + emergency queue ---------- */}
      {(access.alerts || access.beds || access.patients) && (
        <div className="hd-duo hd-duo-alerts">
          {access.alerts && (
            <Panel title="Critical alerts" sub="Early-warning system · configured vital limits" index={13}
              right={ready && (d.liveAlertsCritical > 0) ? (
                <span className="hd-alert-pill crit" role="status">{d.liveAlertsCritical} critical</span>
              ) : null}>
              {!ready ? <Skeleton h={150} /> : (
                <>
                  {d.liveAlerts.length === 0 ? (
                    <EmptyNote>No active early-warning alerts. Alerts appear here when a saved vital crosses a limit configured in Nursing.</EmptyNote>
                  ) : (
                    <ul className="hd-alerts">
                      {d.liveAlerts.map((a) => (
                        <li key={a.id} data-tone={ALERT_TONES[a.severity] || 'blue'}>
                          <span className="hd-alert-sev">{a.severity}</span>
                          <div className="hd-alert-body">
                            <strong>{a.patientName}</strong>
                            <span>{a.reason}</span>
                          </div>
                          <time>{a.at ? relativeShort(a.at) : ''}</time>
                        </li>
                      ))}
                    </ul>
                  )}
                  {d.marOverdueCount > 0 && (
                    <div className="hd-mar-note">
                      <strong>{d.marOverdueCount} overdue dose{d.marOverdueCount === 1 ? '' : 's'} on the medication record (MAR)</strong>
                      <ul>
                        {d.marOverdue.map((o) => (
                          <li key={o.id}><span>{o.patientName} · {o.drug}</span><b>due {formatTime(o.due, tz)}</b></li>
                        ))}
                      </ul>
                      <small>Derived from the MAR chart — a recorded schedule signal, not a live alert feed.</small>
                    </div>
                  )}
                </>
              )}
            </Panel>
          )}

          {(access.beds || access.patients) && (
            <Panel title="Emergency queue" sub="Derived from admission requests and the reception waiting list" index={14}>
              {!ready ? <Skeleton h={150} /> : (
                <>
                  <p className="hd-derive-note">
                    This hospital system does not include a separate emergency-management module — the list below is assembled from existing records, not a live triage feed.
                  </p>
                  <div className="hd-queue-seg" role="group" aria-label="Queue source">
                    <span>Admission requests</span>
                    {d.admissionQueue.length === 0 ? <EmptyNote>No pending admission requests.</EmptyNote> : (
                      <ul className="hd-queue">
                        {d.admissionQueue.map((r) => (
                          <li key={r.id} data-tone={PRIORITY_TONES[r.priority] || 'blue'}>
                            <span className="hd-q-pri">{r.priority}</span>
                            <div className="hd-alert-body">
                              <strong>{r.patientName}</strong>
                              <span>{r.reason || 'No reason recorded'}{r.ward ? ` · ${r.ward}` : ''}</span>
                            </div>
                            <time>{r.at ? relativeShort(r.at) : ''}</time>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                  <div className="hd-queue-seg">
                    <span>Waiting · triage urgency</span>
                    {d.waitingWithUrgency.length === 0 ? <EmptyNote>The reception queue is empty.</EmptyNote> : (
                      <ul className="hd-queue">
                        {d.waitingWithUrgency.map((p) => (
                          <li key={p.id} data-tone={p.urgency ? (URGENCY_TONES[p.urgency] || 'blue') : 'mute'}>
                            <span className="hd-q-pri">{p.urgency || '—'}</span>
                            <div className="hd-alert-body">
                              <strong>{p.name}</strong>
                              <span>{p.meta || ''}</span>
                            </div>
                            <time>{p.at ? relativeShort(p.at) : ''}</time>
                          </li>
                        ))}
                      </ul>
                    )}
                    <small className="hd-queue-foot">Urgency comes from the latest triage record — “—” means no triage has recorded one yet.</small>
                  </div>
                </>
              )}
            </Panel>
          )}
        </div>
      )}

      {/* ---------- bed occupancy + hospital analytics ---------- */}
      {(access.beds || access.activity || access.finance) && (
        <div className="hd-duo hd-duo-ops">
          {access.beds && (
            <Panel title="Bed occupancy" sub="Live bed board" index={15}>
              {!ready ? <Skeleton h={140} /> : d.bedsTotal === 0 ? (
                <EmptyNote>No beds have been set up yet. Bed management lives in the IPD module.</EmptyNote>
              ) : (
                <>
                  <div className="hd-bedflex">
                    <Ring pct={d.occupancyPct} colorA={c.cyan} colorB={c.purple}>
                      <b>{d.occupancyPct}%</b><span>occupied</span>
                    </Ring>
                    <ul className="hd-bedstats">
                      <li data-tone="purple"><span>Occupied</span><b>{nf.format(d.bedsOccupied)}</b></li>
                      <li data-tone="green"><span>Available</span><b>{nf.format(d.bedsAvailable)}</b></li>
                      <li data-tone="amber"><span>Cleaning</span><b>{nf.format(d.bedsCleaning)}</b></li>
                      {d.bedsReserved > 0 && <li data-tone="blue"><span>Reserved</span><b>{nf.format(d.bedsReserved)}</b></li>}
                    </ul>
                  </div>
                  {d.admittedList.length > 0 && (
                    <div className="hd-bedwho">
                      <span className="hd-label">Admitted right now</span>
                      <div className="hd-row"><span className="hd-row-main">{d.admittedList[0].name}</span><span className="hd-row-meta">{d.admittedList[0].ward || ''}</span><span className="hd-row-time">{d.admittedList[0].at ? relativeShort(d.admittedList[0].at) : ''}</span></div>
                      {d.admittedCount > 1 && <div className="hd-more">+ {nf.format(d.admittedCount - 1)} more inpatient{d.admittedCount - 1 === 1 ? '' : 's'} — open IPD for the full list</div>}
                      <p className="hd-foot">{nf.format(d.dischargedToday)} discharged today · {nf.format(d.pendingAdmissionRequests)} admission request{d.pendingAdmissionRequests === 1 ? '' : 's'} pending</p>
                    </div>
                  )}
                </>
              )}
            </Panel>
          )}

          {(access.activity || access.finance) && (
            <Panel title="Hospital analytics" sub="Operations and workload" index={16}>
              {!ready ? <Skeleton h={140} /> : (
                <>
                  {access.finance && (
                    <div className="hd-finweek">
                      <div>
                        <span className="hd-label">Revenue this week</span>
                        <strong><AnimatedNumber value={d.revenueThisWeek} ready={ready} format={money} /></strong>
                      </div>
                      <div className="hd-finwk-sub">
                        <span>Previous week {money(d.revenuePrevWeek)}</span>
                        {d.revenuePrevWeek > 0 && (
                          <span className={`hd-delta ${d.revenueThisWeek >= d.revenuePrevWeek ? 'up' : 'down'}`}>
                            {d.revenueThisWeek >= d.revenuePrevWeek ? '+' : '−'}{Math.abs(Math.round(((d.revenueThisWeek - d.revenuePrevWeek) / d.revenuePrevWeek) * 100))}%
                          </span>
                        )}
                      </div>
                    </div>
                  )}
                  {access.activity && (
                    d.activityByRole.length === 0 ? (
                      <EmptyNote>No audited activity in the last 7 days.</EmptyNote>
                    ) : (
                      <>
                        <span className="hd-label">Audited actions by role · last 7 days</span>
                        <ul className="hd-meter hd-roles">
                          {d.activityByRole.map((r) => {
                            const max = Math.max(...d.activityByRole.map((x) => x.n))
                            return (
                              <li key={r.role} data-tone="cyan">
                                <span>{ROLE_LABELS[r.role] || r.role}</span>
                                <i><u style={{ width: `${(r.n / max) * 100}%` }} /></i>
                                <b>{nf.format(r.n)}</b>
                              </li>
                            )
                          })}
                        </ul>
                      </>
                    )
                  )}
                </>
              )}
            </Panel>
          )}
        </div>
      )}

      {/* ---------- operational shortcuts (every role sees its own) ---------- */}
      {ready && shortcuts.length > 0 && (
        <div className="hd-shortcut-strip hd-in" style={{ '--i': 17 }} role="navigation" aria-label="Operational shortcuts">
          <span className="hd-label">Operational shortcuts</span>
          <div className="hd-shortcuts">
            {shortcuts.map((s) => (
              <button
                key={s.key}
                type="button"
                data-tone={s.tone}
                onClick={() => window.dispatchEvent(new CustomEvent('gm:navigate', { detail: { tab: s.key } }))}
              >
                {s.label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* ---------- operational panels ---------- */}
      {(access.lab || access.pharmacy || access.finance || access.activity) && (
        <div className="hd-bottom">
          {access.lab && (
            <Panel title="Laboratory" sub="Investigation pipeline" index={11}>
              {!ready ? <Skeleton h={110} /> : (
                <ul className="hd-meter">
                  {[['Ordered', d.lab.ordered, 'amber'], ['Sample collected', d.lab.sample_collected, 'cyan'], ['Processing', d.lab.processing, 'purple'], ['Completed', d.lab.completed, 'green']].map(([l, n, t]) => {
                    const max = Math.max(1, d.lab.ordered + d.lab.sample_collected + d.lab.processing + d.lab.completed)
                    return <li key={l} data-tone={t}><span>{l}</span><i><u style={{ width: `${(n / max) * 100}%` }} /></i><b>{nf.format(n)}</b></li>
                  })}
                </ul>
              )}
              {ready && <p className="hd-foot">{d.labCompletedToday} result{d.labCompletedToday === 1 ? '' : 's'} completed today</p>}
            </Panel>
          )}

          {access.pharmacy && (
            <Panel title="Pharmacy stock" sub="From the inventory register" index={12}>
              {!ready ? <Skeleton h={110} /> : d.stockTotal === 0 ? <EmptyNote>No stock items recorded yet.</EmptyNote> : (
                <>
                  <div className="hd-chipline">
                    <span data-tone="red"><b>{d.stockOut}</b> out of stock</span>
                    <span data-tone="amber"><b>{d.stockLow}</b> low</span>
                    <span data-tone="amber"><b>{d.stockExpiring}</b> expiring ≤30d</span>
                    <span data-tone="red"><b>{d.stockExpired}</b> expired</span>
                  </div>
                  {d.stockWatch.length === 0 ? <EmptyNote>Nothing is below its reorder level.</EmptyNote> : (
                    <ul className="hd-list">
                      {d.stockWatch.map((i) => <li key={i.id}><span>{i.name}</span><b className={i.qty <= 0 ? 'bad' : ''}>{i.qty} / {i.reorder}</b></li>)}
                    </ul>
                  )}
                </>
              )}
            </Panel>
          )}

          {access.finance && (
            <Panel title="Finance" sub="Billing and collections" index={13}>
              {!ready ? <Skeleton h={110} /> : (
                <>
                  <div className="hd-fin">
                    <div><span className="hd-label">Collected today</span><strong><AnimatedNumber value={d.revenueToday} ready={ready} format={money} /></strong></div>
                    <Sparkline data={last(d.revenueSeries, 14)} color={c.green} width={110} height={34} />
                  </div>
                  <ul className="hd-list">
                    <li><span>Outstanding balance</span><b>{money(d.outstanding)}</b></li>
                    <li><span>Invoices with a balance</span><b>{nf.format(d.outstandingCount)}</b></li>
                    <li><span>Invoices raised today</span><b>{nf.format(d.invoicesToday)}</b></li>
                  </ul>
                </>
              )}
            </Panel>
          )}

          {access.activity && (
            <Panel title="Recent activity" sub="From the audit trail" index={14} className="hd-wideact">
              {!ready ? <Skeleton h={110} /> : d.activity.length === 0 ? <EmptyNote>No audited activity yet.</EmptyNote> : (
                <ul className="hd-feed">
                  {d.activity.map((e) => (
                    <li key={e.id}>
                      <i />
                      <div><span>{e.summary || e.action}</span><small>{e.actor_name || 'System'}{e.actor_role ? ` · ${e.actor_role}` : ''}</small></div>
                      <time>{relativeTime(e.created_at)}</time>
                    </li>
                  ))}
                </ul>
              )}
            </Panel>
          )}
        </div>
      )}
    </div>
  )
}
