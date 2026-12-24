// Hall mode: the Today page, from the hall hub. How many SOS are waiting,
// how many people are in centers, and what is still waiting to upload.

import type { EvacuationCenter, MenuKey } from '../types/dashboard'
import type { HallSummary } from '../lib/useHallSummary'
import { HallRescuerRequests } from '../components/HallRescuerRequests'
import { Icon } from '../components/Icon'
import '../components/TodayTasks.css'

function ago(ms: number | null) {
  if (!ms) return 'never'
  const m = Math.max(0, Math.round((Date.now() - ms) / 60000))
  if (m < 60) return `${m} min ago`
  const h = Math.round(m / 60)
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`
}

export function HallTodayPage({ summary, error, barangayName, centers, onOpen }: {
  summary: HallSummary | null
  error: string | null
  barangayName: string
  centers: EvacuationCenter[]
  onOpen: (menu: MenuKey) => void
}) {
  const open = centers.filter((c) => !/closed|inactive/i.test(c.status))
  const inCenters = centers.reduce((n, c) => n + (c.occupied || 0), 0)
  const free = open.reduce((n, c) => n + Math.max(0, (c.capacity || 0) - (c.occupied || 0)), 0)

  const tone = error ? 'alert' : !summary ? 'watch' : summary.waiting ? 'alert' : summary.onTheWay ? 'watch' : 'calm'
  const title = error ? 'Cannot reach the hall hub'
    : !summary ? 'Checking the hall hub…'
    : summary.waiting ? `${summary.waiting} SOS waiting for help`
    : summary.onTheWay ? `Help is on the way to ${summary.onTheWay}`
    : `No SOS waiting in ${barangayName}`
  const text = error ? error : 'Hall mode: new SOS arrive through the hall WiFi and Bluetooth, even with no internet.'

  const tasks: { key: string; title: string; detail?: string; action: string; menu: MenuKey; now: boolean }[] = []
  if (summary?.waiting) tasks.push({ key: 'sos', title: `Answer ${summary.waiting} SOS`, detail: 'Press "Help is on the way" or send a team.', action: 'Open', menu: 'dispatch', now: true })
  if (summary?.onTheWay) tasks.push({ key: 'otw', title: `${summary.onTheWay} rescues in progress`, detail: 'Mark them Rescued and check them in at a center.', action: 'Open', menu: 'dispatch', now: false })
  // Without the staff PIN the hub tells only how many phones wait, not whose.
  if (summary?.rescuersWaiting && !summary.rescuerPhones.length) tasks.push({ key: 'phones', title: `${summary.rescuersWaiting} rescuer phone${summary.rescuersWaiting === 1 ? '' : 's'} asking to connect`, detail: 'Allow them on the hub screen (localhost:8787).', action: 'Map', menu: 'geoMap', now: true })

  return (
    <div className="today-page">
      <section className={`today-status is-${tone}`} aria-live="polite">
        <i className="today-dot" aria-hidden="true" />
        <div><strong>{title}</strong><span>{text}</span></div>
        {!!summary?.waiting && <button type="button" className="danger-button today-status-btn" onClick={() => onOpen('dispatch')}>Open rescue requests</button>}
      </section>

      <HallRescuerRequests phones={summary?.rescuerPhones ?? []} />

      <section className="today-nums" aria-label="At a glance">
        <div className="today-num"><strong className={summary?.waiting ? 'is-red' : ''}>{summary?.waiting ?? '–'}</strong><span>SOS waiting</span>
          <small>{summary ? `${summary.onTheWay} on the way · ${summary.rescued} rescued` : 'checking…'}</small></div>
        <div className="today-num"><strong>{inCenters.toLocaleString()}</strong><span>People in centers</span><small>{free.toLocaleString()} spaces free</small></div>
        <div className="today-num"><strong>{summary?.teamsSharing ?? '–'}</strong><span>Rescuers on the map</span><small>sharing their location</small></div>
        <div className="today-num"><strong>{summary?.toUpload ?? '–'}</strong><span>Waiting to upload</span><small>sent when the internet is back</small></div>
      </section>

      <section className="panel today-box" aria-labelledby="hall-today-heading">
        <h3 id="hall-today-heading">To do</h3>
        {!tasks.length
          ? <p className="today-clear"><Icon name="check" /> Nothing to do right now.</p>
          : <ul className="today-rows">
            {tasks.map((t) => (
              <li key={t.key} className={t.now ? 'is-now' : ''}>
                <span className="today-text"><strong>{t.title}</strong>{t.detail && <small>{t.detail}</small>}</span>
                <button type="button" className={t.now ? 'primary-button' : 'secondary-button'} onClick={() => onOpen(t.menu)}>{t.action}</button>
              </li>
            ))}
          </ul>}
        <p className="today-muted">
          {summary?.copiedAt
            ? `The hall's copy of residents and centers was downloaded ${ago(summary.copiedAt)}.`
            : "The hall has no copy of residents and centers yet: press Download on the hub screen while there is internet."}
          {summary?.copyStale && ' It is old: press Download on the hub screen the next time there is internet.'}
        </p>
      </section>
    </div>
  )
}
