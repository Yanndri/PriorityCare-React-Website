import { createContext, useContext } from 'react'

// Shared state for Hall mode. The provider that fills it is in hallMode.tsx.

// 'returning': the internet is back, but the hub is still uploading what the hall did.
export type HallModeReason = 'auto' | 'forced' | 'returning' | null

/** What the hub still has to send to the website, while returning. */
export type HallUpload = { waiting: number; failed: number; hubReachable: boolean }

export type HallModeState = {
  /** True while the website should work from the hall hub. */
  on: boolean
  /** Why it is on: 'auto' (internet is down) or 'forced' (button). */
  reason: HallModeReason
  /** Whether the last check reached Supabase. */
  cloudReachable: boolean
  /** While returning: what the hub still has to upload. */
  upload: HallUpload | null
  /** Set for a short while after Hall mode ended on its own: the green "back online" bar. */
  backOnline: { failed: number } | null
  /** Turn Hall mode on by hand. */
  startHallMode: () => void
  /** Turn hand-picked Hall mode off again. */
  leaveHallMode: () => void
}

export const HallModeContext = createContext<HallModeState | null>(null)

export function useHallMode(): HallModeState {
  const value = useContext(HallModeContext)
  if (!value) throw new Error('useHallMode() must be used inside <HallModeProvider>.')
  return value
}
