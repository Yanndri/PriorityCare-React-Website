# PriorityCare (HTML + CSS + JavaScript + MySQL on XAMPP)

Plain HTML, CSS and JavaScript in the browser, a small PHP API, and a MySQL
(MariaDB) database, all running on your own computer with XAMPP. No build tools.

## Folder structure

```
prioritycare-web/
├── index.html            Login page (demo buttons for admin, responder and resident)
├── admin.html            Admin dispatch dashboard (full CRUD)
├── responder.html        Field responder terminal (mobile)
├── resident.html         Resident portal: SOS report + live rescue tracking (mobile)
├── css/style.css         Shared styles (badges, stepper, toasts, drawer, modals, ...)
├── js/api-client.js      Data layer + login: talks to the PHP API
├── js/app.js             Shared UI helpers (toasts, badges, dialogs) + login page logic
├── js/geo.js             Map helpers: Leaflet map, icons, OSRM routes, GPS tracker + simulator
├── js/admin.js           Admin dashboard logic
├── js/admin-map.js       Admin live operations map (incidents, units, centers, routes)
├── js/responder.js       Responder terminal logic
├── js/responder-nav.js   Responder navigation: GPS sharing, route to the resident, evacuation
├── js/resident.js        Resident portal logic
├── api/config.php        MySQL login (XAMPP default: root, no password)
├── api/index.php         REST API used by js/api-client.js
└── database/schema.sql   MySQL tables, view and sample data
```

## Start it

1. Install XAMPP from https://www.apachefriends.org if you don't have it.
2. Open the **XAMPP Control Panel** and press **Start** next to **Apache** and **MySQL**.
3. Keep the project inside XAMPP's web folder, for example
   `C:\xampp\htdocs\VictorRepository\prioritycare-web\`.
4. Open http://localhost/VictorRepository/prioritycare-web/api/index.php?action=health
   in your browser. You should see `{"ok":true,"database":"mysql",...}`. The first
   call creates (or upgrades) the `prioritycare` database from `database/schema.sql`.
   You can look at the tables in http://localhost/phpmyadmin.
5. Open http://localhost/VictorRepository/prioritycare-web/ and sign in.

If you set a MySQL password in XAMPP, put it in `api/config.php`.

## Demo accounts

| Username     | Password  | Role                 | Opens            |
|--------------|-----------|----------------------|------------------|
| `admin`      | admin123  | Admin dispatcher     | admin.html       |
| `responder1` | resp123   | Unit Alpha           | responder.html   |
| `responder2` | resp123   | Unit Bravo           | responder.html   |
| `responder3` | resp123   | Unit Charlie         | responder.html   |
| `medic1`     | resp123   | Med Team 1           | responder.html   |
| `resident1`  | res123    | Resident Maria Santos   | resident.html |
| `resident2`  | res123    | Resident Juan Dela Cruz | resident.html |

Passwords are stored as bcrypt hashes in the `users` table. Change or remove
these accounts before using the app for real.

What each role can do (checked by the server, not just the page):
- **Admin:** create, edit, assign, change status, add notes, delete.
- **Responder:** see incidents, move *their own unit's* incidents one step
  forward (Assigned → En Route → On Scene → Rescue in Progress → Resolved),
  and add notes to them. They can also **claim** an incoming emergency that is
  still Pending with no unit (`claim_incident`): their unit is assigned and the
  status becomes Assigned. If another unit or dispatch got there first, the
  server refuses it (409).
- **Resident:** send an emergency report (SOS) with their location, and see only
  *their own* reports: status, timeline, notes, the assigned unit and its live
  position while it is working the report. They can add updates to an open report.
  Residents cannot see other incidents, the unit list or the admin and responder pages.

## Resident portal

- Log in as `resident1` (or tap **Resident** on the login page) → resident.html.
- **📍 Use Current Location** asks the phone for one precise GPS fix, fills in the
  coordinates, moves the pin and shows "GPS Locked (±12 m)".
- The SOS form also follows the phone's GPS position while it is open. Tap the map or drag the pin to correct
  it; **Simulate location** puts a test pin in Lapu-Lapu City (for indoor / desktop
  testing, or a phone on plain http where GPS is blocked).
- The report appears at once on the admin list and map as a Pending incident.
- After dispatch assigns a unit, the resident sees the unit's live marker, the road
  route from the unit to them with distance and ETA, the status steps, the timeline
  and notes. The page refreshes every 4 seconds while a report is open.

## Incoming emergencies on the responder terminal

- **🚨 Incoming · needs help** lists every SOS that no unit has yet: severity,
  distance from you, how long ago, and the victims. Each one also appears on the
  map as a pulsing SOS marker.
- A new SOS plays a siren (Web Audio, no sound files), shows a red toast, flashes
  the panel and vibrates the phone. **🔔 Sound on/off** mutes it. Browsers only
  play sound after you have tapped the page once.
- **🚑 Respond / Claim Incident** (on the card or in the map popup) assigns your
  unit, opens the mission and draws the route to the resident. Dispatch sees it at
  once. If your unit already has a mission, you are asked to confirm first.
- **Being handled by other units** shows which unit took each active incident.
- **📍 Use Current Location** in the navigation panel gets a precise GPS fix, shares
  it with dispatch at once, recalculates the route, distance and ETA, then keeps
  live GPS on. When the browser blocks GPS (plain http on a Wi-Fi IP such as
  http://192.168.1.14), it says so: tap the map to set your position by hand.

## When XAMPP is stopped

Pages opened through http://localhost show a "Can't reach the server" screen
with a Try again button, so nothing is silently saved somewhere else.
Only if you open a page straight from disk (double-click) does the app run as a
demo on the browser's localStorage, with the same demo accounts.

## Live updates

Every write bumps a version number in the database. Open pages check it every
3 seconds and refresh when it changes, so the dispatcher sees responder updates
(and the other way round) without reloading. Phones on the same Wi-Fi can open
http://YOUR-PC-IP/VictorRepository/prioritycare-web/ (allow Apache through Windows Firewall).

## Maps, GPS and evacuation routing

- Maps use **Leaflet 1.9.4** (from unpkg.com) with **OpenStreetMap** tiles, and road
  routes come from the public **OSRM** server (router.project-osrm.org). The PC needs
  internet for these. Without it, the pages still work: the map shows a notice and
  routes fall back to a straight-line estimate.
- The public OSM and OSRM servers are free for light use only. The app caches routes
  and sends at most one routing request per second; for heavy use, run your own.
- **Admin:** the Live Operations Map shows incidents (colored by severity), units
  (position refreshes every 3 s), the road route from each assigned unit's live position
  to its resident (popup shows distance + ETA), evacuation centers, and routes of
  on-scene rescues to their evacuation center.
  In the New/Edit incident form, click the small map to fill latitude and longitude.
  In an incident's details, pick its evacuation destination or press **Nearest**.
- **Responder:** the terminal shares the unit's GPS position and draws a bold road route
  from it to the resident, with a banner showing distance and ETA (a dashed straight
  line when the routing server can't be reached), and at On Scene suggests the nearest Open evacuation center (tap to
  confirm or switch).
- **GPS needs HTTPS or http://localhost.** A phone opening http://192.168.x.x gets
  no GPS from the browser, so the terminal shows a notice. Use
  **Simulate GPS movement** there (it drives along the route), or set up HTTPS.
- Evacuation center coordinates in `database/schema.sql` are approximate
  demo values. Check them before real use.

## Reset the data

Drop the `prioritycare` database in phpMyAdmin, then open the health link again
to recreate it with the sample incidents.
