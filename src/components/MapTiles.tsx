import { TileLayer } from 'react-leaflet'
import { HUB_URL } from '../lib/hallHub'
import { useHallMode } from '../lib/hallModeContext'

// The street map under every map on the website. Online it comes from
// OpenStreetMap. In Hall mode (no internet) it comes from the hall hub, which
// saved the barangay's streets at zoom 13 to 17 while it was online; closer
// zooms stretch the zoom 17 pictures. Outside the saved area the map is blank.
// [HOW] Map: Leaflet with OpenStreetMap pictures, both free. With no internet the pictures come from the hall laptop.
export function MapTiles() {
  const hall = useHallMode()
  if (hall.on) {
    return <TileLayer key="hall" attribution="&copy; OpenStreetMap contributors (saved on the hall hub)"
      url={`${HUB_URL}/tiles/{z}/{x}/{y}.png`} minNativeZoom={13} maxNativeZoom={17} maxZoom={19} />
  }
  return <TileLayer key="osm" attribution="&copy; OpenStreetMap contributors" url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png" />
}
