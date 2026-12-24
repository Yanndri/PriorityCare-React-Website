# Barangay WiFi hub (offline SOS and offline barangay database)

When a resident's phone cannot reach the internet, the PriorityCare app sends the SOS over the
barangay hall's WiFi to a laptop at the hall. The laptop keeps **its own offline database of the
barangay** (residents, households, members, evacuation centers), so staff can see who needs help,
answer the SOS and check families in at an evacuation center with no internet at all. When the
internet comes back, everything new uploads to Supabase and shows up on the website.

```
Phone (no load / no signal) --WiFi--> LTE router at the hall --WiFi--> Laptop: node wifi-hub/server.mjs
                                                                         |  data/barangay.db (SQLite)
                                       (internet, when up) <-------------+--> Supabase --> website
                                         copy down: residents, centers  |  upload: SOS, cancels,
                                         every 5 minutes                |  staff answers, check-ins
```

Kit from the panel: Globe At Home Prepaid WiFi router (ZLT S10G, 12V 1A) and an Avidus mini UPS.
The UPS comes later; check that its DC output is 12V and at least 1A before plugging the router in.

## What it does

| Part | Works with no internet? | What it means for the panel |
|---|---|---|
| Phone sends SOS or cancel to the hall laptop | Yes (over the hall WiFi) | No signal and no load needed |
| Offline database `data/barangay.db` | Yes | Each barangay has its own copy of its people and places |
| Who sent the SOS: name, address, household, needs, nearest center with space | Yes (staff PIN) | Staff know who and how many before anyone goes out |
| Full, go next: free spaces per center, full ones are skipped | Yes | Nobody is sent to a center that has no room for them |
| 🚑 Help is on the way / ✅ Rescued | Yes | The hall can respond and keep a history |
| Check-in at an evacuation center (from an SOS or a walk-in) | Yes | Headcounts per center even during the outage |
| Rescue teams claim an SOS, then I'm with them / Rescued / Brought to center | Yes (rescuer phones on the hall WiFi) | One team per SOS, the hall and the resident see who is coming |
| Where each team was last seen, on a map with SOS and evacuation centers | Yes (street map saved once while online) | The hall sees the whole picture with no internet |
| People from other barangays: SOS (WiFi or Bluetooth), check-in, their rescue teams | Yes | Any resident gets help at any hall |
| Upload to the website | When internet returns | SOS first, then team tickets, then the answers, never twice |

## One-time setup

1. **Database (already applied to priority-care-prototype).** For a fresh Supabase project, run these
   in the SQL Editor, in order. Each one only adds things:
   - `supabase/migrations/20261202_01_wifi_hub_sos.sql`: `wifi_hubs`, `hub_reports`, `pair_hub`, `hub_auth`, `hub_sync`
   - `supabase/migrations/20261203_01_wifi_hub_cancel.sql`: cancels through the hub
   - `supabase/migrations/20261208_01_hub_snapshot.sql`: `hub_snapshot`, the copy of the barangay (read only)
   - `supabase/migrations/20261208_02_hub_actions.sql`: `hub_actions`, `hub_actions_sync`, staff answers and check-ins
   - `20261208_03` to `_05`: check-ins on "Who has evacuated", "entered by" the pairing admin, Rescued closes the SOS
   - `20261208_06_hub_snapshot_rescuers.sql`: the copy also carries the barangay's rescue teams and rescuers
   - `20261208_07_hub_alert_status.sql`: `hub_alert_status`, so the hub learns when the website closes,
     cancels or sends a team to an SOS it uploaded
   - `20261209_01_hub_sos_hub_barangay.sql`: an SOS through a hub goes to the hub's barangay, not to
     wherever the phone's GPS happens to be
   - `20261209_02_hub_team_sync.sql`: `hub_team_sync`, `hub_team_actions`, `hub_tickets`. Each claimed
     SOS becomes a real dispatch ticket with the real times; later team updates move it forward
   - `20261209_03_hub_admin_check.sql`: `hub_admin_check`, for **Forgot PIN?** (read only)
   - `20261213_01_relay_ble_sos.sql`: `relay_ble_sos` and the `ble_relay_reports` table, for SOS that hopped
     phone to phone over Bluetooth and were brought online by a phone with internet
   - `20261218_03_ble_rescuer.sql`: rescuers accept a Bluetooth SOS offline, and a cancel sent over Bluetooth
   - `20261222_01_hub_snapshot_occupancy.sql`: the copy also says how many people are in each center
   - `20261223_01_ble_late_upload.sql`: a Bluetooth rescue that uploads late never closes a newer SOS
   - `20261224_02_hub_visitors_and_move.sql`: short details of other barangays' people (`hub_visitors`), their
     check-ins are accepted, and a hub can move to another barangay (`hub_move`)
   - `20261224_03_rescuer_hall_codes.sql`: a secret hall code per rescuer (`rescuer_hall_codes`), so rescuer
     phones connect to the hall by themselves (`my_hall_code` for the phone, `hub_rescuer_codes` for the laptop)
