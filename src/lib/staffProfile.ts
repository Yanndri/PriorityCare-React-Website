import { supabase } from './supabaseClient'
import { forgetProfile, prepareHallForAdmin, rememberProfile, signOutHall } from './hallHub'

// The signed-in staff member's profile, read from public.users (the
// trusted source of roles). The role is never taken from the login form
// or the URL. These checks only decide where to send the user; the
// backend (requireSuperAdmin) and the database (RLS policies and the
// SECURITY DEFINER functions) enforce what each role may actually do.

export type StaffRole = 'admin' | 'super_admin'

export type StaffProfile = {
  uid: string
  role: StaffRole
  assignedBarangayId: number | null
  // Municipal admin: a super_admin limited to one town (null = sees every town).
  municipalityId?: number | null
  municipalityName?: string
  fullName: string
  email: string
}

export const LOGIN_PATH = '/login'

export function dashboardPathFor(role: StaffRole) {
  return role === 'super_admin' ? '/super-admin' : '/admin'
}

export class StaffAccessError extends Error {}

// Thrown when Supabase can't be reached at all (no internet). Hall mode takes over.
export class OfflineError extends Error {}

const looksOffline = (e: unknown) =>
  !!e && typeof e === 'object' && (
    (e as { name?: string }).name === 'AuthRetryableFetchError' ||
    /failed to fetch|networkerror|load failed|fetch failed/i.test(String((e as { message?: string }).message || ''))
  )

type ProfileRow = {
  uid: string
  role: string
  account_status: string
  assigned_barangay_id: number | null
  assigned_municipality_id: number | null
  f_name: string | null
  l_name: string | null
  email: string | null
}

// Returns null when nobody is signed in. Throws StaffAccessError when the
// signed-in account may not use the staff portal.
// [HOW] Staff roles (RBAC): the role and barangay are read from the database, never from what the browser says.
export async function fetchStaffProfile(): Promise<StaffProfile | null> {
  // getUser() validates the session with Supabase Auth instead of trusting
  // the locally cached session.
  let auth: Awaited<ReturnType<typeof supabase.auth.getUser>>
  try {
    auth = await supabase.auth.getUser()
  } catch (e) {
    if (looksOffline(e)) throw new OfflineError('No internet.')
    throw e
  }
  const { data, error: authError } = auth

  if (authError && looksOffline(authError)) throw new OfflineError('No internet.')
  if (authError || !data.user) return null

  const { data: profile, error } = await supabase
    .from('users')
    .select('uid, role, account_status, assigned_barangay_id, assigned_municipality_id, f_name, l_name, email')
    .eq('uid', data.user.id)
    .maybeSingle<ProfileRow>()

  if (error) {
    if (looksOffline(error)) throw new OfflineError('No internet.')
    throw new Error(`Unable to verify account permissions: ${error.message}`)
  }

  if (!profile) {
    throw new StaffAccessError(
      'No matching user profile was found. Please contact the administrator.',
    )
  }

  if (profile.account_status !== 'active') {
    throw new StaffAccessError('This account is suspended or inactive.')
  }

  if (profile.role !== 'admin' && profile.role !== 'super_admin') {
    throw new StaffAccessError(
      'This portal is for Admin and Super Admin accounts only.',
    )
  }

  if (profile.role === 'admin' && profile.assigned_barangay_id === null) {
    throw new StaffAccessError(
      'Your account has no assigned barangay. Contact the Super Admin.',
    )
  }

  let municipalityName = ''
  if (profile.role === 'super_admin' && profile.assigned_municipality_id != null) {
    const { data: town } = await supabase.from('municipalities')
      .select('municipality_name').eq('municipality_id', profile.assigned_municipality_id).maybeSingle()
    municipalityName = String(town?.municipality_name ?? 'your town')
  }

  const staff: StaffProfile = {
    uid: profile.uid,
    role: profile.role,
    assignedBarangayId: profile.assigned_barangay_id,
    municipalityId: profile.role === 'super_admin' ? profile.assigned_municipality_id ?? null : null,
    municipalityName,
    fullName: [profile.f_name, profile.l_name]
      .filter((part) => part && part.trim())
      .join(' '),
    email: profile.email ?? data.user.email ?? '',
  }

  // Hall mode: remember this admin and get a hub staff token now, while there
  // is internet, so they stay signed in if the internet drops later.
  rememberProfile(staff)
  if (staff.role === 'admin') {
    void supabase.auth.getSession().then(({ data: s }) => {
      if (s.session?.access_token) void prepareHallForAdmin(s.session.access_token)
    })
  }
  return staff
}

export async function signOutStaff() {
  forgetProfile()
  await signOutHall()
  // signOut() also works offline: it clears the saved session on this browser.
  await supabase.auth.signOut().catch(() => undefined)
}
