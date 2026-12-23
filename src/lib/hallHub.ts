// Talking to the barangay hall WiFi hub (wifi-hub/server.mjs) from the website.
// The hub runs on the same hall laptop as the website, at localhost:8787.
// Hall mode uses it instead of Supabase when the internet is down.

import type { StaffProfile } from './staffProfile'
import { supabase } from './supabaseClient'

export const HUB_URL = String(import.meta.env.VITE_HUB_URL || 'http://localhost:8787').replace(/\/$/, '')

const TOKEN_KEY = 'pc.hall.token' // the hub's staff token (from the PIN or a signed-in admin)
const STAFF_KEY = 'pc.hall.staff' // "signed in with the staff PIN" marker
const PROFILE_KEY = 'pc.staff.lastProfile' // last admin who signed in online

export class HubError extends Error {
  status: number
  constructor(message: string, status = 0) {
    super(message)
    this.status = status
  }
}

export const HUB_DOWN_MESSAGE =
  `Can't reach the hall hub on this laptop. Make sure the WiFi hub is running (${HUB_URL.replace(/^https?:\/\//, '')}).`

function read(key: string) {
  try { return localStorage.getItem(key) } catch { return null }
}
function write(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key)
    else localStorage.setItem(key, value)
  } catch {
    // Private browsing: nothing is remembered.
  }
}

export const hallToken = () => read(TOKEN_KEY)
export const saveHallToken = (token: string | null) => write(TOKEN_KEY, token)

/** Ask the hub something. Sends the staff token when we have one. */
export async function hubFetch<T = unknown>(path: string, options: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<T> {
  const token = hallToken()
  let res: Response
  try {
    res = await fetch(`${HUB_URL}${path}`, {
      method: options.method || (options.body === undefined ? 'GET' : 'POST'),
      headers: {
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(token ? { 'X-Hub-Token': token } : {}),
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      cache: 'no-store',
      signal: AbortSignal.timeout(options.timeoutMs ?? 6000),
    })
  } catch {
    throw new HubError(HUB_DOWN_MESSAGE)
  }
  const data = await res.json().catch(() => null) as (T & { error?: string }) | null
  if (!res.ok) throw new HubError(data?.error || `The hall hub answered ${res.status}.`, res.status)
  return data as T
}

export type HubInfo = {
  hub: { hub_id: string; name: string; barangay_id: number; barangay_name: string } | null
  pin_set: boolean
  unlocked: boolean
}

/** Which barangay the hub serves, and whether our token still works. */
export async function getHubInfo(): Promise<HubInfo> {
  const s = await hubFetch<HubInfo>('/api/state')
  return { hub: s.hub, pin_set: s.pin_set, unlocked: s.unlocked }
}

/**
 * [HUB-MOVE] The hub on this laptop serves another barangay from now on. Needs the hall's staff PIN and an
 * admin of the new barangay signed in here. Can take a while: it uploads first, then copies the new residents.
 */
export async function moveHub(barangayId: number, pin: string, isBarangayAdmin: boolean) {
  const { data } = await supabase.auth.getSession()
  const out = await hubFetch<{ barangay_name: string; residents: number; copied: boolean; token: string }>('/api/move', {
    body: { access_token: data.session?.access_token, barangay_id: barangayId, pin }, timeoutMs: 90000,
  }).catch((e: unknown) => {
    // A hub started before this feature does not know the question.
    if (e instanceof HubError && e.status === 404) throw new HubError('The hub is running an older version. Close its black window, start it again, then try once more.', 404)
    throw e
  })
  // The new barangay's admin stays signed in if the internet drops (hallProfileForLastAdmin below).
  if (isBarangayAdmin) { saveHallToken(out.token); write(STAFF_KEY, null) }
  return out
}

// ---------- Staff PIN sign-in ----------

/** The profile used while signed in with the staff PIN. */
function hallStaffProfile(hub: NonNullable<HubInfo['hub']>): StaffProfile {
  return {
    uid: `hall-staff:${hub.hub_id}`,
    role: 'admin',
    assignedBarangayId: hub.barangay_id,
    fullName: `Hall staff · ${hub.barangay_name}`,
    email: '',
  }
}

export async function signInWithPin(pin: string): Promise<StaffProfile> {
  const info = await getHubInfo()
  if (!info.hub) throw new HubError('This hub is not set up for a barangay yet. Set it up on the hub screen (localhost:8787) first.')
  if (!info.pin_set) throw new HubError('No staff PIN yet. Set one on the hub screen (localhost:8787) first.')
  const out = await hubFetch<{ token: string }>('/api/unlock', { body: { pin } })
  saveHallToken(out.token)
  write(STAFF_KEY, '1')
  return hallStaffProfile(info.hub)
}

export const signedInWithPin = () => read(STAFF_KEY) === '1'

/** Sign out of Hall mode: forget the token and tell the hub. */
export async function signOutHall() {
  if (hallToken()) await hubFetch('/api/lock', { body: {} }).catch(() => undefined)
  saveHallToken(null)
  write(STAFF_KEY, null)
}

// ---------- An admin who signed in online stays in ----------

/** Remember who signed in online, so they can stay in when the internet drops. */
export function rememberProfile(profile: StaffProfile) {
  write(PROFILE_KEY, JSON.stringify(profile))
}
export function forgetProfile() {
  write(PROFILE_KEY, null)
}
export function lastProfile(): StaffProfile | null {
  try {
    const p = JSON.parse(read(PROFILE_KEY) || 'null') as StaffProfile | null
    return p && p.uid && p.role ? p : null
  } catch {
    return null
  }
}

/**
 * While online: give the signed-in admin a hub staff token ahead of time.
 * Quietly does nothing when the hub isn't running or the admin is from another barangay.
 */
export async function prepareHallForAdmin(accessToken: string) {
  try {
    const info = await getHubInfo()
    if (!info.hub) return
    if (info.unlocked && !signedInWithPin()) return // the token we have still works
    const out = await hubFetch<{ token: string }>('/api/unlock/admin', { body: { access_token: accessToken }, timeoutMs: 12000 })
    saveHallToken(out.token)
    write(STAFF_KEY, null)
  } catch {
    // No hub on this computer, or not an admin of the hub's barangay: Hall mode will ask for the PIN.
  }
}

/**
 * In Hall mode: may the admin who signed in online stay in?
 * Only an admin of the hub's barangay whose hub token still works.
 */
export async function hallProfileForLastAdmin(): Promise<StaffProfile | null> {
  const p = lastProfile()
  if (!p || p.role !== 'admin' || !hallToken() || signedInWithPin()) return null
  const info = await getHubInfo()
  if (!info.hub || !info.unlocked || info.hub.barangay_id !== p.assignedBarangayId) return null
  return p
}

/** In Hall mode: the profile for a browser that signed in with the staff PIN. */
export async function hallProfileForPin(): Promise<StaffProfile | null> {
  if (!signedInWithPin() || !hallToken()) return null
  const info = await getHubInfo()
  if (!info.hub || !info.unlocked) {
    // The hub was restarted (it forgets sign-ins) or re-paired: this PIN sign-in is over.
    saveHallToken(null)
    write(STAFF_KEY, null)
    return null
  }
  return hallStaffProfile(info.hub)
}