2. **Router.** The SIM is already inside (behind a sealed cover; leave it closed). Power the router on.
   Load the SIM or use a promo in the Globe At Home app when you want the router itself to have
   internet. Use the WiFi name and key printed on the router's label. Do not write the key in this repo.
3. **Laptop.** Install Node 22.13 or newer (it has SQLite built in). Connect the laptop to the router's
   WiFi. In Windows, set that WiFi to a **Private** network so phones can reach the laptop, and allow
   Node through the firewall when Windows asks.
4. **Start the hub.** Double-click `start-prioritycare.bat` in the website folder: it starts the hub and the
   admin website together, each in its own window. For the hub only: `wifi-hub/start-hub.bat`. It opens the hub screen
   (`http://localhost:8787`) and starts the hub again by itself if it stops. Or, from the website repo
   folder in cmd: `node wifi-hub/server.mjs`.
   To start it every time the laptop turns on (after a power cut): press Win+R, type `shell:startup`,
   press Enter, and put a shortcut to `start-hub.bat` in the folder that opens.
5. **Pair the hub (needs internet, once).** Sign in with a barangay admin or super admin account,
   load the barangays, pick one and press **Pair hub**. The password is not saved; the hub keeps only
   its own id and secret in `wifi-hub/data/hub.json` (ignored by git).
6. **Copy the barangay (needs internet).** Right after starting or pairing, and every 5 minutes while
   online, the hub copies the barangay into `data/barangay.db`. **Download now** copies at once. If the
   router has no load, join the laptop to any WiFi with internet for a moment, press **Download now**,
   then go back to the router's WiFi: the copy stays.
7. **Staff PIN.** In the Residents card, set a PIN of 4 to 8 numbers. Only someone with the PIN sees
   the residents list, who sent each SOS, and the 🚑 / ✅ / check-in buttons.
   - **Change PIN:** unlock, then press **Change PIN** next to **Lock**. Type the old PIN and the new one
     twice. This laptop stays unlocked; any other browser that was unlocked must type the new PIN.
     Rescuer phones stay connected. The new PIN must be different from the old one.
   - **Forgot PIN?** Next to **Unlock**. An active admin of this barangay (or a super admin) signs in with
     their email and password (needs internet; the password is not saved), then sets a new PIN.
   - **Forgot PIN with no internet:** close the hub, open `wifi-hub/data/hub.json` in Notepad, delete
     `"pin_hash": "…"` and `"pin_salt": "…"` (keep everything else, it keeps the hub paired), save, and
     start the hub again. The Residents card asks for a new PIN.
8. **Phones.** There is no address to set, on any router. Connect each phone to the router's WiFi. In the
   app, open **Profile**, scroll to **Barangay WiFi hub** and tap **Find hall**. It should say
   "Connected". An SOS also looks for the hall by itself, so residents never need this button.
   If a phone can't find the laptop: check that both are on the same WiFi and that the WiFi is set to
   **Private** in Windows. As a last resort, type the address shown at the top of the hub screen into
   that box.

