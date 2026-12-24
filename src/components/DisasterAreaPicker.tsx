import { useMemo, useState } from 'react'
import L from 'leaflet'
import { MapContainer, Marker, Tooltip, useMapEvents } from 'react-leaflet'
import { MapTiles } from './MapTiles'
import { useBarangayView, COVERAGE_MAP_LIMITS } from '../lib/barangayCenters'
import { MapFocus } from './MapFocus'
import { isInCoverage, OUTSIDE_COVERAGE, useBarangayBorders } from '../utils/barangayBorders'

// Map pin for a declared disaster: click the map or drag the pin instead of
// typing coordinates.

const pinIcon = L.divIcon({
  className: 'facility-pin',
  html: '<span aria-hidden="true"></span>',
  iconSize: [26, 26],
  iconAnchor: [13, 26],
})

type Props = {
  barangayId: number | null
  latitude: number | null
  longitude: number | null
  disabled?: boolean
  onChange: (latitude: number | null, longitude: number | null) => void
}

const round = (value: number) => Math.round(value * 1e6) / 1e6

function ClickToPlace({ disabled, onPlace }: { disabled?: boolean; onPlace: (lat: number, lng: number) => void }) {
  useMapEvents({ click(event) { if (!disabled) onPlace(event.latlng.lat, event.latlng.lng) } })
  return null
}

export function DisasterAreaPicker({ barangayId, latitude, longitude, disabled, onChange }: Props) {
  const view = useBarangayView(barangayId)
  const point: [number, number] | null = latitude !== null && longitude !== null ? [latitude, longitude] : null
  const borders = useBarangayBorders()
  const [outside, setOutside] = useState(false)
  // Only spots inside a covered barangay are accepted.
  const place = (lat: number, lng: number) => {
    const ok = isInCoverage(lat, lng, borders)
    setOutside(!ok)
    if (ok) onChange(round(lat), round(lng))
  }
  const handlers = useMemo(() => ({
    dragend(event: L.LeafletEvent) {
      const marker = event.target as L.Marker
      const position = marker.getLatLng()
      const ok = isInCoverage(position.lat, position.lng, borders)
      setOutside(!ok)
      if (ok) onChange(round(position.lat), round(position.lng))
      else if (latitude !== null && longitude !== null) marker.setLatLng([latitude, longitude])
    },
  }), [onChange, borders, latitude, longitude])

  return (
    <div className="facility-picker">
      <p className="facility-picker-hint">
        {point ? 'Drag the pin to adjust, or click the map to move it.' : 'Click the map where the disaster is happening.'}
      </p>
      {outside && <p className="facility-picker-hint" role="alert">{OUTSIDE_COVERAGE}</p>}
      <div className="facility-picker-map">
        <MapContainer {...COVERAGE_MAP_LIMITS} center={point ?? view.center} zoom={view.zoom} scrollWheelZoom style={{ width: '100%', height: '100%' }}>
          <MapTiles />
          <MapFocus center={view.center} zoom={view.zoom} />
          <ClickToPlace disabled={disabled} onPlace={place} />
          {point && (
            <Marker position={point} icon={pinIcon} draggable={!disabled} eventHandlers={handlers}>
              <Tooltip>Disaster location</Tooltip>
            </Marker>
          )}
        </MapContainer>
      </div>
      {point && (
        <p className="facility-picker-legend">
          <span>Pin: {point[0].toFixed(5)}, {point[1].toFixed(5)}</span>
          <button type="button" className="secondary-button" disabled={disabled} onClick={() => onChange(null, null)}>Remove pin</button>
        </p>
      )}
    </div>
  )
}
