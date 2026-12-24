// Hall mode: check a resident (and the people with them) in at an evacuation
// center. Saved on the hall hub, which uploads it when the internet is back.

import { useEffect, useState, type FormEvent } from 'react'
import { hubFetch } from '../lib/hallHub'
import { SidePanel } from './SidePanel'

// [CENTER-FULL] free, full and room come from the hall hub (centersNow in wifi-hub/server.mjs).
export type HallCenter = { center_id: number; name: string; capacity: number | null; status: string | null; free: number | null; full: boolean; room: string }

export function HallCheckInPanel({ name, residentUid, reportId, headcount, suggestedCenter, onClose, onSaved }: {
  name: string
  residentUid?: string | null
  reportId?: string | null
  headcount?: number | null
  /** The nearest open center with space, picked first when it is in the list. */
  suggestedCenter?: string | null
  onClose: () => void
  onSaved: (message: string) => void
}) {
  const [centers, setCenters] = useState<HallCenter[] | null>(null)
  const [centerId, setCenterId] = useState('')
  const [count, setCount] = useState(String(headcount || 1))
  const [note, setNote] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    hubFetch<{ centers: HallCenter[] }>('/api/state')
      .then((s) => {
        if (cancelled) return
        setCenters(s.centers)
        const pick = s.centers.find((c) => c.name === suggestedCenter) ?? (s.centers.length === 1 ? s.centers[0] : undefined)
        if (pick) setCenterId(String(pick.center_id))
      })
      .catch((e) => { if (!cancelled) setError(e instanceof Error ? e.message : 'Could not load the centers.') })
    return () => { cancelled = true }
  }, [suggestedCenter])

  async function submit(e: FormEvent) {
    e.preventDefault()
    const n = Math.round(Number(count))
    if (!(n >= 1 && n <= 50)) { setError('People must be 1 to 50.'); return }
    // [CENTER-FULL] A full center is never refused (people may already be standing there), only asked about.
    const picked = centers?.find((c) => String(c.center_id) === centerId)
    if (picked && picked.free !== null && n > picked.free
      && !window.confirm(`${picked.name} ${picked.full ? 'is full' : `has only ${picked.free} space${picked.free === 1 ? '' : 's'} left`}. Check in ${n} ${n === 1 ? 'person' : 'people'} there anyway?`)) return
    setBusy(true)
    setError(null)
    try {
      await hubFetch('/api/checkin', { body: { report_id: reportId || undefined, resident_uid: residentUid || undefined, center_id: Number(centerId), headcount: n, note } })
      onSaved(`${name}: ${n} ${n === 1 ? 'person' : 'people'} checked in at ${picked?.name || 'the center'}.`)
    } catch (err) {
      setError(err instanceof Error ? err.message : 'The hall hub did not save that.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <SidePanel title="Check in at a center" busy={busy} error={error ?? undefined} onClose={onClose}>
      <form className="edit-form-grid" onSubmit={(e) => void submit(e)}>
        <p><strong>{name}</strong><br /><small className="catchment-muted">Saved on the hall hub; sent to the website when the internet is back.</small></p>
        <label><span>Evacuation center</span>
          <select required value={centerId} onChange={(e) => setCenterId(e.target.value)} disabled={!centers}>
            <option value="">{centers ? (centers.length ? 'Select…' : 'No open centers in the hall copy') : 'Loading…'}</option>
            {centers?.map((c) => <option key={c.center_id} value={c.center_id}>{c.name}{c.room ? ` (${c.room})` : ''}</option>)}
          </select></label>
        <label><span>People arriving (with them)</span>
          <input type="number" min={1} max={50} required value={count} onChange={(e) => setCount(e.target.value)} /></label>
        <label><span>Note (optional)</span>
          <input maxLength={300} value={note} placeholder="e.g. came by boat, needs a wheelchair" onChange={(e) => setNote(e.target.value)} /></label>
        <div>
          <button type="submit" className="verify-button" disabled={busy || !centerId}>{busy ? 'Saving…' : 'Check in'}</button>{' '}
          <button type="button" className="secondary-button" disabled={busy} onClick={onClose}>Cancel</button>
        </div>
      </form>
    </SidePanel>
  )
}