## Rescuer phones (rescuers offline)

Rescuers use the hall hub too, and they **connect by themselves**. There is no button to press, on the phone or
on the laptop:
1. **Once, with internet:** the rescuer opens the app signed in, and the laptop does its normal **Download now**.
   Both then have that rescuer's secret hall code (table `rescuer_hall_codes`).
2. **At the hall, no internet needed:** the phone joins the hall WiFi and the app is open. Within a few seconds
   it says "Connected to the hall" (Profile), and the laptop's **Rescuer phones** card lists the name and team.
   It lasts 12 hours and renews itself.

How the laptop knows it is really that rescuer: it sends a random question, the phone answers it using the code,
and the laptop works out the same answer. The code itself never goes over the WiFi. Search `[HALL-CODE]`.

Staff can still press **Remove** on the hub screen. It stops at once, and that phone can only come back if the
rescuer taps **Connect to hall** and staff press **Allow**.

The **Allow** button is also the backup when there is no code yet (older app, or a rescuer added after the last
download): the rescuer taps **Connect to hall**, and staff press **Allow** on the hub screen, or on the website in
Hall mode (Today and Rescue requests). Only active rescuer accounts on the laptop's copy can ask. A rescuer from
another barangay is marked "Visitor from Ibabao".

A new Hall SOS rings the rescuer's siren with the red screen, like Bluetooth. The list shows the most vulnerable
first (CRITICAL, then ASSISTED, then LOW), and an SOS the team already has stays on top.

Then, on the rescuer's home screen, **🏛️ Hall SOS** (red number = SOS waiting) opens the hall's SOS list.
Each card has the team buttons, in the same style as the rescue card on the home screen:
1. **🚑 CLAIM & GO.** The rescuer's team takes the SOS. The first team wins; other teams see
   "[Team] has this SOS". A team can hold several. The hall's answer becomes 🚑 Help is on the way, and
   the resident's SOS screen shows "[Team] is on the way". Claiming needs the hall WiFi at that moment.
2. **📍 I'M WITH THEM**, then **🏫 Brought to center** (pick the center and how many) or **✅ Rescued here**.
   Rescued and Brought both mark the SOS ✅ Rescued, exactly like the hall's own button. Brought also
   checks them in at that center. If the phone can't reach the hall, the update is **saved on the phone**
   ("⏳ Saved on this phone") and sent by itself when the phone is back on the hall WiFi.
3. **↩️ Give back to the hall** with a reason (Road blocked, Need a bigger boat, …). The SOS goes back on
   every team's list and the hall card shows who gave it back and why.
4. **Team position.** While the team has an SOS and the app is open on the hall WiFi, the phone sends its
   GPS to the hall every 30 seconds. The hall card shows "last seen 10:05 PM, 300 m from the SOS".

On the laptop (staff PIN), every SOS card has a team line ("No rescue team yet" or
"🚑 San Roque Rescue Team is on the way · since …") and a **Send this team / Change team** picker, so the
hall can assign or swap a team itself. Every team step is in the card's history with "waiting to upload"
or "on the website".

**Map.** Above the SOS list: red dots are SOS with no team, orange dots SOS a team has, grey dots rescued,
blue labels the teams where their phones were last seen, and green dots evacuation centers. Point at a dot
for details. The street map of the barangay is saved on the laptop the first time it copies the barangay
while online (about 1 to 2 minutes, a few hundred small pictures in `data/tiles`), or press **Save street
map**. Without it the map still shows the dots on a blank background. Map data © OpenStreetMap
contributors; the map library (Leaflet) is in `vendor/leaflet` so nothing is loaded from the internet.

