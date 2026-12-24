import { useEffect, useState } from 'react'
import { hubFetch } from './hallHub'
import type { RescuerPhone } from '../components/HallRescuerRequests'

// Hall mode: a short summary of what is happening at the hall hub, for the
// Today page and the side menu. Looks again every 5 seconds while on.

type HubReport = {
  kind: string; status: string; result?: string | null
  hall?: { status: string } | null
  team?: { unit_id: number | null; status: string } | null
  web?: { status: string } | null // closed on the website, or canceled by the resident after it was uploaded
}
type HubSummaryState = {
  online: boolean | null
  reports: HubReport[]
  positions: unknown[]
  rescuers_waiting: number
  rescuer_devices?: RescuerPhone[]
  db: { snapshot_ms: number | null; snapshot_stale: boolean; tables?: Record<string, number> } & Record<string, unknown>
}

export type HallSummary = {
  waiting: number
  onTheWay: number
  rescued: number
  teamsSharing: number
  rescuersWaiting: number
  rescuerPhones: RescuerPhone[]
  /** SOS, answers and check-ins saved on the hub but not on the website yet. */
  toUpload: number
  copiedAt: number | null
  copyStale: boolean
}

const closed = (r: HubReport) => r.status === 'canceled' || r.web?.status === 'cancelled' || ['rejected', 'not_registered', 'canceled', 'canceled_here'].includes(r.result || '')
const rescued = (r: HubReport) => r.hall?.status === 'rescued' || r.web?.status === 'resolved' || ['rescued', 'brought'].includes(r.team?.status || '')

export function summarize(s: HubSummaryState): HallSummary {
  const sos = s.reports.filter((r) => r.kind !== 'cancel' && !closed(r))
  const done = sos.filter(rescued)
  const working = sos.filter((r) => !rescued(r) && (r.hall?.status === 'on_the_way' || r.team?.unit_id != null))
  const c = s.db.tables ?? {}
  const queued = s.reports.filter((r) => r.status === 'queued').length
  return {
    waiting: sos.length - done.length - working.length,
    onTheWay: working.length,
    rescued: done.length,
    teamsSharing: s.positions.length,
    rescuersWaiting: s.rescuers_waiting || 0,
    rescuerPhones: s.rescuer_devices ?? [],
    toUpload: queued + (c.hall_pending || 0) + (c.team_pending || 0),
    copiedAt: s.db.snapshot_ms,
    copyStale: !!s.db.snapshot_stale,
  }
}

export function useHallSummary(enabled: boolean): { summary: HallSummary | null; error: string | null } {
  const [summary, setSummary] = useState<HallSummary | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (!enabled) return
    let active = true
    const load = () => hubFetch<HubSummaryState>('/api/state')
      .then((s) => { if (active) { setSummary(summarize(s)); setError(null) } })
      .catch((e) => { if (active) setError(e instanceof Error ? e.message : 'Could not reach the hall hub.') })
    const first = setTimeout(load, 0)
    const timer = setInterval(load, 5000)
    return () => { active = false; clearTimeout(first); clearInterval(timer) }
  }, [enabled])
  return { summary: enabled ? summary : null, error: enabled ? error : null }
}
