// Hall mode: "Who has evacuated", from the hall hub. Lists the hall's copy of
// residents with their check-ins, and lets staff check people in at a center.

import { useCallback, useEffect, useMemo, useState } from 'react'
import { hubFetch } from '../lib/hallHub'
import { hallConstraint } from '../api/hallApi'
import { HallCheckInPanel } from '../components/HallCheckInPanel'
import '../components/CatchmentTable.css'

type Checkin = { center_name: string; headcount: number; created_ms: number; upload_status: string; upload_result: string | null }
type HubResident = {
  uid: string; name: string | null; contact: string | null; sitio: string | null; address: string | null
  mobility: string | null; household: { name: string | null } | null; checkins: Checkin[]
  center: { name: string } | null // [CENTER-FULL] the nearest open center with space for this household
  visitor?: boolean; barangay?: string | null // [HUB-VISITORS] lives in another barangay
}
// Checked in at the hall but not in its copy at all (for example, registered after the last copy).
type HubOther = { key: string; report_id: string | null; resident_uid: string | null; name: string; contact: string | null; checkins: Checkin[] }
type Checking = { name: string; residentUid: string | null; reportId: string | null; center?: string }

const UPLOAD_TEXT: Record<string, string> = { pending: 'waiting to upload', uploaded: 'uploaded', failed: 'upload failed' }
type Filter = 'all' | 'in' | 'not'

