import { useEffect, useMemo, useRef, useState } from 'react'
import { MapContainer, Marker, Popup, CircleMarker, Tooltip, useMap, useMapEvents } from 'react-leaflet'
import { MapTiles } from '../components/MapTiles'
import type { MapPin } from '../lib/showOnMap'
import * as L from 'leaflet'
import 'leaflet/dist/leaflet.css'
import { hasSupabaseConfig, supabase } from '../lib/supabaseClient'
import { useLiveSignal } from '../lib/useLiveSignal'
import { useHallMode } from '../lib/hallModeContext'
import { hubFetch } from '../lib/hallHub'
import type { EvacuationCenter, Resident } from '../types/dashboard'
import { HazardPinsLayer } from '../components/HazardPinsLayer'
import { DisasterEventMarkers } from '../components/DisasterEventMarkers'
import { SpatialHeatmapLayer } from '../components/SpatialHeatmapLayer'
import { TriagePinsLayer } from '../components/TriagePinsLayer'
import { Icon } from '../components/Icon'
import { MapFocus } from '../components/MapFocus'
import { StartOnBarangay } from '../components/StartOnBarangay'
import { useBarangayView, COVERAGE_MAP_LIMITS, COVERAGE_BOUNDS } from '../lib/barangayCenters'

// A little room around Cordova, so a pin's info box near the edge can open without the
// map fighting the border (it used to pan up, get pushed back, and land somewhere else).
const MAP_LIMITS = { ...COVERAGE_MAP_LIMITS, maxBounds: L.latLngBounds(COVERAGE_BOUNDS).pad(0.25), maxBoundsViscosity: 1 }
import { buildTriagePins, TRIAGE_LEVELS, TRIAGE_ORDER } from '../utils/triagePins'
import type { TriageLevel } from '../utils/triagePins'
import { HEAT_RAMPS } from '../utils/spatialHeatmap'

// The Map page: the map on the left, and one panel on the right that
// says what is on the map and lets staff turn each thing on or off.
// An admin's map opens zoomed on their own barangay; the super admin's on all barangays.

type GeoMapPageProps = {
  pin?: MapPin | null // opened from a "See on map" button: center here and mark it
  residents?: Resident[]
  centers?: EvacuationCenter[]
  focusBarangayId?: number | null // the barangay in scope; null = all barangays
  isSuperAdmin?: boolean
  assignedBarangayName?: string | null // an admin's own barangay (the map opens on it)
}

type SosAlert = {
  alert_id: string
  resident_uid?: string | null
  alert_type?: string | null
  alert_level?: number | null
  latitude?: number | string | null
  longitude?: number | string | null
  headcount?: number | null
  note?: string | null
  created_at?: string | null
  sender?: string | null // Hall mode: who sent it, from the hall hub
}

const SOS_TYPES: Record<string, { label: string; icon: string }> = {
  FLOOD: { label: 'Flood', icon: 'water' },
  FIRE: { label: 'Fire', icon: 'flame' },
  MEDICAL: { label: 'Medical emergency', icon: 'heart-rate' },
  TRAPPED: { label: 'Trapped', icon: 'exclamation' },
  OTHER: { label: 'Other emergency', icon: 'siren-on' },
}
const SOS_LEVELS: Record<number, string> = { 3: 'Critical', 2: 'High', 1: 'Moderate' }

// Leaflet's default marker images live on a CDN.
delete (L.Icon.Default.prototype as L.Icon.Default & { _getIconUrl?: unknown })._getIconUrl
L.Icon.Default.mergeOptions({
  iconRetinaUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon-2x.png',
  iconUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-icon.png',
  shadowUrl: 'https://unpkg.com/leaflet@1.9.4/dist/images/marker-shadow.png',
})

const centerIcon = L.divIcon({
  className: 'map-center-icon',
  html: '<span class="map-center-pin"><i class="fi fi-rs-building" aria-hidden="true"></i></span>',
  iconSize: [32, 32],
  iconAnchor: [16, 16],
  popupAnchor: [0, -16],
})

const sosIcons = new Map<string, L.DivIcon>()
function sosIcon(level: number, type: string) {
  const key = `${level}-${type}`
  let icon = sosIcons.get(key)
  if (!icon) {
    const size = level >= 3 ? 46 : 38
    icon = L.divIcon({
      className: 'sos-marker-icon',
      html: `<span class="sos-marker sos-level-${level}" style="width:${size}px;height:${size}px">`
        + `<i class="fi fi-rs-${(SOS_TYPES[type] ?? SOS_TYPES.OTHER).icon}" aria-hidden="true"></i></span>`,
      iconSize: [size, size],
      iconAnchor: [size / 2, size / 2],
      popupAnchor: [0, -size / 2],
    })
    sosIcons.set(key, icon)
  }
  return icon
}

