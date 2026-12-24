// [HUB-MOVE] "Move this hub to another barangay", on the Today page while online.
// Shown only on the laptop where the WiFi hub is running (localhost:8787), and only when it matters:
//   - a barangay admin sees it when the hub serves a different barangay than theirs
//   - a super admin can always pick another barangay (a municipal admin: only in their town)
// Two things are needed, so nobody can move a hub by accident or from far away: the hall's staff PIN,
// and an admin of the NEW barangay signed in here. The hub does the work (moveHub in wifi-hub/server.mjs)
// and the database checks the admin (hub_move, 20261224_02_hub_visitors_and_move.sql).

import { useEffect, useState, type FormEvent } from 'react'
import { getHubInfo, moveHub, type HubInfo } from '../lib/hallHub'

type Option = { barangay_id: number; barangay_name: string }

export function HubMoveCard({ ownBarangay, choices }: {
  /** A barangay admin's own barangay. null for a super admin. */
  ownBarangay: Option | null
  /** What a super admin can pick from. */
  choices: Option[]
}) {
  const [hub, setHub] = useState<HubInfo['hub']>(null)
  const [pinSet, setPinSet] = useState(true)
  const [open, setOpen] = useState(false)
  const [pick, setPick] = useState('')
  const [pin, setPin] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [done, setDone] = useState<string | null>(null)

  useEffect(() => {
    let cancelled = false
    getHubInfo().then(
      (info) => { if (!cancelled) { setHub(info.hub); setPinSet(info.pin_set) } },
      () => undefined, // no hub on this computer: nothing to show
    )
    return () => { cancelled = true }
  }, [])

  if (done) return <section className="panel hub-move is-done" role="status"><p>✓ {done}</p></section>
  if (!hub) return null
  const others = ownBarangay ? [ownBarangay] : choices
  const targets = others.filter((b) => b.barangay_id !== hub.barangay_id)
  if (!targets.length) return null
  const target = ownBarangay ?? targets.find((b) => String(b.barangay_id) === pick)

  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!target) return
    setBusy(true)
    setError(null)
    try {
      const out = await moveHub(target.barangay_id, pin, ownBarangay != null)
      setDone(`This hub now serves ${out.barangay_name}. ${out.copied
        ? `${out.residents} residents of ${out.barangay_name} are saved on this laptop.`
        : 'Press Download now on the hub screen (localhost:8787) to copy its full list.'}`)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'The hub was not moved.')
      setPin('')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="panel hub-move" aria-label="WiFi hub on this laptop">
      <div className="hub-move-head">
        <p><strong>The WiFi hub on this laptop serves {hub.barangay_name}.</strong>{' '}
          {ownBarangay ? `SOS sent to it are filed under ${hub.barangay_name}, not ${ownBarangay.barangay_name}.` : ''}</p>
        {!open && <button type="button" className="secondary-button" onClick={() => setOpen(true)}>
          {ownBarangay ? `Move it to ${ownBarangay.barangay_name}` : 'Change barangay'}</button>}
      </div>
      {open && (!pinSet
        ? <p role="alert">Set a staff PIN on the hub screen (localhost:8787) first.</p>
        : <form className="hub-move-form" onSubmit={(e) => void submit(e)}>
          {!ownBarangay && <label><span>New barangay</span>
            <select required value={pick} onChange={(e) => setPick(e.target.value)}>
              <option value="">Select…</option>
              {targets.map((b) => <option key={b.barangay_id} value={b.barangay_id}>{b.barangay_name}</option>)}
            </select></label>}
          <label><span>Staff PIN of this hub</span>
            <input type="password" inputMode="numeric" autoComplete="off" pattern="[0-9]{4,8}" title="4 to 8 numbers" required autoFocus
              value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 8))} /></label>
          <button type="submit" className="primary-button" disabled={busy || !target}>{busy ? 'Moving… keep the internet on' : 'Move the hub'}</button>
          <button type="button" className="secondary-button" disabled={busy} onClick={() => { setOpen(false); setError(null); setPin('') }}>Cancel</button>
          <p className="hub-move-note">New SOS will be filed under {target?.barangay_name || 'the new barangay'}. Older ones stay under {hub.barangay_name}. The staff PIN and rescuer phones stay the same.</p>
        </form>)}
      {error && <p role="alert" className="hub-move-error">{error}</p>}
    </section>
  )
}
