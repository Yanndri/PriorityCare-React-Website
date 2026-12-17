
import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { supabase } from '../lib/supabaseClient'
import { Icon } from '../components/Icon'
import { HallModeBar } from '../components/HallModeBar'
import { HallSignIn } from '../components/HallSignIn'
import { useHallMode } from '../lib/hallModeContext'
import logo from '../assets/prioritycare-logo.png'
import {
  dashboardPathFor,
  fetchStaffProfile,
  StaffAccessError,
} from '../lib/staffProfile'

// One shared sign-in page for Admin and Super Admin accounts. The role is
// read from public.users after Supabase Auth succeeds; the form never asks
// for it.
export function LoginPage() {
  const navigate = useNavigate()
  const hall = useHallMode()

  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)

  async function handleLogin(
    event: React.FormEvent<HTMLFormElement>,
  ) {
    event.preventDefault()
    setError('')
    setLoading(true)

    try {
      const { data, error: loginError } =
        await supabase.auth.signInWithPassword({
          email: email.trim(),
          password,
        })

      if (loginError || !data.user) {
        throw new Error('Invalid email or password.')
      }

      let profile
      try {
        profile = await fetchStaffProfile()
      } catch (profileError) {
        await supabase.auth.signOut()
        throw profileError
      }

      if (!profile) {
        await supabase.auth.signOut()
        throw new StaffAccessError('Unable to start your session. Please try again.')
      }

      navigate(dashboardPathFor(profile.role), { replace: true })
    } catch (err) {
      setError(
        err instanceof Error
          ? err.message
          : 'Unable to sign in. Please try again.',
      )
    } finally {
      setLoading(false)
    }
  }

  return (
    <>
      <HallModeBar atLogin />
      <main className="login-page">
        <section className="login-hero">
          <div className="meta">Staff portal</div>
          <h1>Priority care for every resident</h1>
          <p className="login-hero-sub">Disaster response for every barangay</p>
          <ul className="login-facts" aria-label="What the portal covers">
            <li><Icon name="users" />Resident records</li>
            <li><Icon name="building" />Evacuation centers</li>
            <li><Icon name="siren-on" />Rescue dispatch</li>
          </ul>
        </section>

        {hall.on ? <HallSignIn /> : (
        <form className="login-card" onSubmit={handleLogin}>
          <div className="login-card-head">
            <span className="login-mark" aria-hidden="true">
              <img className="brand-logo" src={logo} alt="" />
            </span>
            <strong>PriorityCare</strong>
          </div>

          <h2>Staff login</h2>
          <p className="login-note">
            Admin and Super Admin accounts sign in here. You will be taken to the dashboard for your role.
          </p>

          <label htmlFor="email">Email</label>
          <input
            id="email"
            type="email"
            autoComplete="username"
            required
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />

          <label htmlFor="password">Password</label>
          <input
            id="password"
            type="password"
            autoComplete="current-password"
            required
            value={password}
            onChange={(event) => setPassword(event.target.value)}
          />

          {error && (
            <p role="alert" className="login-error">
              {error}
            </p>
          )}

          <button type="submit" className="primary-button login-submit" disabled={loading}>
            <Icon name="arrow-small-right" />
            {loading ? 'Signing in…' : 'Sign in'}
          </button>
          <div className="login-hall">
            <p className="login-hall-note">No internet at the barangay hall?</p>
            <button type="button" className="login-hall-button" onClick={hall.startHallMode}>
              <Icon name="home" />
              Use hall mode
            </button>
          </div>
        </form>
        )}
      </main>
    </>
  )
}
