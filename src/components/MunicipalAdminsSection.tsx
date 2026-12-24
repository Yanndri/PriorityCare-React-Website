// [MUNICIPAL-ADMIN] Municipal admins (Dec 2026): one per town, sees only that town's barangays.
// Shown on the Super Admin's Admin Accounts page. Server side: supabase/functions/super-admin
// (routes /municipal-admins), which refuses anyone but the system Super Admin.
import { useEffect, useRef, useState, type FormEvent } from 'react'
import {
  createMunicipalAdmin,
  listMunicipalAdmins,
  setMunicipalAdminStatus,
  type MunicipalAdmin,
  type Municipality,
} from '../api/superAdminApi'
import { SidePanel } from './SidePanel'

const emptyForm = { municipality_id: '', email: '', password: '', f_name: '', m_name: '', l_name: '', contact_no: '' }

export function MunicipalAdminsSection() {
  const [admins, setAdmins] = useState<MunicipalAdmin[]>([])
  const [towns, setTowns] = useState<Municipality[]>([])
  const [loadError, setLoadError] = useState('')
  const [showCreate, setShowCreate] = useState(false)
  const [busyUid, setBusyUid] = useState<string | null>(null)

  const reload = async () => {
    try {
      const data = await listMunicipalAdmins()
      setAdmins(data.municipal_admins)
      setTowns(data.municipalities)
      setLoadError('')
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : 'Unable to load municipal admins.')
    }
  }
  useEffect(() => { void reload() }, [])

  const townName = (id: number) => towns.find((t) => t.municipality_id === id)?.municipality_name ?? `Town ${id}`

  const toggle = async (a: MunicipalAdmin) => {
    const next = a.account_status === 'active' ? 'suspended' : 'active'
    if (!window.confirm(`${next === 'suspended' ? 'Suspend' : 'Reactivate'} ${a.email}?`)) return
    setBusyUid(a.uid)
    try {
      await setMunicipalAdminStatus(a.uid, next)
      await reload()
    } catch (err) {
      window.alert(err instanceof Error ? err.message : 'Unable to update the account.')
    } finally {
      setBusyUid(null)
    }
  }

  return (
    <>
      <section className="super-admin-section">
        <div className="section-header">
          <div>
            <h2>Municipal Admins</h2>
            <p>One admin per town. A municipal admin sees every barangay in their town and nothing outside it.</p>
          </div>
          <button type="button" className="verify-button" aria-expanded={showCreate} onClick={() => setShowCreate((o) => !o)}>
            {showCreate ? 'Close form' : 'Create Municipal Admin'}
          </button>
        </div>
        {loadError && <p role="alert" className="dashboard-error">{loadError}</p>}
        <div className="super-admin-table-wrap">
          <table className="super-admin-table">
            <thead>
              <tr><th>Name</th><th>Email</th><th>Town</th><th>Status</th><th>Actions</th></tr>
            </thead>
            <tbody>
              {admins.map((a) => (
                <tr key={a.uid}>
                  <td>{[a.f_name, a.l_name].filter(Boolean).join(' ') || '—'}</td>
                  <td>{a.email}</td>
                  <td>{townName(a.assigned_municipality_id)}</td>
                  <td>{a.account_status === 'active' ? 'Active' : 'Suspended'}</td>
                  <td>
                    <button type="button" disabled={busyUid === a.uid} onClick={() => void toggle(a)}>
                      {a.account_status === 'active' ? 'Suspend' : 'Reactivate'}
                    </button>
                  </td>
                </tr>
              ))}
              {admins.length === 0 && !loadError && <tr><td colSpan={5}>No municipal admins yet.</td></tr>}
            </tbody>
          </table>
        </div>
      </section>
      {showCreate && (
        <SidePanel title="Create municipal admin" onClose={() => setShowCreate(false)}>
          <CreateMunicipalAdminForm towns={towns} onCreated={reload} />
        </SidePanel>
      )}
    </>
  )
}

function CreateMunicipalAdminForm({ towns, onCreated }: { towns: Municipality[]; onCreated: () => Promise<void> }) {
  const [form, setForm] = useState(emptyForm)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [success, setSuccess] = useState('')
  const inFlight = useRef(false)
  const update = (field: keyof typeof emptyForm) => (e: { target: { value: string } }) =>
    setForm((cur) => ({ ...cur, [field]: e.target.value }))

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (inFlight.current) return
    setError('')
    setSuccess('')
    if (!form.municipality_id) { setError('Please select a town.'); return }
    if (form.password.length < 8) { setError('Password must be at least 8 characters long.'); return }
    inFlight.current = true
    setSubmitting(true)
    try {
      const result = await createMunicipalAdmin({
        municipality_id: Number(form.municipality_id),
        email: form.email.trim(),
        password: form.password,
        f_name: form.f_name.trim(),
        m_name: form.m_name.trim() || undefined,
        l_name: form.l_name.trim(),
        contact_no: form.contact_no.trim(),
      })
      const town = towns.find((t) => t.municipality_id === Number(form.municipality_id))?.municipality_name ?? 'the town'
      setSuccess(`Municipal admin ${result.municipal_admin?.email ?? form.email.trim()} created for ${town}.`)
      setForm(emptyForm)
      await onCreated()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to create the municipal admin.')
    } finally {
      inFlight.current = false
      setSubmitting(false)
    }
  }

  return (
    <section className="super-admin-section create-admin-section">
      <form className="create-admin-form" onSubmit={(e) => void submit(e)}>
        <label className="create-admin-field">
          <span>Town *</span>
          <select value={form.municipality_id} onChange={update('municipality_id')} required>
            <option value="" disabled>Select a town</option>
            {towns.map((t) => <option key={t.municipality_id} value={t.municipality_id}>{t.municipality_name}</option>)}
          </select>
        </label>
        <label className="create-admin-field">
          <span>Email *</span>
          <input type="email" value={form.email} onChange={update('email')} maxLength={100} required autoComplete="off" />
        </label>
        <label className="create-admin-field">
          <span>Password * (min. 8 characters)</span>
          <input type="password" value={form.password} onChange={update('password')} minLength={8} maxLength={72} required autoComplete="new-password" />
        </label>
        <label className="create-admin-field">
          <span>Mobile number *</span>
          <input type="tel" value={form.contact_no} onChange={update('contact_no')} maxLength={50} required />
        </label>
        <label className="create-admin-field">
          <span>First Name *</span>
          <input type="text" value={form.f_name} onChange={update('f_name')} maxLength={100} required />
        </label>
        <label className="create-admin-field">
          <span>Middle Name</span>
          <input type="text" value={form.m_name} onChange={update('m_name')} maxLength={100} />
        </label>
        <label className="create-admin-field">
          <span>Last Name *</span>
          <input type="text" value={form.l_name} onChange={update('l_name')} maxLength={100} required />
        </label>
        {error && <p role="alert" className="create-admin-message dashboard-error">{error}</p>}
        {success && <p role="status" className="create-admin-message create-admin-success">{success}</p>}
        <div className="create-admin-actions">
          <button type="submit" disabled={submitting || towns.length === 0}>{submitting ? 'Creating...' : 'Create Municipal Admin'}</button>
        </div>
      </form>
    </section>
  )
}
