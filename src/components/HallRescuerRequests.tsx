// Hall mode: rescuer phones that tapped Connect to hall and wait for the staff's Allow.
// Normally empty: rescuers connect by themselves with their hall code [HALL-CODE]. This is for a phone with no code yet, or one that staff removed.
// The same Allow / Don't allow as on the hub screen (localhost:8787), so staff can stay on the website.
// [HOW] Allowing a rescuer phone from the website: this asks the hub on this laptop (POST /api/rescuer/decide), so it works with no internet.

import { useState } from 'react'
import { hubFetch } from '../lib/hallHub'

export type RescuerPhone = {
  id: string; status: string; name: string | null; team: string | null; device: string | null; requested_ms: number
  /** [HUB-VISITORS] The rescuer's barangay, when it is not this one. */
  from?: string | null
}

export function HallRescuerRequests({ phones, onDone }: { phones: RescuerPhone[]; onDone?: () => void }) {
  const [busy, setBusy] = useState(false)
  const [answered, setAnswered] = useState<string[]>([]) // hidden at once, before the next look at the hub
  const waiting = phones.filter((p) => p.status === 'pending' && !answered.includes(p.id))
  if (!waiting.length) return null

  async function decide(id: string, action: 'allow' | 'deny') {
    setBusy(true)
    try {
      await hubFetch('/api/rescuer/decide', { body: { id, action } })
      setAnswered((ids) => [...ids, id])
      onDone?.()
    } catch (e) {
      window.alert(e instanceof Error ? e.message : 'The hall hub did not save that.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="panel today-box" aria-label="Rescuer phones asking to connect">
      <h3>Rescuers asking to connect</h3>
      <ul className="today-rows">
        {waiting.map((p) => (
          <li key={p.id} className="is-now">
            <span className="today-text">
              <strong>{p.name || 'Rescuer'}{p.team ? ` · ${p.team}` : ' · No team'}</strong>
              <small>
                {p.from ? `From ${p.from} · ` : ''}{p.device ? `${p.device} · ` : ''}
                asked {new Date(p.requested_ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}. Allow only people you recognise.
              </small>
            </span>
            <button type="button" className="primary-button" disabled={busy} onClick={() => void decide(p.id, 'allow')}>Allow</button>
            <button type="button" className="secondary-button" disabled={busy} onClick={() => void decide(p.id, 'deny')}>Don't allow</button>
          </li>
        ))}
      </ul>
    </section>
  )
}