function timeAgo(iso?: string | null) {
  if (!iso) return null
  const minutes = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000))
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.round(minutes / 60)
  return hours < 48 ? `${hours} h ago` : `${Math.round(hours / 24)} days ago`
}

async function loadActiveSos(barangayId: number | null): Promise<SosAlert[]> {
  if (!hasSupabaseConfig) return []
  const { data, error } = await supabase
    .from('sos_alerts')
    .select('alert_id, resident_uid, alert_type, alert_level, latitude, longitude, headcount, note, created_at, barangay_id')
    .eq('status', 'active')
  if (error) throw error
  // Only the barangay in scope (SOS filed there).
  if (barangayId != null) return (data ?? []).filter((a) => a.barangay_id === barangayId)
  return data ?? []
}

// Hall mode: the SOS and the rescue teams' last positions, from the hall hub.
type HubTeamPosition = { rescuer_uid: string; name: string | null; team_name: string | null; lat: number; lng: number; at_ms: number }
type HubMapState = {
  reports: Array<{ id: string; kind: string; uid?: string; type?: string; lat?: number | null; lng?: number | null; headcount?: number | null
    who?: { found: boolean; name?: string | null; visitor?: boolean; barangay?: string | null }
    note?: string; received_ms: number; status: string; hall?: { status: string } | null; team?: { status: string } | null; web?: { status: string } | null }>
  positions: HubTeamPosition[]
}
async function loadHallMap(): Promise<{ sos: SosAlert[]; teams: HubTeamPosition[] }> {
  const s = await hubFetch<HubMapState>('/api/state')
  const open = s.reports.filter((r) => r.kind !== 'cancel' && ['queued', 'synced'].includes(r.status)
    && r.hall?.status !== 'rescued' && !['resolved', 'cancelled'].includes(r.web?.status || '') && !['rescued', 'brought'].includes(r.team?.status || ''))
  return {
    sos: open.map((r) => ({ alert_id: r.id, resident_uid: r.uid, alert_type: r.type, alert_level: null, latitude: r.lat,
      longitude: r.lng, headcount: r.headcount, note: r.note || null, created_at: new Date(r.received_ms).toISOString(),
      // [HUB-VISITORS] People of other barangays are not in the website's Hall mode list, but the hub knows them.
      sender: r.who?.found ? `${r.who.name}${r.who.visitor ? ` (visitor from ${r.who.barangay})` : ''}` : null })),
    teams: s.positions,
  }
}

const teamIcon = L.divIcon({ className: 'map-team-pin', html: '<span>🚑</span>', iconSize: [28, 28], iconAnchor: [14, 14] })
// The same pin drawn just left of its spot, when a team stands on an SOS pin.
const teamBesideIcon = L.divIcon({ className: 'map-team-pin', html: '<span>🚑</span>', iconSize: [28, 28], iconAnchor: [50, 14] })

// [HOW] Rescuer and SOS at the same place: the team pin moves to the side of the SOS pin, so both can be seen at any zoom.
function TeamPins({ teams, sos }: { teams: HubTeamPosition[]; sos: SosAlert[] }) {
  const map = useMap()
  const [zoom, setZoom] = useState(() => map.getZoom())
  useMapEvents({ zoomend: () => setZoom(map.getZoom()) })
  const spots = sos.map((r) => map.project([Number(r.latitude), Number(r.longitude)], zoom))
  return teams.map((t) => {
    const at = map.project([t.lat, t.lng], zoom)
    const beside = spots.some((s) => s.distanceTo(at) < 34) // the two pins would overlap
    return (
      <Marker key={`team-${t.rescuer_uid}`} position={[t.lat, t.lng]} icon={beside ? teamBesideIcon : teamIcon} zIndexOffset={2000}>
        <Tooltip direction="top" offset={[beside ? -36 : 0, -12]}>
          {t.team_name || 'Rescue team'}{t.name ? ` (${t.name})` : ''} · {timeAgo(new Date(t.at_ms).toISOString())}
        </Tooltip>
      </Marker>
    )
  })
}