**When the internet comes back**, each claimed or assigned SOS becomes a real dispatch ticket on the website
(**Operation**) with the real times: assigned to that team, then on scene, then resolved (Brought also puts
them on **Who has evacuated**). The ticket says "Sent through the barangay hall WiFi hub", and **History**
lists each step "through the barangay hall WiFi". If the website already has a ticket for that SOS, or
someone changed the hub's ticket on the website, **the website wins**: the field update is only added to
the ticket's History as a note.

## People from other barangays

Works by itself. Code: Ctrl+F `[HUB-VISITORS]` in `server.mjs`.

- Each hub belongs to one barangay, but its copy also has **short details of everyone else**: name, mobile
  number, family, special needs and home pin. Not copied: birthdate, full address, sitio, landmark,
  emergency contact and email.
- A visitor's SOS arrives over the hall WiFi or Bluetooth like any other, with a blue **Visitor from Ibabao**
  tag. On the website it is filed under the hub's barangay, and the visitor's own admin sees it too.
- **Residents (offline)** lists the hub's own barangay. Type a name to find anyone from another barangay, for
  example to check in a walk-in. The check-in is saved under the barangay the person lives in.
- A rescue team from another barangay can be sent by the hall while one of its phones is allowed.

For a real city with hundreds of thousands of people, the copy would be limited to nearby barangays: it is
downloaded again every 5 minutes.

## Move the hub to another barangay

Code: Ctrl+F `[HUB-MOVE]` in `server.mjs` and `src/components/HubMoveCard.tsx`.

1. On the hall laptop, with internet, an admin of the **new** barangay signs in on the website.
2. **Today** shows "The WiFi hub on this laptop serves San Roque". Press **Move it to Ibabao**.
   A super admin sees **Change barangay** and picks one.
3. Type the hub's staff PIN and press **Move the hub**.

The hub first uploads what is still waiting. If something can't be uploaded, it does not move. Then it copies
the new barangay's full list and saves its street map. Nothing is erased: older SOS stay under the old
barangay, and the staff PIN and allowed rescuer phones stay the same. Other browsers must type the PIN again.

## Full, go next (evacuation centers)

Works by itself, with or without internet. Code: Ctrl+F `[CENTER-FULL]` in `server.mjs`.

- **The suggestion.** On each SOS, the hall laptop picks the nearest open center that has room for the whole
  group: "Nearest evacuation center with space: CTU Main Campus Gymnasium · 300 of 300 spaces free" and
  "San Roque Barangay Hall is nearer but full." The rescuer phones and the website's Hall mode show the
  same pick, because the laptop works it out once for all of them.
- **How it counts.** Free spaces = capacity − people inside − places held for people on the way. People
  inside = what the website counted at the last copy, plus everyone this hall checked in after that. A
  person checked in twice counts once, at the last center.
