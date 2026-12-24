import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { HallModeContext, type HallModeReason, type HallUpload } from './hallModeContext'
import { hubFetch } from './hallHub'

// Hall mode: when the website runs on the barangay hall laptop and the
// internet is down, it keeps working from the hall WiFi hub instead of
// Supabase. This file only decides WHEN the website is in Hall mode:
//   - automatically, when Supabase cannot be reached for OFFLINE_AFTER_MS
//   - by hand, with the "Use hall mode" button (kept across page reloads)
// Pages ask useHallMode() (hallModeContext.ts) and switch where they read their data from.

const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL as string | undefined
const SUPABASE_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined

const CHECK_EVERY_MS = 5000 // how often to check the internet
const CHECK_TIMEOUT_MS = 4000 // a check that takes longer than this counts as failed
const OFFLINE_AFTER_MS = 10000 // no answer from Supabase for this long = Hall mode
const FORCED_KEY = 'pc.hallMode.forced'
const UPLOAD_CHECK_MS = 3000 // while returning: how often to ask the hub how much is left
const BACK_ONLINE_SHOW_MS = 10000 // how long the green "back online" bar stays


function readForced() {
  try {
    return localStorage.getItem(FORCED_KEY) === '1'
  } catch {
    return false
  }
}

function writeForced(value: boolean) {
  try {
    if (value) localStorage.setItem(FORCED_KEY, '1')
    else localStorage.removeItem(FORCED_KEY)
  } catch {
    // Private browsing: Hall mode just won't survive a reload.
  }
}

// One quick question to Supabase: "are you there?". Any answer from the
// server (even an error code) means the internet works; only a network
// failure or a timeout means it doesn't.
async function canReachCloud(): Promise<boolean> {
  if (!SUPABASE_URL) return false
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return false
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), CHECK_TIMEOUT_MS)
  try {
    await fetch(`${SUPABASE_URL.replace(/\/$/, '')}/auth/v1/health`, {
      headers: SUPABASE_KEY ? { apikey: SUPABASE_KEY } : undefined,
      cache: 'no-store',
      signal: controller.signal,
    })
    return true
  } catch {
    return false
  } finally {
    clearTimeout(timer)
  }
}

type HubUploadState = {
  reports: Array<{ kind: string; status: string }>
  db: { tables?: Record<string, number> }
}

// How much the hub still has to send to the website: new SOS and cancels,
// staff answers and check-ins, and rescue team updates.
async function hubUploadLeft(): Promise<HallUpload> {
  try {
    const s = await hubFetch<HubUploadState>('/api/state', { timeoutMs: 4000 })
    const t = s.db.tables ?? {}
    const queued = s.reports.filter((r) => r.status === 'queued').length
    return {
      waiting: queued + (t.hall_pending || 0) + (t.team_pending || 0),
      failed: s.reports.filter((r) => r.status === 'failed').length + (t.hall_failed || 0) + (t.team_failed || 0),
      hubReachable: true,
    }
  } catch {
    // Hub not running: nothing here can be uploaded, so there is nothing to wait for.
    return { waiting: 0, failed: 0, hubReachable: false }
  }
}

// [HOW] Website with no internet (Hall mode): after 10 s without the online database, the website reads from the hall laptop instead. It checks the internet every 5 s.
export function HallModeProvider({ children }: { children: ReactNode }) {
  const [forced, setForced] = useState(readForced)
  const [cloudReachable, setCloudReachable] = useState(true)
  const [cloudDown, setCloudDown] = useState(false)
  // Auto Hall mode keeps going after the internet is back until the hub has uploaded.
  const [returning, setReturning] = useState(false)
  const [upload, setUpload] = useState<HallUpload | null>(null)
  const [backOnline, setBackOnline] = useState<{ failed: number } | null>(null)
  const lastOk = useRef(0)
  const wasDown = useRef(false)

  useEffect(() => {
    let stopped = false
    let running = false
    lastOk.current = Date.now()

    async function check() {
      if (running || stopped) return
      running = true
      const ok = await canReachCloud()
      running = false
      if (stopped) return
      setCloudReachable(ok)
      if (ok) {
        lastOk.current = Date.now()
        // It was down: wait for the hub to upload before switching back.
        if (wasDown.current) setReturning(true)
        wasDown.current = false
        setCloudDown(false)
      } else if (Date.now() - lastOk.current >= OFFLINE_AFTER_MS) {
        wasDown.current = true
        setCloudDown(true)
        setReturning(false)
        setBackOnline(null)
      }
    }

    void check()
    const timer = setInterval(() => void check(), CHECK_EVERY_MS)
    // The browser knows the moment WiFi drops or comes back: check right away.
    const onChange = () => void check()
    window.addEventListener('online', onChange)
    window.addEventListener('offline', onChange)
    return () => {
      stopped = true
      clearInterval(timer)
      window.removeEventListener('online', onChange)
      window.removeEventListener('offline', onChange)
    }
  }, [])

  // Returning: ask the hub to upload now, then watch until nothing is left.
  useEffect(() => {
    if (!returning || cloudDown) return
    let stopped = false
    void hubFetch('/api/sync', { body: {}, timeoutMs: 20000 }).catch(() => undefined)
    async function watch() {
      const left = await hubUploadLeft()
      if (stopped) return
      setUpload(left)
      if (left.waiting === 0) {
        setReturning(false)
        setUpload(null)
        setBackOnline({ failed: left.failed })
      }
    }
    void watch()
    const timer = setInterval(() => void watch(), UPLOAD_CHECK_MS)
    return () => { stopped = true; clearInterval(timer) }
  }, [returning, cloudDown])

  // The green bar goes away by itself.
  useEffect(() => {
    if (!backOnline) return
    const t = setTimeout(() => setBackOnline(null), BACK_ONLINE_SHOW_MS)
    return () => clearTimeout(t)
  }, [backOnline])

  const startHallMode = useCallback(() => {
    writeForced(true)
    setForced(true)
  }, [])

  const leaveHallMode = useCallback(() => {
    writeForced(false)
    setForced(false)
  }, [])

  // Hand-picked wins; otherwise Hall mode follows the internet, and stays on
  // after it comes back until the hub has uploaded what the hall did.
  const on = forced || cloudDown || returning
  const reason: HallModeReason = forced ? 'forced' : cloudDown ? 'auto' : returning ? 'returning' : null

  return (
    <HallModeContext.Provider value={{ on, reason, cloudReachable, upload: returning ? upload : null,
      backOnline: on ? null : backOnline, startHallMode, leaveHallMode }}>
      {children}
    </HallModeContext.Provider>
  )
}
