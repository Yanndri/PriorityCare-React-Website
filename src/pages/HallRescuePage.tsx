// Hall mode: Rescue requests from the barangay hall WiFi hub, with the same
// answers the hub screen has (Help is on the way, Rescued, send a team).
// Everything is saved on the hub and uploaded by the hub when the internet is back.

import { useCallback, useEffect, useState } from 'react'
import { hubFetch } from '../lib/hallHub'
import { hallConstraint } from '../api/hallApi'
import { useShowOnMap } from '../lib/showOnMap'
import { HallCheckInPanel } from '../components/HallCheckInPanel'
import { HallRescuerRequests, type RescuerPhone } from '../components/HallRescuerRequests'
import { TicketLocationMap } from '../components/TicketLocationMap'
import './DispatchPage.css'
import '../components/TodayTasks.css'

type Who = {
  found: boolean
  /** [HUB-VISITORS] Lives in another barangay (its name is in barangay). The hall has only short details. */
  visitor?: boolean; barangay?: string | null
  name?: string; contact?: string; sitio?: string | null; address?: string | null; landmark?: string | null
  mobility?: string | null; is_pregnant?: boolean; needs?: string | null
  household?: { name: string | null; members: Array<{ name: string; relationship: string | null; mobility: string | null; needs: string | null }> } | null
  // [CENTER-FULL] Picked by the hall hub: the nearest open center with room for this group.
  center?: { name: string; km?: number | null; room?: string; full?: boolean; skipped?: string | null; arrived?: boolean } | null
}
type Team = { unit_id: number | null; team: string | null; status: string; rescuer: string | null; center?: string | null; gave_back?: { team: string; reason: string } | null }
type Report = {
  id: string; kind: string; type?: string; name?: string; contact?: string; note?: string
  lat?: number | null; lng?: number | null; headcount?: number | null; received_ms: number
  status: string; result?: string | null; via?: string; relay_uid?: string
  hall?: { status: 'on_the_way' | 'rescued'; text: string; at_ms: number } | null
  team?: Team | null
  web?: { status: string } | null
  who?: Who
}
type HubState = {
  unlocked: boolean
  reports: Report[]
  teams: Array<{ unit_id: number; name: string }>
  rescuer_devices?: RescuerPhone[]
  resultText?: Record<string, string>
}

const TYPE_TEXT: Record<string, string> = { FLOOD: 'Flood', FIRE: 'Fire', MEDICAL: 'Medical', EARTHQUAKE: 'Earthquake', LANDSLIDE: 'Landslide', TYPHOON: 'Typhoon', OTHER: 'Emergency' }
const TEAM_TEXT: Record<string, string> = { on_the_way: 'on the way', on_scene: 'on scene', rescued: 'rescued them', brought: 'brought them to a center', waiting: 'waiting for a team' }

