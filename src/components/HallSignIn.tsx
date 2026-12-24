import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import logo from '../assets/prioritycare-logo.png'
import { Icon } from './Icon'
import { hallProfileForLastAdmin, hallProfileForPin, signInWithPin } from '../lib/hallHub'
import { useHallMode } from '../lib/hallModeContext'
import { dashboardPathFor, type StaffProfile } from '../lib/staffProfile'

// The sign-in card in Hall mode (no internet at the barangay hall).
// Staff type the same staff PIN as the hall hub screen. An admin who signed in
// online on this laptop before can carry on without the PIN.
export function HallSignIn() {
  const navigate = useNavigate()
  const hall = useHallMode()
  const [pin, setPin] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [lastAdmin, setLastAdmin] = useState<StaffProfile | null>(null)

  useEffect(() => {
    let cancelled = false
    // A PIN sign-in that still works goes straight in; an old one is forgotten.
    hallProfileForPin()
      .then((p) => {
        if (cancelled) return null
        if (p) { navigate(dashboardPathFor('admin'), { replace: true }); return null }
        return hallProfileForLastAdmin()
      })
      .then(
        (p) => { if (!cancelled && p) setLastAdmin(p) },
        () => undefined, // the PIN form below still shows the hub error when used
      )
    return () => { cancelled = true }
  }, [navigate])

  async function handlePin(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setError('')
    setLoading(true)
    try {
      await signInWithPin(pin.trim())
      // Stay in Hall mode while signed in with the PIN, even if the internet comes back.
      hall.startHallMode()
      navigate(dashboardPathFor('admin'), { replace: true })
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to sign in. Please try again.')
      setPin('')
    } finally {
      setLoading(false)
    }
  }

  return (
    <form className="login-card" onSubmit={handlePin}>
      <div className="login-card-head">
        <span className="login-mark" aria-hidden="true">
          <img className="brand-logo" src={logo} alt="" />
        </span>
        <strong>PriorityCare</strong>
      </div>

      <h2>Hall mode sign-in</h2>
      <p className="login-note">
        No internet, so email sign-in can&apos;t work. Type the hall&apos;s staff PIN, the same one as the WiFi hub screen.
      </p>

      {lastAdmin && (
        <button
          type="button"
          className="login-hall-button login-hall-continue"
          onClick={() => navigate(dashboardPathFor('admin'), { replace: true })}
        >
          <Icon name="user" />
          Continue as {lastAdmin.fullName || lastAdmin.email}
        </button>
      )}

      <label htmlFor="hall-pin">Staff PIN</label>
      <input
        id="hall-pin"
        type="password"
        inputMode="numeric"
        autoComplete="off"
        pattern="[0-9]{4,8}"
        title="4 to 8 numbers"
        required
        value={pin}
        onChange={(event) => setPin(event.target.value.replace(/\D/g, '').slice(0, 8))}
      />

      {error && (
        <p role="alert" className="login-error">
          {error}
        </p>
      )}

      <button type="submit" className="primary-button login-submit" disabled={loading}>
        <Icon name="arrow-small-right" />
        {loading ? 'Checking…' : 'Sign in with PIN'}
      </button>

      {hall.reason === 'forced' && (
        <div className="login-hall">
          <button type="button" className="login-hall-button" onClick={hall.leaveHallMode}>
            Sign in with email instead
          </button>
        </div>
      )}
    </form>
  )
}
