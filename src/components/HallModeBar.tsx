import { useHallMode } from '../lib/hallModeContext'
import { Icon } from './Icon'
import { signedInWithPin } from '../lib/hallHub'

const things = (n: number) => `${n} ${n === 1 ? 'thing' : 'things'}`

// The bar on every page while the website works from the hall hub, so staff
// always know they are seeing the hall's offline copy. Yellow while offline,
// green while the internet is back and the hub is uploading, and for a short
// while after the website is back to normal.
export function HallModeBar({ atLogin = false }: { atLogin?: boolean }) {
  const hall = useHallMode()

  if (!hall.on && hall.backOnline) {
    return (
      <div className="hall-mode-bar hall-mode-bar-back" role="status">
        <Icon name="check" className="hall-mode-bar-icon" />
        <span className="hall-mode-bar-text">
          <strong>Back online.</strong>{' '}
          {hall.backOnline.failed
            ? `Everything else from the hall was uploaded. ${things(hall.backOnline.failed)} could not upload: check the hub screen (localhost:8787).`
            : 'Everything from the hall was uploaded. The website is back to normal.'}
        </span>
      </div>
    )
  }
  if (!hall.on) return null

  // On the login page nobody is signed in yet (an old PIN sign-in may be left over).
  const pin = !atLogin && signedInWithPin()

  if (hall.reason === 'returning') {
    const left = hall.upload?.waiting
    return (
      <div className="hall-mode-bar hall-mode-bar-back" role="status">
        <Icon name="clock" className="hall-mode-bar-icon" />
        <span className="hall-mode-bar-text">
          <strong>Internet is back.</strong>{' '}
          {left == null
            ? 'Checking what the hall hub still has to upload…'
            : `The hall hub is uploading ${things(left)}. The website switches back to normal when it is done.`}
        </span>
      </div>
    )
  }

  const internetBack = hall.cloudReachable && hall.reason === 'forced'
  return (
    <div className="hall-mode-bar" role="status">
      <Icon name="home" className="hall-mode-bar-icon" />
      <span className="hall-mode-bar-text">
        <strong>Hall mode: offline, using the hall&apos;s copy.</strong>{' '}
        {pin
          ? internetBack
            ? 'The internet works again. Sign out, then sign in with your email to use the full website.'
            : 'Signed in with the hall staff PIN. Sign out to use an email account.'
          : hall.reason === 'forced'
            ? internetBack ? 'You turned this on. The internet works, so you can leave Hall mode.' : 'You turned this on.'
            : 'The internet is down. New SOS still arrive through the hall WiFi.'}
      </span>
      {hall.reason === 'forced' && !pin && (
        <button type="button" className="hall-mode-bar-button" onClick={hall.leaveHallMode}>
          Leave hall mode
        </button>
      )}
    </div>
  )
}