- **A full center is never refused.** Staff and rescuers are asked first ("… is full. Check in 3 people
  there anyway?"), because the people may already be at the door.
- **When everyone went home** (the website's button, or `demo_reset`), the next copy empties the hall's
  count too.

With no internet, a hall only knows its own check-ins and the last copy. Two halls with no internet can't
see each other's check-ins until they are back online.

## Bluetooth SOS relay (Android, app open)

For a resident who is out of range of the hall WiFi and has no internet.

1. The resident presses SOS. The app tries the internet, then the hall WiFi. If both fail, it sends the
   SOS over **Bluetooth** by itself.
2. Any nearby Android phone with PriorityCare **open** and **Profile → Pass on nearby SOS** on (it is on
   by default) catches it, keeps it, and passes it on. At most **3 phones** in a chain.
3. The first phone that reaches the hall WiFi delivers it here (`POST /api/ble-sos`). It shows up on
   the hall page like any SOS, with the note "Via Bluetooth relay (2 phones)". A phone that has
   internet instead delivers it to the database (`relay_ble_sos`).
4. Each SOS has its own id (`ble-…`), so it counts once however many phones bring it.
5. The resident's screen shows "Heard by 2 nearby phones", then "Passed on over Bluetooth and reached
   the barangay hall". Their screen stays on by itself until they are rescued or cancel, because Bluetooth
   stops when the screen turns off.
6. A rescuer's phone rings its siren for it, and **📡 Nearby** shows how far and which way ("120 m
   north-east of you") and lets the rescuer accept it. All of that is in `docs/BLUETOOTH_RESCUER.md` in
   the app's repo.

What goes over the air is scrambled (AES): only the location, the type of help, the headcount and
the account id. The hall finds the name in its offline copy, which has the residents of every
barangay. Someone who registered after the last copy is not in it yet (a phone with internet must carry it). The note the resident typed stays
on their phone. The key is inside every copy of the app, so this hides the SOS from Bluetooth scanner
apps; it is not strong security.

**Needs:** the APK or a development build (not Expo Go), Bluetooth on, and Nearby devices +
Location allowed. **Limits:** only while the app is open; iPhones do not relay; about 10 to 30 m
between phones, less through walls and rain.

**Test with 3 phones:** phone A (resident) with mobile data and WiFi off; phone B halfway, WiFi and
data off; phone C on the hall WiFi. Keep A and C far apart (another room) so only B hears A. Press
SOS on A. B's Profile shows "carrying 1 SOS"; walk B next to C, or turn B's WiFi on at the hall. The
SOS appears on the hall page, and A shows "Heard by …", then "reached the barangay hall".

## Start clean between rehearsals

1. Supabase SQL Editor: `select public.demo_reset();` (closes what the last 12 hours opened, with
   realistic notes).
2. Hub screen, with internet: **Download now**, then **Clear sent and rejected from this list**.

The SOS list is empty and every center counts from zero again. There is no file to delete: deleting
`data/barangay.db` would also throw away anything that has not been uploaded yet.

## Classroom demo (about 8 minutes)

Use a San Roque resident on the phone (demo logins: Obsidian, PriorityCare → Demo logins), because
the hub is paired with San Roque.

1. **Before class, with internet:** start the hub, check the copy card shows the San Roque residents,
   unlock with the PIN. Hub screen on the projector. Pill: **Internet: online**.
2. **Cut the internet:** turn off mobile data in the router's admin page (`http://192.168.254.254`,
   the user and password on the router's sticker), or, if the router has no load anyway, just keep the
   laptop on the router's WiFi. Never open the SIM cover: it has a warranty seal. The pill turns red:
   **Internet: offline, saving SOS here**. Point out that the residents are still there: this is the
   barangay's offline database.
3. **Phone:** on the router's WiFi, with its own mobile data off. Press **SOS**, pick a type, send.
   The app says **"SOS sent to the barangay hall ✅"**.
4. **Laptop:** the SOS flashes in red, **Waiting for internet**, and shows from the offline database:
   the resident's address and landmark, the household and their needs (bedridden, infant, pregnant...),
   the emergency contact, and the nearest evacuation center with space.
5. **Respond:** press **🚑 Help is on the way**, then **✅ Rescued**. Check the household in at the
   suggested center. Show a walk-in: Residents → search a name → **Check in**. Each line says
   **waiting to upload**. To show "full, go next": type as many people as the hall's own center has
   free spaces. Every next family then starts at the next center, and the full one is last, **(FULL)**.
6. **Privacy:** press **Lock**. Names, addresses and buttons hide; only "Hall: ✅ Rescued" stays.
7. **Internet back:** turn mobile data on (or join a WiFi with internet). Within about 10 seconds the
   SOS turns green, **Sent to responders**, and every line says **on the website**. On the website:
   the SOS (note "Via WiFi hub … / Hall: Rescued at …"), already **closed** because the hall's last
   answer was ✅ Rescued (unless a team ticket was open for it), the evacuation records at that
   center, and an "Arrived" line on **Operation → Who has evacuated**. The SOS goes to the hub's own
   barangay, wherever the phone's GPS is.
   **Sync now** uploads at once.

Tip: one active SOS per resident. If you cancel and send again while offline, the hub uploads them in
the order they happened, so the cancel closes the old SOS and the new one stays active. A cancel over the
hall WiFi closes every SOS of that resident that is still open at the hall.

Rescued and then a new SOS, all while offline: the first SOS goes up together with its rescue, which
closes its ticket. Only then the second one goes up, so each SOS gets its own ticket.

## Safety checks built in

- Each SOS carries the resident's account id, and Supabase only accepts it if that id belongs to
  the contact number. Someone on the WiFi who knows a phone number cannot raise an SOS for it.
- Every SOS, cancel, answer and check-in has its own id, so uploading it twice does nothing the second time.
- The hub uploads oldest first, SOS before answers. An older 🚑 / ✅ press never overwrites a newer one.
- A hub reads the full details of its own barangay only. Of other barangays it gets only what a rescue needs.
- Moving a hub needs three things: the laptop itself, its staff PIN, and an admin of the new barangay signed in.
- The hub screen, the residents list and all staff actions only work from the laptop itself; phones
  can only send, cancel and check an SOS.
- Resident details need the staff PIN. The PIN is stored as a salted hash, an unlock lasts one 8-hour
  shift on that browser, and 5 wrong PINs lock it for 30 seconds.
- The offline copy is read only and replaced by a fresh copy from Supabase. Staff only ADD records
  (answers, check-ins), never edit residents, so nothing can clash when it syncs.
- A new copy that looks broken (missing lists, or no residents when the laptop has some) is refused,
  and the old copy is kept. The hub screen and rescuer phones warn when the copy is over a day old.
- A finished rescue is never erased: a cancel that arrives after Rescued or Brought to center is not used.
- A staff answer whose SOS never reached the website (canceled first, or cleared) is marked "not sent"
  instead of retrying forever.
- Team steps are checked by the hall as they arrive: only the team that has the SOS can update it, and an
  update from a team the hall replaced is refused with a clear message on the phone. A phone's clock can
  be wrong, so a saved update never lands before what already happened on that SOS.
- Team positions are only kept while that team has an SOS, and the map shows the last 2 hours.
- Once uploaded, the hub asks the website what happened to each SOS for a day. An SOS closed or
  cancelled on the website leaves the rescuer list, and the team on it shows on the hub screen.

## Files

| File | What it does |
|---|---|
| `server.mjs` | The hub server (no packages to install). Port: `HUB_PORT`, default 8787. |
| `dashboard.html` | The hub screen at `http://localhost:8787`. |
| `data/barangay.db` | This barangay's offline database (SQLite): `sos_reports`, `residents`, `households`, `household_members`, `evacuation_centers`, `hall_actions`, `rescue_teams`, `rescuers`, `rescuer_devices`, `team_actions`, `team_positions`, `meta`. Ignored by git. |
| `data/tiles/` | The saved street map (OpenStreetMap pictures). Ignored by git. |
| `vendor/leaflet/` | The map library (Leaflet 1.9.4, BSD-2-Clause licence in the folder). |
| `data/hub.json` | The pairing (hub id and secret) and the staff PIN hash. Ignored by git. Delete it to pair again (to change barangay, use **Move the hub** instead). |
| `../supabase/migrations/202612*_*.sql` | The Supabase side (see One-time setup). |
| App: `src/lib/localHub.js`, `src/components/HubSetting.jsx` | The app's fallback to the hub, the team steps saved on the phone, and the hub address setting. |
| App: `src/app/(rescuer)/hall.jsx` | The rescuer's Hall SOS list with the team buttons. |

Limits: the app uses plain `http` to the laptop. Expo Go allows that. An APK allows it too, because the
app's `plugins/withHallWifiHttp.js` turns on `usesCleartextTraffic` in every Android build. Team positions
are only sent while the app is open (no background location). Phones only reach the hub inside the
router's WiFi range (one router and UPS per hall or evacuation center).