export function HallEvacuatedPage({ onSaved }: { onSaved?: () => void }) {
  const [residents, setResidents] = useState<HubResident[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState<Filter>('all')
  const [others, setOthers] = useState<HubOther[]>([])
  const [checking, setChecking] = useState<Checking | null>(null)

  const load = useCallback(async () => {
    try {
      const out = await hubFetch<{ residents: HubResident[]; others?: HubOther[] }>('/api/residents?q=&all=1')
      setResidents(out.residents)
      setOthers(out.others ?? [])
      setError(null)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Could not reach the hall hub.')
    }
  }, [])

  useEffect(() => {
    const first = setTimeout(() => void load(), 0)
    const timer = setInterval(() => void load(), 10000)
    return () => { clearTimeout(first); clearInterval(timer) }
  }, [load])

  const shown = useMemo(() => {
    const term = search.trim().toLowerCase()
    return (residents ?? []).filter((r) => {
      // [HUB-VISITORS] People of other barangays: only once they are checked in, or when staff search for them.
      if (r.visitor && !r.checkins.length && term.length < 2) return false
      if (filter === 'in' && !r.checkins.length) return false
      if (filter === 'not' && r.checkins.length) return false
      if (!term) return true
      return [r.name, r.contact, r.barangay, r.sitio, r.address, r.household?.name, r.checkins[0]?.center_name]
        .some((v) => String(v || '').toLowerCase().includes(term))
    })
  }, [residents, search, filter])

  const shownOthers = useMemo(() => {
    if (filter === 'not') return []
    const term = search.trim().toLowerCase()
    return others.filter((o) => !term || [o.name, o.contact, o.checkins[0]?.center_name].some((v) => String(v || '').toLowerCase().includes(term)))
  }, [others, search, filter])

  const inCenters = [...(residents ?? []), ...others].reduce((n, r) => n + (r.checkins[0]?.headcount || 0), 0)
  const own = (residents ?? []).filter((r) => !r.visitor)
  const checkedIn = own.filter((r) => r.checkins.length).length
  const visitors = (residents ?? []).filter((r) => r.visitor && r.checkins.length).length

  return <section className="panel catchment-panel">
    <div className="section-header">
      <h3>Who has evacuated (hall copy)</h3>
      <button type="button" className="secondary-button" onClick={() => void load()}>Refresh</button>
    </div>
    <p className="catchment-muted">
      Hall mode: check-ins done here are saved on the hall hub and sent to the website when the internet is back.
      {residents && <> {checkedIn} of {own.length} residents checked in{visitors ? `, plus ${visitors} from other barangays` : ''}{others.length ? `, plus ${others.length} not in the hall's copy` : ''} · {inCenters} people in centers.</>}
    </p>
    {error && <p role="alert" className="dashboard-error">{error}</p>}
    {notice && <p role="status" className="catchment-notice">{notice}</p>}

    <div className="table-actions" role="group" aria-label="Filter">
      {([['all', 'Everyone'], ['in', 'Checked in'], ['not', 'Not checked in']] as const).map(([key, label]) =>
        <button key={key} type="button" className={filter === key ? 'verify-button' : 'secondary-button'} aria-pressed={filter === key} onClick={() => setFilter(key)}>{label}</button>)}
    </div>
    <div className="filters">
      <input type="search" placeholder="Search name, number, sitio, center or another barangay…" value={search}
        onChange={(e) => setSearch(e.target.value)} aria-label="Search residents" />
    </div>

    {checking && <HallCheckInPanel
      name={checking.name}
      residentUid={checking.residentUid}
      reportId={checking.reportId}
      suggestedCenter={checking.center}
      onClose={() => setChecking(null)}
      onSaved={(msg) => { setChecking(null); setNotice(msg); void load(); onSaved?.() }}
    />}

    {!residents && !error ? <p role="status">Loading the hall's residents…</p> : <div className="catchment-table-wrap"><table className="catchment-table">
      <thead><tr><th>Resident / household</th><th>Mobility</th><th>Center</th><th>Checked in</th><th /></tr></thead>
      <tbody>
        {shownOthers.map((o) => {
          const c = o.checkins[0]
          return <tr key={`other-${o.key}`}>
            <td><strong>{o.name}</strong><br /><small className="catchment-muted">
              {['Not in the hall\'s copy (maybe just registered)', o.contact].filter(Boolean).join(' · ')}</small></td>
            <td>—</td>
            <td>{c.center_name}<br /><small className="catchment-muted">{c.headcount} {c.headcount === 1 ? 'person' : 'people'}</small></td>
            <td>{new Date(c.created_ms).toLocaleString()}<br /><small className="catchment-muted">{UPLOAD_TEXT[c.upload_status] || c.upload_status}</small></td>
            <td><button type="button" className="secondary-button" onClick={() => { setNotice(null); setChecking({ name: o.name, residentUid: o.resident_uid, reportId: o.report_id }) }}>Check in again</button></td>
          </tr>
        })}
        {shown.map((r) => {
          const c = r.checkins[0]
          return <tr key={r.uid}>
            <td><strong>{r.name || 'Unnamed'}</strong><br /><small className="catchment-muted">
              {[r.visitor && `Visitor from ${r.barangay}`, r.household?.name, r.sitio && `Sitio ${r.sitio}`, r.contact].filter(Boolean).join(' · ')}</small></td>
            <td>{hallConstraint(r.mobility)}</td>
            <td>{c ? <>{c.center_name}<br /><small className="catchment-muted">{c.headcount} {c.headcount === 1 ? 'person' : 'people'}</small></> : '—'}</td>
            <td>{c ? <>{new Date(c.created_ms).toLocaleString()}<br /><small className="catchment-muted">{UPLOAD_TEXT[c.upload_status] || c.upload_status}</small></> : 'Not yet'}</td>
            <td><button type="button" className="secondary-button" onClick={() => { setNotice(null); setChecking({ name: r.name || 'Resident', residentUid: r.uid, reportId: null, center: r.center?.name }) }}>{c ? 'Check in again' : 'Check in'}</button></td>
          </tr>
        })}
        {!shown.length && !shownOthers.length && <tr><td colSpan={5} className="catchment-muted">{residents?.length ? 'Nobody matches.' : 'No residents in the hall copy. Press Download on the hub screen while online.'}</td></tr>}
      </tbody>
    </table></div>}
  </section>
}
