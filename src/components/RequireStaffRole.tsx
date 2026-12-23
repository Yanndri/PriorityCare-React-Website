import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Navigate } from 'react-router-dom'
import {
  dashboardPathFor,
  fetchStaffProfile,
  LOGIN_PATH,
  OfflineError,
  signOutStaff,
  StaffAccessError,
  type StaffProfile,
  type StaffRole,
} from '../lib/staffProfile'
import { hallProfileForLastAdmin, hallProfileForPin } from '../lib/hallHub'
import { useHallMode } from '../lib/hallModeContext'

type GuardState =
  | { status: 'checking' }
  | { status: 'offline' }
  | { status: 'allowed'; profile: StaffProfile }
  | { status: 'redirect'; to: string }
  | { status: 'error'; message: string }

type RequireStaffRoleProps = {
  role: StaffRole
  children: (profile: StaffProfile) => ReactNode
}

// Route guard for the staff dashboards. It sends a signed-out user to the
// shared login page and a signed-in user with a different role to their own
// dashboard. It is a navigation aid only: protected data is enforced by the
// backend and by Row Level Security, not by this component.
//
// In Hall mode (no internet at the barangay hall) it lets in:
//   - a browser signed in with the hall's staff PIN, or
//   - the admin who signed in online before, if they belong to the hub's barangay.
// Everyone else goes to the login page, which then asks for the staff PIN.
// [HOW] Can someone open the admin page by typing its address? No, this guard sends them away. Even without it, the database (Row Level Security, RLS) shows a login only its own data.
export function RequireStaffRole({ role, children }: RequireStaffRoleProps) {
  const hall = useHallMode()
  const [state, setState] = useState<GuardState>({ status: 'checking' })
  const allowedRef = useRef<StaffProfile | null>(null)

  useEffect(() => {
    let cancelled = false
    const allow = (profile: StaffProfile) => {
      allowedRef.current = profile
      setState({ status: 'allowed', profile })
    }

    async function checkHall() {
      const profile = (await hallProfileForPin()) ?? (await hallProfileForLastAdmin())
      if (cancelled) return
      if (!profile) {
        allowedRef.current = null
        setState({ status: 'redirect', to: LOGIN_PATH })
      } else if (role !== 'admin') {
        // Hall mode only knows the hub's barangay, so everyone uses the admin dashboard.
        setState({ status: 'redirect', to: dashboardPathFor('admin') })
      } else if (allowedRef.current?.uid !== profile.uid) {
        allow(profile)
      }
    }

    function checkOnline() {
      fetchStaffProfile().then(
        (profile) => {
          if (cancelled) return
          if (!profile) setState({ status: 'redirect', to: LOGIN_PATH })
          else if (profile.role !== role) {
            setState({ status: 'redirect', to: dashboardPathFor(profile.role) })
          } else allow(profile)
        },
        (error: unknown) => {
          if (cancelled) return
          if (error instanceof OfflineError) {
            // No internet: Hall mode switches on within a few seconds and this runs again.
            setState({ status: 'offline' })
            return
          }
          if (error instanceof StaffAccessError) {
            // Not a staff account (or suspended): end the session.
            void signOutStaff()
            setState({ status: 'redirect', to: LOGIN_PATH })
            return
          }
          setState({
            status: 'error',
            message: error instanceof Error ? error.message : 'Unable to verify account permissions.',
          })
        },
      )
    }

    if (hall.on) {
      checkHall().catch((error: unknown) => {
        if (cancelled) return
        setState({ status: 'error', message: error instanceof Error ? error.message : 'Unable to reach the hall hub.' })
      })
    } else if (!allowedRef.current) {
      checkOnline()
    }
    // Back online with someone already in: keep them in, without reloading the dashboard.

    return () => {
      cancelled = true
    }
  }, [role, hall.on])

  if (state.status === 'checking') {
    return <div className="dashboard-message">Checking your account…</div>
  }

  if (state.status === 'offline') {
    return <div className="dashboard-message" role="status">No internet. Switching to Hall mode…</div>
  }

  if (state.status === 'redirect') return <Navigate to={state.to} replace />

  if (state.status === 'error') {
    return (
      <div className="dashboard-error" role="alert">
        <h2>Unable to open the dashboard</h2>
        <p>{state.message}</p>
        <p>
          <a href={`${import.meta.env.BASE_URL.replace(/\/$/, '')}${LOGIN_PATH}`}>Return to sign in</a>
        </p>
      </div>
    )
  }

  return <>{children(state.profile)}</>
}
