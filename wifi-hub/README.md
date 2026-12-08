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
| Who sent the SOS: name, address, household, needs, nearest center | Yes (staff PIN) | Staff know who and how many before anyone goes out |
| 🚑 Help is on the way / ✅ Rescued | Yes | The hall can respond and keep a history |
| Check-in at an evacuation center (from an SOS or a walk-in) | Yes | Headcounts per center even during the outage |
| Upload to the website | When internet returns | SOS first, then the answers, oldest first, never twice |

## One-time setup

1. **Database (already applied to priority-care-prototype).** For a fresh Supabase project, run these
   in the SQL Editor, in order. Each one only adds things:
   - `supabase/migrations/20261202_01_wifi_hub_sos.sql`: `wifi_hubs`, `hub_reports`, `pair_hub`, `hub_auth`, `hub_sync`
   - `supabase/migrations/20261203_01_wifi_hub_cancel.sql`: cancels through the hub
   - `supabase/migrations/20261208_01_hub_snapshot.sql`: `hub_snapshot`, the copy of the barangay (read only)
   - `supabase/migrations/20261208_02_hub_actions.sql`: `hub_actions`, `hub_actions_sync`, staff answers and check-ins
2. **Router.** The SIM is already inside (behind a sealed cover; leave it closed). Power the router on.
   Load the SIM or use a promo in the Globe At Home app when you want the router itself to have
   internet. Use the WiFi name and key printed on the router's label. Do not write the key in this repo.
3. **Laptop.** Install Node 22.13 or newer (it has SQLite built in). Connect the laptop to the router's
   WiFi. In Windows, set that WiFi to a **Private** network so phones can reach the laptop, and allow
   Node through the firewall when Windows asks.
4. **Start the hub.** From the website repo folder (cmd or PowerShell):
   ```
   node wifi-hub/server.mjs
   ```
   It prints the address phones should use, such as `http://192.168.254.107:8787`.
   Open `http://localhost:8787` on the laptop to see the hub screen.
5. **Pair the hub (needs internet, once).** Sign in with a barangay admin or super admin account,
   load the barangays, pick one and press **Pair hub**. The password is not saved; the hub keeps only
   its own id and secret in `wifi-hub/data/hub.json` (ignored by git).
6. **Copy the barangay (needs internet).** Right after starting or pairing, and every 5 minutes while
   online, the hub copies the barangay into `data/barangay.db`. **Download now** copies at once. If the
   router has no load, join the laptop to any WiFi with internet for a moment, press **Download now**,
   then go back to the router's WiFi: the copy stays.
7. **Staff PIN.** In the Residents card, set a PIN of 4 to 8 numbers. Only someone with the PIN sees
   the residents list, who sent each SOS, and the 🚑 / ✅ / check-in buttons.
8. **Phones.** Connect each phone to the router's WiFi. In the app, open **Profile**, scroll to
   **Barangay WiFi hub**, type the address from step 4 and press **Save & test**. It should say
   "Connected". (Or put `EXPO_PUBLIC_LOCAL_HUB_URL=http://...` in the app's `.env` before starting Expo.)

The laptop's address can change when the router restarts. If phones stop reaching it, check the
address on the hub screen and update it in the app. To stop that, reserve the laptop's address in
the router's admin page (DHCP reservation).

## Classroom demo (about 8 minutes)

Use a Bangbang resident on the phone (demo logins: Obsidian, PriorityCare → Demo logins), because
the hub is paired with Bangbang.

1. **Before class, with internet:** start the hub, check the copy card shows the residents (11 for
   Bangbang), unlock with the PIN. Hub screen on the projector. Pill: **Internet: online**.
2. **Cut the internet:** turn off mobile data in the router's admin page (`http://192.168.254.254`,
   the user and password on the router's sticker), or, if the router has no load anyway, just keep the
   laptop on the router's WiFi. Never open the SIM cover: it has a warranty seal. The pill turns red:
   **Internet: offline, saving SOS here**. Point out that the residents are still there: this is the
   barangay's offline database.
3. **Phone:** on the router's WiFi, with its own mobile data off. Press **SOS**, pick a type, send.
   The app says **"SOS sent to the barangay hall ✅"**.
4. **Laptop:** the SOS flashes in red, **Waiting for internet**, and shows from the offline database:
   the resident's address and landmark, the household and their needs (bedridden, infant, pregnant...),
   the emergency contact, and the nearest evacuation center with its distance.
5. **Respond:** press **🚑 Help is on the way**, then **✅ Rescued**. Check the household in at the
   suggested center. Show a walk-in: Residents → search a name → **Check in**. Each line says
   **waiting to upload**.
6. **Privacy:** press **Lock**. Names, addresses and buttons hide; only "Hall: ✅ Rescued" stays.
7. **Internet back:** turn mobile data on (or join a WiFi with internet). Within about 10 seconds the
   SOS turns green, **Sent to responders**, and every line says **on the website**. On the website:
   the SOS (note "Via WiFi hub … / Hall: Rescued at …"), already **closed** because the hall's last
   answer was ✅ Rescued (unless a team ticket was open for it), the evacuation records at that
   center, and an "Arrived" line on **Operation → Who has evacuated**. The SOS goes to the barangay
   where the phone's GPS is, so a test from home may land in another barangay.
   **Sync now** uploads at once.

Tip: one active SOS per resident. If you cancel and send again while offline, the hub uploads them in
the order they happened, so the cancel closes the old SOS and the new one stays active.

## Safety checks built in

- Each SOS carries the resident's account id, and Supabase only accepts it if that id belongs to
  the contact number. Someone on the WiFi who knows a phone number cannot raise an SOS for it.
- Every SOS, cancel, answer and check-in has its own id, so uploading it twice does nothing the second time.
- The hub uploads oldest first, SOS before answers. An older 🚑 / ✅ press never overwrites a newer one.
- A hub can only check in residents of its own barangay, and only read its own barangay's residents.
- The hub screen, the residents list and all staff actions only work from the laptop itself; phones
  can only send, cancel and check an SOS.
- Resident details need the staff PIN. The PIN is stored as a salted hash, an unlock lasts one 8-hour
  shift on that browser, and 5 wrong PINs lock it for 30 seconds.
- The offline copy is read only and replaced by a fresh copy from Supabase. Staff only ADD records
  (answers, check-ins), never edit residents, so nothing can clash when it syncs.

## Files

| File | What it does |
|---|---|
| `server.mjs` | The hub server (no packages to install). Port: `HUB_PORT`, default 8787. |
| `dashboard.html` | The hub screen at `http://localhost:8787`. |
| `data/barangay.db` | This barangay's offline database (SQLite): `sos_reports`, `residents`, `households`, `household_members`, `evacuation_centers`, `hall_actions`, `meta`. Ignored by git. |
| `data/hub.json` | The pairing (hub id and secret) and the staff PIN hash. Ignored by git. Delete it to pair again. |
| `../supabase/migrations/2026120*_*.sql` | The Supabase side (see One-time setup). |
| App: `src/lib/localHub.js`, `src/components/HubSetting.jsx` | The app's fallback to the hub and the hub address setting. |

Limits: the app uses plain `http` to the laptop. Expo Go allows that on the local network. A release
build would need cleartext traffic allowed for local addresses. Phones only reach the hub inside the
router's WiFi range (one router and UPS per hall or evacuation center).
