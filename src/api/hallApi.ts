// Hall mode data: the same shapes the dashboard uses, read from the barangay
// hall WiFi hub (wifi-hub/server.mjs) instead of Supabase. The hub keeps an
// offline copy of this barangay (residents, households, centers, rescuers)
// plus everything that happened at the hall (SOS, replies, check-ins, teams).

import { hubFetch } from '../lib/hallHub'
import type { Constraint, EvacuationCenter, Resident } from '../types/dashboard'
import type { DashboardData } from './dashboardApi'

type HubMember = {
  member_id: string; name: string | null; relationship: string | null; sex: string | null; birthdate: string | null
  age_group: string | null; is_pregnant: boolean; mobility: string | null; needs: string | null
}
type HubResident = {
  uid: string; name: string | null; contact: string | null; verified: boolean; sex: string | null; birthdate: string | null
  mobility: string | null; sitio: string | null; address: string | null; landmark: string | null; is_pregnant: boolean
  needs: string | null; household_id: string | null; lat: number | null; lng: number | null
  emerg_name: string | null; emerg_no: string | null
  household: { name: string | null; head_uid: string | null; sitio: string | null; house_type: string | null } | null
  members: HubMember[]
}
type HubCheckin = {
  center_id: number | null; center_name: string | null; resident_uid: string | null; resident_name: string | null
  household_id: string | null; headcount: number | null; created_ms: number
  from?: string | null // [HUB-VISITORS] the barangay they live in, when it is not this one
}
// occupied: what the website counted in the last copy, plus the hall's own check-ins since then [CENTER-FULL].
// checkins: only the people this hall checked in, so there can be more people inside than names here.
type HubCenter = {
  center_id: number; name: string | null; type: string | null; lat: number | null; lng: number | null
  capacity: number | null; status: string | null; barangay_id: number | null; barangay_name?: string | null; occupied: number; checkins: HubCheckin[]
}
export type HallSnapshot = {
  barangay: { barangay_id: number; barangay_name: string } | null
  copied_at: number | null
  residents: HubResident[]
  centers: HubCenter[]
}

// Same rule as dashboardApi's mapConstraint (mobility_status values).
export function hallConstraint(value: string | null | undefined): Constraint {
  const v = String(value || '').toLowerCase()
  if (v.startsWith('non') || v.includes('bed') || v.includes('cannot')) return 'Cannot walk'
  if (v.startsWith('semi') || v.includes('wheel') || v.includes('assist') || v.includes('help')) return 'Needs help walking'
  return 'Can walk'
}

const iso = (ms: number | null | undefined) => (ms ? new Date(ms).toISOString() : '')

function toResident(r: HubResident, barangayName: string, copiedAt: number | null): Resident {
  const needs = [r.needs, ...r.members.map((m) => m.needs)].filter(Boolean)
  return {
    id: r.uid,
    name: r.name || 'Unnamed resident',
    barangay: barangayName,
    constraint: hallConstraint(r.mobility),
    status: r.verified ? 'Verified' : 'Pending',
    floodZone: false,
    lastUpdated: iso(copiedAt),
    sex: r.sex || undefined,
    birthdate: r.birthdate || undefined,
    mobilityStatus: r.mobility || undefined,
    isPregnant: r.is_pregnant,
    householdId: r.household_id || undefined,
    householdName: r.household?.name || undefined,
    houseType: r.household?.house_type ?? null,
    isHouseholdHead: !!r.household && r.household.head_uid === r.uid,
    vulnerabilityNeeds: needs.join(', ') || undefined,
    householdMembers: r.members.map((m) => ({
      member_id: m.member_id,
      name: m.name || '',
      relationship: m.relationship || '',
      birthdate: m.birthdate || '',
      sex: m.sex || '',
      is_pregnant: m.is_pregnant,
      needs: m.needs || '',
      mobility: m.mobility || undefined,
      age_group: m.age_group || undefined,
    })),
    address: r.address || undefined,
    sitio: r.sitio || r.household?.sitio || undefined,
    landmark: r.landmark || undefined,
    emergencyContactName: r.emerg_name || undefined,
    emergencyContactNo: r.emerg_no || undefined,
    gpsLat: r.lat,
    gpsLong: r.lng,
    accountState: 'Active',
  }
}

function toCenter(c: HubCenter, barangay: HallSnapshot['barangay'], residents: Map<string, Resident>): EvacuationCenter {
  // The copy has every center in the city, so a center can belong to another barangay.
  const barangayName = barangay?.barangay_name || 'This barangay'
  const centerBarangay = c.barangay_id === barangay?.barangay_id ? barangayName : c.barangay_name || (c.barangay_id == null ? undefined : 'Another barangay')
  const named = c.checkins.reduce((n, x) => n + (Number(x.headcount) || 1), 0)
  return {
    id: c.center_id,
    name: c.name || 'Evacuation center',
    capacity: Number(c.capacity) || 0,
    occupied: c.occupied,
    occupancyKnown: true,
    capacityConfirmed: Number(c.capacity) > 0,
    status: c.status || 'Open',
    facilityType: c.type || undefined,
    barangayId: c.barangay_id,
    barangayName: centerBarangay,
    // Changing a center (capacity, closing it) needs internet.
    editable: false,
    gpsLat: c.lat ?? undefined,
    gpsLong: c.lng ?? undefined,
    // The hall can only count households when it checked in everyone who is there.
    households: named >= c.occupied ? new Set(c.checkins.map((x) => x.household_id || x.resident_uid).filter(Boolean)).size : undefined,
    residents: c.checkins.map((x, i) => {
      const r = x.resident_uid ? residents.get(x.resident_uid) : undefined
      return {
        id: x.resident_uid || `walkin-${c.center_id}-${i}`,
        name: x.resident_name || r?.name || 'Walk-in',
        barangay: x.from || barangayName,
        constraint: r?.constraint ?? 'Can walk',
        evacuationStatus: 'Checked in at the hall',
        headcount: Number(x.headcount) || 1,
        kind: x.resident_uid ? 'resident' : 'walkin',
        since: iso(x.created_ms),
        sitio: r?.sitio,
      }
    }),
  }
}

/** The hub's offline copy, as raw data. */
export function fetchHallSnapshot() {
  return hubFetch<HallSnapshot & { ok: true }>('/api/hall/snapshot')
}

/** Hall mode version of fetchDashboardDataFromSupabase(). */
export async function fetchDashboardDataFromHub(): Promise<DashboardData & { barangayId: string; barangayName: string; copiedAt: number | null }> {
  const snap = await fetchHallSnapshot()
  const barangayName = snap.barangay?.barangay_name || 'This barangay'
  const residents = snap.residents.map((r) => toResident(r, barangayName, snap.copied_at))
  const byUid = new Map(residents.map((r) => [String(r.id), r]))
  return {
    residents,
    alerts: [],
    evacuationCenters: snap.centers.map((c) => toCenter(c, snap.barangay, byUid)),
    evacuationHistory: [],
    barangayId: String(snap.barangay?.barangay_id ?? ''),
    barangayName,
    copiedAt: snap.copied_at,
  }
}

// ---------- Live hall activity (SOS, teams), polled every few seconds ----------

export type HallState = {
  online: boolean | null
  unlocked: boolean
  db: { snapshot_ms: number | null; snapshot_stale: boolean; tables?: Record<string, number> } & Record<string, unknown>
  reports: Array<Record<string, unknown> & { id: string; kind: string }>
  teams: Array<Record<string, unknown>>
  positions: Array<Record<string, unknown>>
}

export function fetchHallState() {
  return hubFetch<HallState>('/api/state')
}