export function GeoMapPage({ residents = [], centers = [], focusBarangayId = null, isSuperAdmin = false, assignedBarangayName = null, pin = null }: GeoMapPageProps) {
  const barangayView = useBarangayView(focusBarangayId)
  const view: { center: [number, number]; zoom: number } = pin ? { center: [pin.lat, pin.lng], zoom: 18 } : barangayView
  const [sos, setSos] = useState<SosAlert[]>([])
  const hall = useHallMode()
  const [teams, setTeams] = useState<HubTeamPosition[]>([])

  // What is switched on. Everything starts on except the heatmap.
  const [levels, setLevels] = useState<Record<TriageLevel, boolean>>({ red: true, yellow: true, green: true })
  const [show, setShow] = useState({ sos: true, centers: true, hazards: true, disasters: true })
  const [heat, setHeat] = useState<'off' | 'vulnerability' | 'incidents'>('off')
  const toggle = (key: keyof typeof show) => setShow(s => ({ ...s, [key]: !s[key] }))

  useEffect(() => {
    let active = true
    if (hall.on) {
      // No internet: the hall hub has the SOS. Look again every 5 seconds.
      const load = () => loadHallMap().then(m => { if (active) { setSos(m.sos); setTeams(m.teams) } }).catch(() => undefined)
      void load()
      const timer = setInterval(load, 5000)
      return () => { active = false; clearInterval(timer) }
    }
    loadActiveSos(focusBarangayId).then(rows => { if (active) setSos(rows) }).catch(() => undefined)
    return () => { active = false }
  }, [focusBarangayId, hall.on])
  useLiveSignal(['sos', 'tickets'], () => { loadActiveSos(focusBarangayId).then(setSos).catch(() => undefined) }, !hall.on)

  // Make the map fill the window below where it starts, so the page does not scroll.
  // Re-measured whenever the page above it changes size (e.g. the scope bar finishes loading).
  const fitRef = useRef<HTMLDivElement | null>(null)
  const [height, setHeight] = useState(500)
  useEffect(() => {
    const fit = () => {
      const top = (fitRef.current?.getBoundingClientRect().top ?? 0) + window.scrollY
      setHeight(Math.max(380, window.innerHeight - top - 16))
    }
    fit()
    const watch = new ResizeObserver(fit)
    watch.observe(document.body)
    window.addEventListener('resize', fit)
    return () => { watch.disconnect(); window.removeEventListener('resize', fit) }
  }, [])
  // The filter panel can be folded away to give the map the full width (remembered per browser).
  const [sideOpen, setSideOpen] = useState(() => { try { return localStorage.getItem('pc.mapSide') !== 'closed' } catch { return true } })
  const toggleSide = () => setSideOpen((open) => {
    try { localStorage.setItem('pc.mapSide', open ? 'closed' : 'open') } catch { /* private window */ }
    return !open
  })

  const triage = useMemo(() => buildTriagePins(residents), [residents])
  const openCenters = centers.filter(c => Number.isFinite(c.gpsLat) && Number.isFinite(c.gpsLong) && c.status.toLowerCase() !== 'closed')
  const sosOnMap = sos.filter(r => r.latitude != null && r.longitude != null
    && Number.isFinite(Number(r.latitude)) && Number.isFinite(Number(r.longitude)))
  const householdPins = triage.pins

  return (
    <section className="map-page">
        <div className={`map-layout${sideOpen ? '' : ' side-closed'}`} ref={fitRef} style={{ height }}>
          <div className="map-frame">
            {/* Smoother zoom: half steps on the mouse wheel, and hazard/disaster circles drawn on one canvas. */}
            <MapContainer {...MAP_LIMITS} center={view.center} zoom={view.zoom} scrollWheelZoom
              zoomSnap={0.5} zoomDelta={0.5} wheelPxPerZoomLevel={90} wheelDebounceTime={30} preferCanvas
              style={{ width: '100%', height: '100%' }}>
              <MapFocus center={view.center} zoom={view.zoom} />
              <RefitOnResize trigger={`${sideOpen}-${height}`} />
              <MapTiles />

              {!pin && <StartOnBarangay name={isSuperAdmin ? null : assignedBarangayName} />}
              {pin && <CircleMarker center={[pin.lat, pin.lng]} radius={14} pathOptions={{ color: '#c81e1e', weight: 3, fillOpacity: 0.15 }}>
                <Tooltip permanent direction="top" offset={[0, -14]}>{pin.label}</Tooltip>
              </CircleMarker>}
              {heat !== 'off' && <SpatialHeatmapLayer residents={residents} kind={heat} />}
              {show.disasters && !hall.on && <DisasterEventMarkers />}
              {show.hazards && !hall.on && <HazardPinsLayer />}
              {hall.on && <TeamPins teams={teams} sos={show.sos ? sosOnMap : []} />}
              <TriagePinsLayer pins={householdPins.filter(p => levels[p.triage])} />

              {show.centers && openCenters.map(center => (
                <Marker key={`center-${center.id ?? center.name}`} position={[center.gpsLat!, center.gpsLong!]} icon={centerIcon}>
                  <Popup>
                    <strong>{center.name}</strong><br />
                    {center.occupancyKnown ? `${center.occupied} / ${center.capacity} people` : 'Evacuation center'}
                  </Popup>
                </Marker>
              ))}

              {show.sos && sosOnMap.map(request => {
                const type = (request.alert_type ?? 'OTHER').toUpperCase()
                const level = request.alert_level ?? 1
                const typeInfo = SOS_TYPES[type] ?? SOS_TYPES.OTHER
                const resident = residents.find(r => String(r.id) === String(request.resident_uid))
                const sent = timeAgo(request.created_at)
                return (
                  <Marker key={request.alert_id} position={[Number(request.latitude), Number(request.longitude)]}
                    icon={sosIcon(level, type)} zIndexOffset={1000 + level * 100}>
                    <Popup className="sos-popup">
                      <div className="sos-popup-banner"><Icon name="siren-on" /> EMERGENCY SOS</div>
                      <div className="sos-popup-body">
                        <strong className="sos-popup-type"><Icon name={typeInfo.icon} /> {typeInfo.label}</strong>
                        <span className={`sos-popup-level sos-level-${level}`}>{SOS_LEVELS[level] ?? `Level ${level}`} priority</span>
                        <p><Icon name="user" /> {resident?.name ?? request.sender ?? 'Resident outside your loaded barangay'}</p>
                        {request.headcount != null && <p><Icon name="users" /> {request.headcount} {request.headcount === 1 ? 'person' : 'people'} need help</p>}
                        {request.note && <p><Icon name="comment" /> {request.note}</p>}
                        {sent && <p><Icon name="clock" /> Sent {sent}</p>}
                      </div>
                    </Popup>
                  </Marker>
                )
              })}
            </MapContainer>
          </div>

          {!sideOpen && <button type="button" className="map-side-open" onClick={toggleSide} aria-label="Show map filters">
            <Icon name="angle-left" /> Filters</button>}
          {sideOpen && <aside className="map-side" aria-label="What the map shows">
            <button type="button" className="map-side-close" onClick={toggleSide}>Hide filters <Icon name="angle-right" /></button>
            <h2>Households</h2>
            <p className="map-side-note">Colored by household VPI. The number on a pin is how many people live there.</p>
            {TRIAGE_ORDER.map(level => (
              <label key={level} className="map-toggle">
                <input type="checkbox" checked={levels[level]} onChange={() => setLevels(s => ({ ...s, [level]: !s[level] }))} />
                <span className="triage-swatch" style={{ background: TRIAGE_LEVELS[level].color, color: level === 'yellow' ? '#1f2937' : '#fff' }}>{TRIAGE_LEVELS[level].short}</span>
                <span>{TRIAGE_LEVELS[level].label}</span>
                <strong>{householdPins.filter(p => p.triage === level).length}</strong>
              </label>
            ))}
            {triage.unmappedHouseholds > 0 && <p className="map-side-note">{triage.unmappedHouseholds} household(s) have no home pin yet.</p>}

            <h2>Also show</h2>
            <label className="map-toggle">
              <input type="checkbox" checked={show.sos} onChange={() => toggle('sos')} />
              <span className="map-key map-key-sos" /><span>SOS calls</span><strong>{sosOnMap.length}</strong>
            </label>
            <label className="map-toggle">
              <input type="checkbox" checked={show.centers} onChange={() => toggle('centers')} />
              <span className="map-key map-key-center" /><span>Evacuation centers</span><strong>{openCenters.length}</strong>
            </label>
            {hall.on ? <>
              <p className="map-side-note">🚑 Rescue teams: {teams.length} sharing their location with the hall.</p>
              <p className="map-side-note">Hazard reports and declared disasters need internet.</p>
            </> : <>
            <label className="map-toggle">
              <input type="checkbox" checked={show.hazards} onChange={() => toggle('hazards')} />
              <span className="map-key map-key-hazard" /><span>Hazard reports</span>
            </label>
            <label className="map-toggle">
              <input type="checkbox" checked={show.disasters} onChange={() => toggle('disasters')} />
              <span className="map-key map-key-disaster" /><span>Declared disasters</span>
            </label>
            </>}

            <h2>Heatmap</h2>
            <select className="map-select" value={heat} onChange={e => setHeat(e.target.value as typeof heat)} aria-label="Heatmap">
              <option value="off">Off</option>
              <option value="vulnerability">Where vulnerable residents live</option>
              {!hall.on && <option value="incidents">Where incidents happened (48 h)</option>}
            </select>
            {heat !== 'off' && (
              <div className="map-ramp">
                <span style={{ background: `linear-gradient(90deg, ${HEAT_RAMPS[heat].join(', ')})` }} />
                <small><span>Fewer</span><span>More</span></small>
              </div>
            )}
          </aside>}
        </div>
    </section>
  )
}

// Leaflet must be told when its box changes size (filters folded, window resized).
function RefitOnResize({ trigger }: { trigger: string }) {
  const map = useMap()
  useEffect(() => { const t = setTimeout(() => map.invalidateSize(), 50); return () => clearTimeout(t) }, [map, trigger])
  return null
}