const ago = (ms: number, now: number) => {
  const m = Math.max(0, Math.round((now - ms) / 60000))
  return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.floor(m / 60)} h ${m % 60} min ago`
}

// Which group a report sits in, like the online board.
function groupOf(r: Report): 'waiting' | 'working' | 'done' | 'closed' {
  if (r.status === 'canceled' || r.web?.status === 'cancelled' || r.result === 'rejected' || r.result === 'not_registered' || r.result === 'canceled' || r.result === 'canceled_here') return 'closed'
  if (r.hall?.status === 'rescued' || r.web?.status === 'resolved' || r.team?.status === 'rescued' || r.team?.status === 'brought') return 'done'
  if (r.hall?.status === 'on_the_way' || r.team?.unit_id != null) return 'working'
  return 'waiting'
}
const GROUPS = [
  { key: 'waiting', title: 'Waiting for help' },
  { key: 'working', title: 'Help is on the way' },
  { key: 'done', title: 'Rescued' },
  { key: 'closed', title: 'Canceled or not accepted' },
] as const

export function HallRescuePage({ onSaved }: { onSaved?: () => void }) {
  const [state, setState] = useState<HubState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [teamPick, setTeamPick] = useState('')
  const [now, setNow] = useState(0)
  const [checkingIn, setCheckingIn] = useState<Report | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const showOnMap = useShowOnMap()

  const load = useCallback(async () => {
    try {
      const s = await hubFetch<HubState>('/api/state')
      setState(s)
      setError(s.unlocked ? null : 'The hall hub forgot this sign-in (it was restarted). Sign out and type the staff PIN again.')
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not reach the hall hub.')
    } finally {
      setNow(Date.now())
    }
  }, [])

  // New SOS come in through the hall WiFi: look again every 4 seconds.
  useEffect(() => {
    const first = setTimeout(() => void load(), 0)
    const timer = setInterval(() => void load(), 4000)
    return () => { clearTimeout(first); clearInterval(timer) }
  }, [load])

  async function act(path: string, body: Record<string, unknown>) {
    setBusy(true)
    try {
      await hubFetch(path, { body })
      await load()
    } catch (e) {
      window.alert(e instanceof Error ? e.message : 'The hall hub did not save that.')
    } finally {
      setBusy(false)
    }
  }

  const reports = (state?.reports ?? []).filter((r) => r.kind !== 'cancel')
  const selected = reports.find((r) => r.id === selectedId) ?? null

  function title(r: Report) {
    return r.who?.found ? r.who.name : r.name || r.contact || 'Unknown caller'
  }

  function renderRow(r: Report) {
    const g = groupOf(r)
    return (
      <li key={r.id}>
        <button type="button" className={`ticket-card hall-sos-row${selectedId === r.id ? ' selected' : ''}${g === 'waiting' ? ' prio-critical' : g === 'working' ? ' prio-high' : ' closed'}`}
          onClick={() => setSelectedId(r.id)} aria-pressed={selectedId === r.id}>
          <span className="ticket-head"><strong>{TYPE_TEXT[r.type || 'OTHER'] || r.type}</strong>
            <span className="dispatch-muted">{ago(r.received_ms, now)}</span>
            {r.via === 'bluetooth' && <span className="dispatch-muted">· by Bluetooth</span>}</span>
          <h4>{title(r)}</h4>
          <span className="dispatch-muted">
            {r.who?.visitor && <strong>Visitor from {r.who.barangay} · </strong>}
            {r.headcount ? `${r.headcount} people · ` : ''}
            {r.status === 'canceled' || r.web?.status === 'cancelled' ? 'Canceled' : r.team?.team ? `${r.team.team} ${TEAM_TEXT[r.team.status] || r.team.status}` : r.hall ? r.hall.text : 'No answer yet'}
          </span>
        </button>
      </li>
    )
  }

  function renderDetail(r: Report) {
    const w = r.who
    const g = groupOf(r)
    const open = g === 'waiting' || g === 'working'
    return (
      <div>
        <div className="ticket-head">
          <strong>{TYPE_TEXT[r.type || 'OTHER'] || r.type}</strong>
          <span className="dispatch-muted">{new Date(r.received_ms).toLocaleString()} · {ago(r.received_ms, now)}</span>
        </div>
        <h3 style={{ margin: '6px 0' }}>{title(r)}</h3>
        {!w?.found && <p className="dispatch-muted">This number is not in the hall's copy of residents, so they may have just registered. Still help them, and call to check who they are.</p>}
        <p className="dispatch-muted">
          {r.contact && <>📞 <a href={`tel:${r.contact}`}>{r.contact}</a> · </>}
          {r.headcount ? `${r.headcount} people` : 'Headcount not given'}
        </p>
        {r.note && <p>“{r.note}”</p>}
        {w?.visitor && <p><strong>Visitor from {w.barangay}.</strong> <span className="dispatch-muted">The hall keeps only short details of people from other barangays.</span></p>}
        {w?.found && <>
          {!w.visitor && <p className="dispatch-muted">
            {[w.sitio && `Sitio ${w.sitio}`, w.address, w.landmark && `near ${w.landmark}`].filter(Boolean).join(' · ') || 'No address saved'}
          </p>}
          <p className="dispatch-muted">
            Mobility: <strong>{hallConstraint(w.mobility)}</strong>
            {w.is_pregnant ? ' · Pregnant' : ''}{w.needs ? ` · Needs: ${w.needs}` : ''}
          </p>
          {!!w.household?.members.length && <>
            <p className="dispatch-muted" style={{ marginTop: 8 }}>Household{w.household.name ? `: ${w.household.name}` : ''}</p>
            <ul className="hall-sos-members">
              {w.household.members.map((m, i) => <li key={i}>{m.name}{m.relationship ? ` (${m.relationship})` : ''} · {hallConstraint(m.mobility)}{m.needs ? ` · ${m.needs}` : ''}</li>)}
            </ul>
          </>}
          {w.center && <p className="dispatch-muted">
            {w.center.arrived ? 'Checked in at' : w.center.full ? 'Every open center is full. Nearest:' : 'Nearest center with space:'} <strong>{w.center.name}</strong>
            {!w.center.arrived && w.center.km != null && ` (${w.center.km.toFixed(1)} km)`}{!w.center.full && w.center.room && ` · ${w.center.room}`}
            {w.center.skipped && <><br />{w.center.skipped}</>}
          </p>}
        </>}
        {r.lat != null && r.lng != null && (
          <p className="dispatch-muted">
            📍 {r.lat.toFixed(5)}, {r.lng.toFixed(5)}{' '}
            {showOnMap && <button type="button" className="link-button" onClick={() => showOnMap({ lat: r.lat!, lng: r.lng!, label: title(r) || 'SOS' })}>See on map</button>}
          </p>
        )}
        {r.lat != null && r.lng != null && (
          <div className="op-map"><TicketLocationMap latitude={String(r.lat)} longitude={String(r.lng)} fixed onChange={() => { /* view only */ }} /></div>
        )}

        <p style={{ marginTop: 10 }}>
          <strong>Now: </strong>
          {r.team?.team ? `${r.team.team} ${TEAM_TEXT[r.team.status] || r.team.status}${r.team.rescuer ? ` (${r.team.rescuer})` : ''}` : r.hall ? r.hall.text : 'No answer yet'}
        </p>
        {r.team?.gave_back && <p className="dispatch-muted">{r.team.gave_back.team} gave it back: {r.team.gave_back.reason}</p>}

        {open && (
          <div className="ticket-actions">
            {r.hall?.status !== 'on_the_way' && !r.team?.unit_id && (
              <button type="button" className="secondary-button" disabled={busy} onClick={() => act('/api/hall-status', { report_id: r.id, status: 'on_the_way' })}>🚑 Help is on the way</button>
            )}
            <button type="button" className="primary-button" disabled={busy} onClick={() => {
              if (window.confirm(`Mark ${title(r)} as rescued?`)) void act('/api/hall-status', { report_id: r.id, status: 'rescued' })
            }}>✅ Rescued</button>
          </div>
        )}
        {open && (
          <div className="ticket-actions">
            <label className="dispatch-muted" htmlFor="hall-team">{r.team?.unit_id ? 'Swap team:' : 'Send a team:'}</label>
            <select id="hall-team" value={teamPick} onChange={(e) => setTeamPick(e.target.value)} disabled={busy || !state?.teams.length}>
              <option value="">{state?.teams.length ? 'Pick a team' : 'No teams in the hall copy'}</option>
              {state?.teams.filter((t) => t.unit_id !== r.team?.unit_id).map((t) => <option key={t.unit_id} value={t.unit_id}>{t.name}</option>)}
            </select>
            <button type="button" className="secondary-button" disabled={busy || !teamPick}
              onClick={() => { void act('/api/team/assign', { report_id: r.id, unit_id: Number(teamPick) }).then(() => setTeamPick('')) }}>Send</button>
          </div>
        )}
        {g !== 'closed' && (
          <div className="ticket-actions">
            <button type="button" className="secondary-button" disabled={busy} onClick={() => { setNotice(null); setCheckingIn(r) }}>🏫 Check in at a center</button>
          </div>
        )}
        {r.status === 'queued' && <p className="dispatch-muted" style={{ marginTop: 10 }}>Waiting to upload: the hub sends this to the website when the internet is back.</p>}
        {r.status === 'failed' && <p className="dispatch-muted" style={{ marginTop: 10 }}>Upload failed: {state?.resultText?.[r.result || ''] || r.result}</p>}
      </div>
    )
  }

  return (
    <div className="dispatch-page">
      <section className="panel dispatch-top">
        <p className="dispatch-muted" style={{ margin: 0 }}>
          Hall mode: these SOS came in through the hall WiFi and Bluetooth. Your answers are saved on the hall hub and sent to the website when the internet is back.
        </p>
      </section>
      {error && <p className="dispatch-error" role="alert">{error}</p>}
      {notice && <p className="dispatch-notice" role="status">{notice}</p>}
      {checkingIn && <HallCheckInPanel
        name={title(checkingIn) || 'Resident'}
        reportId={checkingIn.id}
        headcount={checkingIn.headcount}
        suggestedCenter={checkingIn.who?.center?.name}
        onClose={() => setCheckingIn(null)}
        onSaved={(msg) => { setCheckingIn(null); setNotice(msg); void load(); onSaved?.() }}
      />}
      <HallRescuerRequests phones={state?.rescuer_devices ?? []} onDone={() => void load()} />
      {!state && !error && <p className="dispatch-muted">Loading the hall's SOS…</p>}
      {state && (
        <div className="op-split">
          <section className="panel op-list" aria-label="Rescue requests">
            {GROUPS.map((g) => {
              const list = reports.filter((r) => groupOf(r) === g.key)
              if (!list.length && g.key !== 'waiting') return null
              return <div key={g.key}>
                <h4 className="op-group">{g.title} ({list.length})</h4>
                {list.length ? <ul>{list.map(renderRow)}</ul> : <p className="dispatch-muted op-empty">Nothing here right now.</p>}
              </div>
            })}
            {!reports.length && <p className="dispatch-muted op-empty">No SOS at the hall right now.</p>}
          </section>
          <section className="panel op-detail" aria-live="polite">
            {selected ? renderDetail(selected) : <p className="dispatch-muted op-empty">Pick a request on the left to see its details.</p>}
          </section>
        </div>
      )}
    </div>
  )
}
