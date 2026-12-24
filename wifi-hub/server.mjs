// PriorityCare WiFi hub: a small server for the laptop at the barangay hall.
//
// Phones on the hall's WiFi router send their SOS here when they cannot reach Supabase.
// The hall sees each SOS at once on this laptop (http://localhost:8787), and the hub uploads
// them to Supabase with hub_sync() as soon as the laptop has internet again.
// Everything is kept in this barangay's own offline database: wifi-hub/data/barangay.db (SQLite).
//
// Run:  node wifi-hub/server.mjs        (Node 22.13 or newer, no packages needed)
// Setup and demo steps: wifi-hub/README.md

import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.join(HERE, 'data');
const DB_FILE = path.join(DATA_DIR, 'barangay.db'); // this barangay's offline database
const OLD_REPORTS_FILE = path.join(DATA_DIR, 'reports.json'); // before the database; imported once
const HUB_FILE = path.join(DATA_DIR, 'hub.json'); // hub id + secret from pairing; never commit
const PORT = Number(process.env.HUB_PORT || 8787);
const SYNC_EVERY_MS = 10_000;
const SNAPSHOT_EVERY_MS = 5 * 60_000; // copy the barangay's residents down every 5 minutes while online
const UNLOCK_FOR_MS = 8 * 60 * 60_000; // a staff PIN unlock lasts one 8-hour shift
const RESCUER_SHIFT_MS = 12 * 60 * 60_000; // a rescuer phone the hall allowed works for 12 hours
const HALL_CODE_RE = /^[0-9a-f]{32}$/; // [HALL-CODE]
const TYPES = ['FLOOD', 'FIRE', 'MEDICAL', 'TRAPPED', 'OTHER'];
const TILES_DIR = path.join(DATA_DIR, 'tiles'); // the barangay's street map, saved for offline use (step 8)
const TILE_ZOOMS = [13, 14, 15, 16, 17];
const MAX_TILES = 600;
const TILE_SERVER = (process.env.HUB_TILE_SERVER || 'https://tile.openstreetmap.org').replace(/\/$/, ''); // a test can point this elsewhere
const STALE_COPY_MS = 24 * 60 * 60_000; // warn when the offline copy is older than a day
const WEB_CHECK_FOR_MS = 24 * 60 * 60_000; // ask the website about uploaded SOS from the last day
const DAY_MS = 24 * 60 * 60_000;

// ---------- Supabase address and publishable key ----------
// From the environment, or the website's .env.local (VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY).
function readEnvFile(file) {
  try {
    return Object.fromEntries(fs.readFileSync(file, 'utf8').split(/\r?\n/)
      .map((l) => l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/)).filter(Boolean)
      .map(([, k, v]) => [k, v.replace(/^['"]|['"]$/g, '')]));
  } catch { return {}; }
}
const fileEnv = { ...readEnvFile(path.join(HERE, '..', '.env.local')), ...readEnvFile(path.join(HERE, '.env')) };
const SUPABASE_URL = (process.env.SUPABASE_URL || fileEnv.SUPABASE_URL || fileEnv.VITE_SUPABASE_URL || '').replace(/\/$/, '');
const SUPABASE_KEY = process.env.SUPABASE_ANON_KEY || fileEnv.SUPABASE_ANON_KEY || fileEnv.VITE_SUPABASE_ANON_KEY || '';
// The address the phone app tries by default. Reserve it for this laptop in the router (README).
const FIXED_IP = process.env.HUB_FIXED_IP || fileEnv.HUB_FIXED_IP || '192.168.254.100';
if (!SUPABASE_URL || !SUPABASE_KEY) {
  console.error('Missing the Supabase URL or publishable key. Put VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in .env.local.');
  process.exit(1);
}

// ---------- Storage ----------
// The pairing stays in a small JSON file. Everything else lives in the offline database.
fs.mkdirSync(DATA_DIR, { recursive: true });
const readJson = (file, fallback) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } };
function writeJson(file, value) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}
let hub = readJson(HUB_FILE, null); // { hub_id, secret, name, barangay_name, paired_at }

// [HOW] Offline database: SQLite, one file on the hall laptop (data/barangay.db). WAL mode, so saved records survive a sudden power cut.
const db = new DatabaseSync(DB_FILE);
db.exec(`
  PRAGMA journal_mode = WAL;
  -- Every SOS and cancel a phone sent over the hall WiFi, and what happened to it.
  CREATE TABLE IF NOT EXISTS sos_reports (
    id          TEXT PRIMARY KEY,               -- made by the phone, so a resend is never a duplicate
    kind        TEXT NOT NULL DEFAULT 'sos',    -- 'sos' or 'cancel'
    resident_uid TEXT,
    contact     TEXT,
    name        TEXT,
    type        TEXT,
    status      TEXT NOT NULL,                  -- queued, synced, failed, canceled
    result      TEXT,
    received_ms INTEGER NOT NULL,
    synced_ms   INTEGER,
    data        TEXT NOT NULL                   -- the full record as JSON
  );
  CREATE INDEX IF NOT EXISTS sos_reports_status ON sos_reports(status);
  -- Offline copy of this barangay's people and places, downloaded from Supabase (hub_snapshot), and
  -- short details of the other barangays' people (hub_visitors) [HUB-VISITORS].
  -- Read only on the laptop: it is replaced as a whole each time a new copy comes down.
  CREATE TABLE IF NOT EXISTS residents (
    uid TEXT PRIMARY KEY, name TEXT, contact TEXT, contact_key TEXT, verified INTEGER,
    sex TEXT, birthdate TEXT, mobility TEXT, sitio TEXT, address TEXT, landmark TEXT,
    is_pregnant INTEGER, needs TEXT, household_id TEXT, lat REAL, lng REAL, emerg_name TEXT, emerg_no TEXT
  );
  CREATE INDEX IF NOT EXISTS residents_contact ON residents(contact_key);
  CREATE TABLE IF NOT EXISTS households (
    household_id TEXT PRIMARY KEY, name TEXT, head_uid TEXT, sitio TEXT, house_type TEXT, floor_level TEXT
  );
  CREATE TABLE IF NOT EXISTS household_members (
    member_id TEXT PRIMARY KEY, household_id TEXT, name TEXT, relationship TEXT, sex TEXT, birthdate TEXT,
    age_group TEXT, is_pregnant INTEGER, mobility TEXT, needs TEXT
  );
  CREATE INDEX IF NOT EXISTS members_household ON household_members(household_id);
  CREATE TABLE IF NOT EXISTS evacuation_centers (
    center_id INTEGER PRIMARY KEY, name TEXT, type TEXT, lat REAL, lng REAL, capacity INTEGER, status TEXT, barangay_id INTEGER
  );
  -- What the hall staff did, saved even with no internet (step 5). Only ever ADDED, never edited:
  -- the newest status for an SOS is the one that counts, and every press stays as history.
  CREATE TABLE IF NOT EXISTS hall_actions (
    id            TEXT PRIMARY KEY,
    kind          TEXT NOT NULL,          -- 'status' (on_the_way / rescued) or 'checkin' (arrived at a center)
    report_id     TEXT,                   -- the SOS it answers, if any
    resident_uid  TEXT,
    resident_name TEXT,
    household_id  TEXT,
    status        TEXT,                   -- for kind 'status'
    center_id     INTEGER,                -- for kind 'checkin'
    center_name   TEXT,
    headcount     INTEGER,
    note          TEXT,
    created_ms    INTEGER NOT NULL,
    upload_status TEXT NOT NULL DEFAULT 'pending', -- pending, uploaded, failed (step 6)
    upload_result TEXT,
    uploaded_ms   INTEGER
  );
  CREATE INDEX IF NOT EXISTS hall_actions_report ON hall_actions(report_id);
  -- Rescuers offline (step 1): this barangay's rescue teams and rescuers, from the same copy.
  CREATE TABLE IF NOT EXISTS rescue_teams (unit_id INTEGER PRIMARY KEY, name TEXT, capabilities TEXT, active INTEGER);
  CREATE TABLE IF NOT EXISTS rescuers (uid TEXT PRIMARY KEY, name TEXT, contact TEXT, email TEXT, unit_id INTEGER);
  -- [HALL-CODE] Each rescuer's secret code, so their phone connects without staff pressing Allow.
  CREATE TABLE IF NOT EXISTS rescuer_codes (uid TEXT PRIMARY KEY, code TEXT NOT NULL);
  -- Rescuer phones that asked to connect to the hall (step 2). Kept on this laptop only, not in the copy.
  -- The phone keeps a random token; only its hash is stored here.
  CREATE TABLE IF NOT EXISTS rescuer_devices (
    id           TEXT PRIMARY KEY,
    token_hash   TEXT NOT NULL UNIQUE,
    uid          TEXT NOT NULL,
    name         TEXT,
    unit_id      INTEGER,
    team_name    TEXT,
    device       TEXT,
    status       TEXT NOT NULL,         -- pending, allowed, denied, removed, replaced
    requested_ms INTEGER NOT NULL,
    decided_ms   INTEGER,
    expires_ms   INTEGER,
    last_seen_ms INTEGER,
    from_ip      TEXT
  );
  -- Rescuers offline (steps 4 to 6): what rescue teams did through the hall WiFi. Only ever ADDED.
  -- claim (a team took the SOS), assign (the hall sent a team), giveback (a team gave it back),
  -- on_scene (with the resident), rescued, brought (rescued and brought to an evacuation center).
  CREATE TABLE IF NOT EXISTS team_actions (
    id            TEXT PRIMARY KEY,       -- made by the phone (or this laptop), so a resend is never a duplicate
    report_id     TEXT NOT NULL,
    kind          TEXT NOT NULL,
    unit_id       INTEGER,
    team_name     TEXT,
    rescuer_uid   TEXT,
    rescuer_name  TEXT,
    by_hall       INTEGER NOT NULL DEFAULT 0,
    center_id     INTEGER,
    center_name   TEXT,
    headcount     INTEGER,
    reason        TEXT,
    created_ms    INTEGER NOT NULL,       -- when it happened (the phone's time for an update saved offline)
    received_ms   INTEGER NOT NULL,
    upload_status TEXT NOT NULL DEFAULT 'pending', -- pending, uploaded, failed (step 7)
    upload_result TEXT,
    uploaded_ms   INTEGER
  );
  CREATE INDEX IF NOT EXISTS team_actions_report ON team_actions(report_id);
  -- Where each rescuer phone was last seen (step 6). One row per rescuer, replaced each time.
  CREATE TABLE IF NOT EXISTS team_positions (
    rescuer_uid TEXT PRIMARY KEY, name TEXT, unit_id INTEGER, team_name TEXT,
    lat REAL NOT NULL, lng REAL NOT NULL, accuracy REAL, at_ms INTEGER NOT NULL
  );
  -- Small facts about this database, such as when it was created.
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  INSERT OR IGNORE INTO meta (key, value) VALUES ('created_ms', CAST(strftime('%s','now') AS INTEGER) * 1000);
`);
// Columns added after the first version: a laptop that already has a database gets them here.
function addColumn(table, column, type = 'INTEGER') {
  if (!db.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
}
addColumn('evacuation_centers', 'occupied'); // [CENTER-FULL] people inside, as the website counted them for this copy
addColumn('evacuation_centers', 'reserved'); // [CENTER-FULL] places the website holds for people on the way
addColumn('evacuation_centers', 'barangay_name', 'TEXT'); // the copy has every center in the city, not only this barangay's
// [HUB-VISITORS] The copy also has people, teams and rescuers of the other barangays. Whoever is not from
// this hub's barangay is a visitor. barangay_id is NULL in a copy made before this (all this barangay's),
// and 0 for a team or rescuer that belongs to no barangay.
for (const t of ['residents', 'rescue_teams', 'rescuers']) { addColumn(t, 'barangay_id'); addColumn(t, 'barangay_name', 'TEXT'); }
addColumn('hall_actions', 'ended_ms');       // [CENTER-FULL] a check-in that is over (everyone there went home)

function saveReports() {
  const upsert = db.prepare(`INSERT INTO sos_reports (id, kind, resident_uid, contact, name, type, status, result, received_ms, synced_ms, data)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET status = excluded.status, result = excluded.result, synced_ms = excluded.synced_ms, data = excluded.data`);
  db.exec('BEGIN');
  try {
    for (const r of reports) {
      upsert.run(r.id, r.kind === 'cancel' ? 'cancel' : 'sos', r.uid || null, r.contact || null, r.name || null,
        r.type || null, r.status, r.result || null, r.received_ms, r.synced_ms || null, JSON.stringify(r));
    }
    const keep = new Set(reports.map((r) => r.id));
    for (const { id } of db.prepare('SELECT id FROM sos_reports').all()) {
      if (!keep.has(id)) db.prepare('DELETE FROM sos_reports WHERE id = ?').run(id);
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
const loadReports = () => db.prepare('SELECT data FROM sos_reports ORDER BY received_ms DESC').all().map((row) => JSON.parse(row.data));

let reports = loadReports();
// First start after the upgrade: move the old reports.json into the database, once.
if (!reports.length && fs.existsSync(OLD_REPORTS_FILE)) {
  reports = readJson(OLD_REPORTS_FILE, []);
  saveReports();
  fs.renameSync(OLD_REPORTS_FILE, `${OLD_REPORTS_FILE}.imported`);
  console.log(`Moved ${reports.length} saved SOS from reports.json into the offline database.`);
}

const getMeta = (key) => db.prepare('SELECT value FROM meta WHERE key = ?').get(key)?.value ?? null;
const setMeta = (key, value) => db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, String(value));
// [HUB-VISITORS] Is this person, team or rescuer from this hub's barangay? OWN is the same question in SQL.
const isVisitor = (row) => row.barangay_id != null && row.barangay_id !== hub?.barangay_id;
const OWN = '(barangay_id IS NULL OR barangay_id = ?)';
const ownId = () => hub?.barangay_id ?? -1;
// Phone numbers are written many ways (0917..., +63917..., 917...). Compare the last 10 digits.
const contactKey = (v) => { const d = String(v || '').replace(/\D/g, ''); return d.length >= 10 ? d.slice(-10) : null; };

function dbInfo() {
  const count = (sql, ...args) => db.prepare(sql).get(...args).n;
  return {
    file: path.relative(path.join(HERE, '..'), DB_FILE).split(path.sep).join('/'),
    bytes: fs.existsSync(DB_FILE) ? fs.statSync(DB_FILE).size : 0,
    created_ms: Number(db.prepare("SELECT value FROM meta WHERE key = 'created_ms'").get()?.value) || null,
    tables: {
      sos_reports: count("SELECT COUNT(*) AS n FROM sos_reports WHERE kind = 'sos'"),
      cancels: count("SELECT COUNT(*) AS n FROM sos_reports WHERE kind = 'cancel'"),
      residents: count(`SELECT COUNT(*) AS n FROM residents WHERE ${OWN}`, ownId()),
      visitors: count(`SELECT COUNT(*) AS n FROM residents WHERE NOT ${OWN}`, ownId()), // people of other barangays [HUB-VISITORS]
      households: count('SELECT COUNT(*) AS n FROM households'),
      members: count('SELECT COUNT(*) AS n FROM household_members WHERE household_id IN (SELECT household_id FROM households)'),
      centers: count('SELECT COUNT(*) AS n FROM evacuation_centers'),
      hall_actions: count('SELECT COUNT(*) AS n FROM hall_actions'),
      hall_pending: count("SELECT COUNT(*) AS n FROM hall_actions WHERE upload_status = 'pending'"),
      hall_failed: count("SELECT COUNT(*) AS n FROM hall_actions WHERE upload_status = 'failed'"),
      team_pending: count("SELECT COUNT(*) AS n FROM team_actions WHERE upload_status = 'pending'"),
      team_failed: count("SELECT COUNT(*) AS n FROM team_actions WHERE upload_status = 'failed'"),
      teams: count(`SELECT COUNT(*) AS n FROM rescue_teams WHERE ${OWN}`, ownId()),
      rescuers: count(`SELECT COUNT(*) AS n FROM rescuers WHERE ${OWN}`, ownId()),
    },
    snapshot_ms: Number(getMeta('snapshot_ms')) || null,
    snapshot_stale: !!(Number(getMeta('snapshot_ms')) && Date.now() - Number(getMeta('snapshot_ms')) > STALE_COPY_MS),
    snapshot_barangay: getMeta('snapshot_barangay'),
    map_tiles: Number(getMeta('tiles_count')) || 0,
    map_saved_ms: Number(getMeta('tiles_ms')) || null,
  };
}

const state = { online: null, lastCheck: null, lastSync: null, lastError: null, syncing: false, downloading: false, moving: false, snapshotError: null };

// ---------- Supabase calls ----------
async function sb(pathname, { method = 'POST', body, token, timeoutMs = 8000 } = {}) {
  const res = await fetch(`${SUPABASE_URL}${pathname}`, {
    method,
    headers: {
      apikey: SUPABASE_KEY,
      Authorization: `Bearer ${token || SUPABASE_KEY}`,
      'Content-Type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  if (!res.ok) {
    const msg = (data && (data.message || data.error_description || data.msg || data.error)) || `HTTP ${res.status}`;
    const err = new Error(String(msg).replace(/^BAD_GATEWAY: /, ''));
    err.status = res.status;
    throw err;
  }
  return data;
}

async function checkOnline() {
  try {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/health`, { headers: { apikey: SUPABASE_KEY }, signal: AbortSignal.timeout(5000) });
    state.online = res.status < 500;
  } catch {
    state.online = false;
  }
  state.lastCheck = Date.now();
  return state.online;
}

const RESULT_TEXT = {
  created: 'Sent to responders',
  already_active: 'Already had an active SOS',
  not_registered: 'Number not registered',
  rejected: 'Rejected',
  canceled: 'SOS canceled on the website',
  canceled_here: 'Canceled before it was uploaded',
  no_active_sos: 'Nothing to cancel (no active SOS)',
  after_rescue: 'Not used: they were already rescued',
};
const CANCEL_REASONS = {
  self_evacuated: 'Household self-evacuated',
  threat_receded: 'Threat receded, safe at home',
  accidental: 'Accidental SOS',
};

// [HOW] Syncing to the website: checks for internet every 10 s and uploads the saved SOS, oldest first. Each has its own id, so nothing is counted twice.
async function syncNow() {
  if (state.syncing || state.moving === 'saving') return; // [HUB-MOVE] nothing goes up while the barangay changes
  state.syncing = true;
  try {
    if (!(await checkOnline()) || !hub) return;
    if (olderRescueWaiting()) await uploadAnswers().catch(() => {}); // never holds up a new SOS
    let before;
    do {
      before = queuedReports().length;
      await uploadReports(oneSosEach());
      await uploadAnswers();
    } while (queuedReports().length > 0 && queuedReports().length < before);
    await checkWebStatus();
    state.lastSync = Date.now();
    state.lastError = null;
  } catch (e) {
    state.lastError = e.message;
    if (e.status === 401 || e.status === 403 || /unknown device|wrong secret|SUSPENDED/i.test(e.message)) {
      state.lastError = `The hub's pairing was refused (${e.message}). Pair it again below.`;
    }
  } finally {
    state.syncing = false;
  }
}
// Oldest first: a cancel pressed before a new SOS must reach the website before that SOS.
const queuedReports = () => reports.filter((r) => r.status === 'queued').sort((a, b) => a.received_ms - b.received_ms);
// [HOW] One resident sent two SOS offline: the first goes up with its rescue steps, which closes its ticket. Only then the second goes up, so each gets its own ticket.
function oneSosEach() {
  const sent = new Set();
  const held = new Set();
  return queuedReports().filter((r) => {
    if (r.kind !== 'cancel' && sent.has(r.uid)) held.add(r.uid);
    if (r.kind !== 'cancel') sent.add(r.uid);
    return !held.has(r.uid);
  });
}
// The same when the first SOS is already on the website and only its rescue is still on this laptop.
function olderRescueWaiting() {
  const ids = new Set(db.prepare("SELECT report_id FROM team_actions WHERE upload_status = 'pending' UNION SELECT report_id FROM hall_actions WHERE upload_status = 'pending'")
    .all().map((a) => a.report_id));
  return queuedReports().some((r) => r.kind !== 'cancel' && reports.some((o) => o.uid === r.uid && o.status === 'synced' && ids.has(o.id)));
}
async function uploadAnswers() {
  await uploadTeamActions(); // before the hall answers, so a team's Rescued closes its ticket first
  await uploadHallActions();
}
async function uploadReports(queue) {
  for (let i = 0; i < queue.length; i += 20) {
    const batch = queue.slice(i, i + 20);
    const out = await sb('/rest/v1/rpc/hub_sync', {
      body: {
        p_hub_id: hub.hub_id,
        p_key: hub.secret,
        p_reports: batch.map((r) => (r.kind === 'cancel'
          ? { kind: 'cancel', id: r.id, uid: r.uid, contact: r.contact, reason: r.reason_code,
              alert_id: r.alert_id_known, sos_id: r.sos_id, phone_ms: r.phone_ms, received_ms: r.received_ms }
          : { id: r.id, uid: r.uid, contact: r.contact, type: r.type, note: r.note,
              lat: r.lat, lng: r.lng, headcount: r.headcount, with_members: r.with_members,
              phone_ms: r.phone_ms, received_ms: r.received_ms })),
      },
    });
    for (const res of out?.results || []) {
      const rep = reports.find((r) => r.id === res.id);
      if (!rep || res.result === 'retry') continue;
      rep.status = ['created', 'already_active', 'canceled', 'no_active_sos'].includes(res.result) ? 'synced' : 'failed';
      rep.result = res.result;
      rep.reason = res.reason || null;
      rep.alert_id = res.alert_id || null;
      rep.synced_ms = Date.now();
    }
    saveReports();
  }
}

// ---------- Upload the hall staff's answers and check-ins (step 6) ----------
// Runs after the SOS uploads, so an answer always finds its SOS on the website.
const ACTION_DONE = ['updated', 'checked_in', 'older'];
const markAction = db.prepare('UPDATE hall_actions SET upload_status = ?, upload_result = ?, uploaded_ms = ? WHERE id = ?');
// An answer for an SOS that will never reach the website (canceled before upload, or cleared
// from this laptop without being uploaded) would otherwise wait forever: mark it not sent.
const NEVER_UPLOADED = 'Its SOS was canceled before it reached the website';
function giveUpOnLocalOnly() {
  for (const a of db.prepare("SELECT id, report_id FROM hall_actions WHERE upload_status = 'pending' AND kind = 'status'").all()) {
    const rep = reports.find((r) => r.id === a.report_id);
    if (rep && rep.status === 'canceled') markAction.run('failed', NEVER_UPLOADED, Date.now(), a.id);
  }
}
async function uploadHallActions() {
  giveUpOnLocalOnly();
  const pending = db.prepare("SELECT * FROM hall_actions WHERE upload_status = 'pending' ORDER BY created_ms").all();
  for (let i = 0; i < pending.length; i += 50) {
    const batch = pending.slice(i, i + 50);
    const out = await sb('/rest/v1/rpc/hub_actions_sync', {
      body: {
        p_hub_id: hub.hub_id,
        p_key: hub.secret,
        p_actions: batch.map((a) => ({
          id: a.id, kind: a.kind, report_id: a.report_id, status: a.status, resident_uid: a.resident_uid,
          center_id: a.center_id, headcount: a.headcount, created_ms: a.created_ms,
        })),
      },
    });
    for (const r of out?.results || []) {
      if (!r.id) continue;
      if (r.result === 'retry') {
        // Its SOS is not on the website yet. Wait only if that SOS is still queued on this laptop.
        const a = batch.find((x) => x.id === r.id);
        const rep = a && reports.find((x) => x.id === a.report_id);
        if (!rep || rep.status !== 'queued') {
          markAction.run('failed', rep ? 'Its SOS is not on the website (was the hub paired again?)' : 'Its SOS was cleared from this laptop before upload', Date.now(), r.id);
        }
        continue;
      }
      const done = ACTION_DONE.includes(r.result);
      markAction.run(done ? 'uploaded' : 'failed', done ? r.result : (r.reason || r.result), Date.now(), r.id);
      if (!done) console.log(`[UPLOAD] A hall action was not accepted: ${r.reason || r.result}`);
    }
  }
}

// ---------- Upload what rescue teams did (rescuers offline, step 7) ----------
// The first claim of an SOS becomes a real dispatch ticket on the website, assigned to that team,
// with the real times. Later updates move it forward, unless the website changed the ticket: then
// the website wins and the update is kept as a note on the ticket (see hub_team_sync).
const TEAM_DONE = ['created', 'updated', 'older', 'noted', 'skipped'];
const markTeam = db.prepare('UPDATE team_actions SET upload_status = ?, upload_result = ?, uploaded_ms = ? WHERE id = ?');
// The website keeps team updates under a UUID. Rescuer phones make ids like "app-mxob35t6-q92ufuli",
// so those are turned into a UUID made from the id: the same id always gives the same UUID, so a resend
// is still recognised as a duplicate.
function uploadId(id) {
  if (UUID_RE.test(id)) return id;
  const h = crypto.createHash('sha256').update(`team-action:${id}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${((parseInt(h[16], 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
// Updates refused before this fix (only because of their id) are tried again once.
db.prepare("UPDATE team_actions SET upload_status = 'pending', upload_result = NULL WHERE upload_status = 'failed' AND upload_result LIKE '%uuid%'").run();
// [HOW] Sync conflict: if the website already changed the ticket, the website wins and the offline step is kept as a note. SQL function: hub_team_sync.
async function uploadTeamActions() {
  for (const a of db.prepare("SELECT id, report_id FROM team_actions WHERE upload_status = 'pending'").all()) {
    const rep = reports.find((r) => r.id === a.report_id);
    if (rep && rep.status === 'canceled') markTeam.run('failed', NEVER_UPLOADED, Date.now(), a.id);
  }
  const pending = db.prepare("SELECT * FROM team_actions WHERE upload_status = 'pending' ORDER BY received_ms, rowid").all();
  for (let i = 0; i < pending.length; i += 50) {
    const batch = pending.slice(i, i + 50);
    const out = await sb('/rest/v1/rpc/hub_team_sync', {
      body: {
        p_hub_id: hub.hub_id,
        p_key: hub.secret,
        p_actions: batch.map((a) => ({
          id: uploadId(a.id), kind: a.kind, report_id: a.report_id, unit_id: a.unit_id, rescuer_uid: a.rescuer_uid,
          center_name: a.center_name, reason: a.reason, created_ms: a.created_ms,
        })),
      },
    });
    const byUpload = new Map(batch.map((a) => [uploadId(a.id), a.id]));
    for (const res of out?.results || []) {
      if (!res.id) continue;
      const r = { ...res, id: byUpload.get(res.id) || res.id }; // back to this laptop's id
      if (r.result === 'retry') {
        const a = batch.find((x) => x.id === r.id);
        const rep = a && reports.find((x) => x.id === a.report_id);
        if (!rep || rep.status !== 'queued') {
          markTeam.run('failed', rep ? 'Its SOS is not on the website (was the hub paired again?)' : 'Its SOS was cleared from this laptop before upload', Date.now(), r.id);
        }
        continue;
      }
      const done = TEAM_DONE.includes(r.result);
      markTeam.run(done ? 'uploaded' : 'failed', done ? (r.reason || r.result) : (r.reason || r.result), Date.now(), r.id);
      if (!done) console.log(`[UPLOAD] A team update was not accepted: ${r.reason || r.result}`);
    }
  }
}

// ---------- What the website did with the uploaded SOS ----------
// The website may close or cancel an SOS, or send a team, after the hub uploaded it. Ask, so the
// hall screen and the rescuer phones stop showing an SOS that is already finished.
async function checkWebStatus() {
  const recent = reports.filter((r) => r.kind !== 'cancel' && r.status === 'synced' && r.alert_id
    && Date.now() - r.received_ms < WEB_CHECK_FOR_MS && !['resolved', 'cancelled'].includes(r.web?.status));
  if (!recent.length) return;
  let changed = false;
  for (let i = 0; i < recent.length; i += 200) {
    const ids = recent.slice(i, i + 200).map((r) => r.id);
    const rows = await sb('/rest/v1/rpc/hub_alert_status', { body: { p_hub_id: hub.hub_id, p_key: hub.secret, p_report_ids: ids } });
    for (const w of Array.isArray(rows) ? rows : []) {
      const rep = reports.find((r) => r.id === w.report_id);
      if (!rep) continue;
      const web = { status: w.status, ticket_status: w.ticket_status || null, team: w.team || null, checked_ms: Date.now() };
      if (JSON.stringify({ ...rep.web, checked_ms: 0 }) !== JSON.stringify({ ...web, checked_ms: 0 })) changed = true;
      rep.web = web;
    }
  }
  if (changed) saveReports();
}
const webClosed = (r) => ['resolved', 'cancelled'].includes(r.web?.status);

// ---------- Offline copy of the barangay (step 2) ----------
// [HOW] Offline copy of residents, centers and teams: downloaded every 5 minutes while online. A broken or empty copy never replaces a good one.
async function downloadSnapshot() {
  if (state.downloading || state.moving || !hub) return;
  state.downloading = true;
  try {
    if (!(await checkOnline())) return;
    const asked = Date.now(); // [CENTER-FULL] check-ins uploaded before this moment are in the website's count
    const snap = await sb('/rest/v1/rpc/hub_snapshot', { body: { p_hub_id: hub.hub_id, p_key: hub.secret }, timeoutMs: 20000 });
    // Never swap a good copy for a broken one: keep the old copy if this one looks incomplete.
    if (!snap || !Array.isArray(snap.residents) || !Array.isArray(snap.centers)) {
      throw new Error('the website sent an incomplete copy, so the old copy was kept');
    }
    // [HUB-MOVE] The website says which barangay this hub serves. If this laptop missed that (it was switched
    // off in the middle of a move), it catches up here.
    if (snap.barangay_id && snap.barangay_id !== hub.barangay_id) useBarangay(snap.barangay_id, snap.barangay_name);
    const had = db.prepare(`SELECT COUNT(*) AS n FROM residents WHERE ${OWN}`).get(ownId()).n;
    if (had > 0 && snap.residents.length === 0) {
      throw new Error(`the new copy had no residents (this laptop has ${had}), so the old copy was kept`);
    }
    // [HUB-VISITORS] Short details of everyone else, so a visitor's SOS has a name here too. If only this part
    // fails, the last list of visitors is kept. 404 = the website does not have hub_visitors yet.
    let others = null; let othersError = null;
    try {
      others = await sb('/rest/v1/rpc/hub_visitors', { body: { p_hub_id: hub.hub_id, p_key: hub.secret }, timeoutMs: 20000 });
      if (!Array.isArray(others?.residents)) others = null;
    } catch (e) { if (e.status !== 404) othersError = e.message; }
    // [HALL-CODE] The rescuers' secret codes. If this part fails, the last ones are kept. 404 = the website does not
    // have hub_rescuer_codes yet: staff press Allow, as before.
    let codes = null; let codesError = null;
    try {
      codes = await sb('/rest/v1/rpc/hub_rescuer_codes', { body: { p_hub_id: hub.hub_id, p_key: hub.secret }, timeoutMs: 20000 });
    } catch (e) { if (e.status !== 404) codesError = e.message; }
    const b = (v) => (v === null || v === undefined ? null : v ? 1 : 0);
    const n = (v) => (v === null || v === undefined || v === '' ? null : Number(v));
    db.exec('BEGIN');
    try {
      if (others) db.exec('DELETE FROM residents; DELETE FROM household_members;');
      else {
        db.prepare(`DELETE FROM residents WHERE ${OWN}`).run(ownId());
        db.exec('DELETE FROM household_members WHERE household_id IN (SELECT household_id FROM households)');
      }
      db.exec('DELETE FROM households; DELETE FROM evacuation_centers;');
      const own = { barangay_id: hub.barangay_id, barangay_name: hub.barangay_name };
      const r = db.prepare(`INSERT OR REPLACE INTO residents (uid, name, contact, contact_key, verified, sex, birthdate, mobility, sitio,
        address, landmark, is_pregnant, needs, household_id, lat, lng, emerg_name, emerg_no, barangay_id, barangay_name)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      // This barangay last: if someone moved here between the two answers, their full record is the one that stays.
      for (const x of [...(others?.residents || []), ...snap.residents.map((p) => ({ ...p, ...own }))]) {
        r.run(x.uid, x.name || null, x.contact || null, contactKey(x.contact), b(x.verified), x.sex || null, x.birthdate || null,
          x.mobility || null, x.sitio || null, x.address || null, x.landmark || null, b(x.is_pregnant), x.needs || null,
          x.household_id || null, n(x.lat), n(x.lng), x.emerg_name || null, x.emerg_no || null, x.barangay_id ?? 0, x.barangay_name || null);
      }
      const h = db.prepare('INSERT INTO households VALUES (?,?,?,?,?,?)');
      for (const x of snap.households || []) h.run(x.household_id, x.name || null, x.head_uid || null, x.sitio || null, x.house_type || null, x.floor_level || null);
      const m = db.prepare('INSERT OR REPLACE INTO household_members VALUES (?,?,?,?,?,?,?,?,?,?)');
      for (const x of [...(others?.members || []), ...(snap.members || [])]) {
        m.run(x.member_id, x.household_id, x.name || null, x.relationship || null, x.sex || null, x.birthdate || null,
          x.age_group || null, b(x.is_pregnant), x.mobility || null, x.needs || null);
      }
      const c = db.prepare(`INSERT INTO evacuation_centers (center_id, name, type, lat, lng, capacity, status, barangay_id, occupied, reserved, barangay_name)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
      for (const x of snap.centers || []) {
        c.run(x.center_id, x.name || null, x.type || null, n(x.lat), n(x.lng), n(x.capacity), x.status || null, n(x.barangay_id), n(x.occupied), n(x.reserved),
          x.barangay_name || null);
      }
      setMeta('centers_counted_ms', snap.centers.some((x) => x.occupied != null) ? asked : 0);
      endOldCheckins(asked);
      if (Array.isArray(snap.rescuers)) { // older hub_snapshot versions have no rescuers: keep what we had
        for (const t of ['rescue_teams', 'rescuers']) {
          if (others) db.exec(`DELETE FROM ${t}`); else db.prepare(`DELETE FROM ${t} WHERE ${OWN}`).run(ownId());
        }
        const t = db.prepare('INSERT OR REPLACE INTO rescue_teams (unit_id, name, capabilities, active, barangay_id, barangay_name) VALUES (?,?,?,?,?,?)');
        for (const x of [...(others?.teams || []), ...(snap.teams || []).map((p) => ({ ...p, ...own }))]) {
          t.run(n(x.unit_id), x.name || null, JSON.stringify(x.capabilities || []), b(x.active), x.barangay_id ?? 0, x.barangay_name || null);
        }
        const rr = db.prepare('INSERT OR REPLACE INTO rescuers (uid, name, contact, email, unit_id, barangay_id, barangay_name) VALUES (?,?,?,?,?,?,?)');
        for (const x of [...(others?.rescuers || []), ...snap.rescuers.map((p) => ({ ...p, ...own }))]) {
          rr.run(x.uid, x.name || null, x.contact || null, x.email || null, n(x.unit_id), x.barangay_id ?? 0, x.barangay_name || null);
        }
      }
      if (Array.isArray(codes)) { // [HALL-CODE]
        db.exec('DELETE FROM rescuer_codes');
        const c = db.prepare('INSERT OR REPLACE INTO rescuer_codes (uid, code) VALUES (?, ?)');
        for (const x of codes) if (HALL_CODE_RE.test(String(x.code || ''))) c.run(String(x.uid).toLowerCase(), x.code);
      }
      setMeta('snapshot_ms', Date.now());
      setMeta('snapshot_barangay', snap.barangay_name || '');
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
    state.snapshotError = othersError ? `Copied this barangay, but not the visitors from other barangays (${othersError}). The last list of visitors was kept.`
      : codesError ? `Copied everything except the rescuers' hall codes (${codesError}). The last ones were kept.` : null;
    if (!Number(getMeta('tiles_count'))) setTimeout(() => saveMapTiles().catch(() => {}), 1000); // the street map, once
    console.log(`[COPY] ${snap.residents?.length || 0} residents, ${snap.households?.length || 0} households, ${snap.centers?.length || 0} evacuation centers, ${snap.rescuers?.length ?? 0} rescuers saved offline${others ? `, and ${others.residents.length} residents of other barangays` : ''}.`);
  } catch (e) {
    state.snapshotError = `Could not copy the residents list: ${e.message}`;
  } finally {
    state.downloading = false;
  }
}

// ---------- [HUB-MOVE] This hub serves another barangay from now on ----------
// Nothing is erased: who is a visitor is worked out from this one setting (isVisitor above).
function useBarangay(barangayId, barangayName) {
  for (const t of ['residents', 'rescue_teams', 'rescuers']) { // an old copy with no barangay on it: it was the last one's
    db.prepare(`UPDATE ${t} SET barangay_id = ?, barangay_name = ? WHERE barangay_id IS NULL`).run(ownId(), hub.barangay_name || null);
  }
  hub = { ...hub, barangay_id: Number(barangayId), barangay_name: barangayName || null };
  writeJson(HUB_FILE, hub);
  sessions.clear(); // browsers unlocked for the old barangay must type the PIN again (rescuer phones stay)
  setMeta('tiles_count', 0); // the street map is saved again for the new area (the old pieces stay)
  db.prepare("DELETE FROM meta WHERE key = 'tiles_area'").run();
  console.log(`[MOVE] This hub now serves Barangay ${hub.barangay_name}.`);
}
const waitingToUpload = () => reports.filter((r) => r.status === 'queued').length
  + db.prepare("SELECT (SELECT COUNT(*) FROM hall_actions WHERE upload_status = 'pending') + (SELECT COUNT(*) FROM team_actions WHERE upload_status = 'pending') AS n").get().n;
// The "Move this hub" card on the admin website (src/components/HubMoveCard.tsx) calls this. It needs:
//   1. the staff PIN of this laptop, 2. internet, 3. an admin of the NEW barangay, signed in on the website
//   (hub_move in the database checks that), and 4. nothing left to upload, because an SOS still waiting here
//   would be filed under the new barangay.
async function moveHub({ access_token, barangay_id, pin }) {
  if (!hub) throw bad(400, 'Pair the hub first.');
  if (!hub.pin_hash) throw bad(400, 'Set a staff PIN on the hub screen (localhost:8787) first.');
  if (!access_token) throw bad(400, 'Sign in to the website first.');
  if (state.moving) throw bad(409, 'The hub is already moving. Wait a moment.');
  checkPin(String(pin || ''));
  if (Number(barangay_id) === hub.barangay_id) throw bad(400, `This hub already serves ${hub.barangay_name || 'that barangay'}.`);
  state.moving = 'uploading';
  try {
    if (!(await checkOnline())) throw bad(503, 'Moving the hub needs internet on this laptop. Nothing was changed.');
    for (let i = 0; i < 200 && (state.syncing || state.downloading); i++) await new Promise((ok) => setTimeout(ok, 100)); // let a running one finish
    await syncNow();
    const left = waitingToUpload();
    if (left) throw bad(409, `${left} ${left === 1 ? 'thing is' : 'things are'} still waiting to upload, so the hub was not moved. ${state.lastError ? `The website said: ${state.lastError}` : 'Try again in a moment.'}`);
    state.moving = 'saving';
    let out;
    try { out = await sb('/rest/v1/rpc/hub_move', { token: String(access_token), body: { p_hub_id: hub.hub_id, p_key: hub.secret, p_barangay_id: Number(barangay_id) } }); }
    catch (e) {
      if (!e.status) throw bad(503, 'The internet dropped, so the move was not confirmed. Wait a moment and look again.');
      throw bad(e.status === 404 ? 409 : 403, /administrator/i.test(e.message) ? 'Your account is not an admin of that barangay.'
        : e.status === 404 ? 'The website does not know how to move a hub yet (20261224_02 is missing).' : e.message);
    }
    useBarangay(out.barangay_id, out.barangay_name);
  } finally { state.moving = false; }
  const before = Number(getMeta('snapshot_ms')) || 0;
  await downloadSnapshot();
  return { barangay_id: hub.barangay_id, barangay_name: hub.barangay_name, copied: (Number(getMeta('snapshot_ms')) || 0) > before,
    residents: dbInfo().tables.residents, token: newSession() }; // whoever moved it stays unlocked
}

// [CENTER-FULL] When the website counts nobody in a center any more (everyone went home), the hall's old
// check-ins there are over, so its lists start clean too. One the website refused is over after a day.
function endOldCheckins(asked) {
  db.prepare(`UPDATE hall_actions SET ended_ms = ? WHERE kind = 'checkin' AND ended_ms IS NULL AND (
      (upload_status = 'uploaded' AND uploaded_ms <= ? AND center_id IN (SELECT center_id FROM evacuation_centers WHERE occupied = 0))
      OR (upload_status = 'failed' AND created_ms < ?))`).run(asked, asked, asked - DAY_MS);
  // Someone whose last check-in is over is not at an earlier center either.
  db.prepare(`UPDATE hall_actions SET ended_ms = ? WHERE kind = 'checkin' AND ended_ms IS NULL AND EXISTS (SELECT 1 FROM hall_actions later
      WHERE later.kind = 'checkin' AND later.ended_ms IS NOT NULL AND later.resident_uid = hall_actions.resident_uid AND later.created_ms > hall_actions.created_ms)`).run(asked);
}

// ---------- Who sent this SOS? (step 4) ----------
function distanceKm(aLat, aLng, bLat, bLng) {
  const rad = (d) => (d * Math.PI) / 180;
  const x = Math.sin(rad(bLat - aLat) / 2) ** 2 + Math.cos(rad(aLat)) * Math.cos(rad(bLat)) * Math.sin(rad(bLng - aLng) / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(x));
}
// ---------- [CENTER-FULL] Full, go next: which centers have room, with no internet ----------
// The hall screen, the website's Hall mode and the rescuer phones all read this one count:
//   people inside = what the website counted when this laptop last copied the barangay
//                 + people this hall checked in that were not in that count yet
//   free spaces   = capacity - people inside - places the website holds for people on the way
// Someone checked in twice counts once, at the last center they were checked in to.
function checkinsNow() {
  const countedAt = Number(getMeta('centers_counted_ms')) || 0;
  const last = new Map(); // person -> their newest check-in
  for (const a of db.prepare(`SELECT center_id, center_name, report_id, resident_uid, resident_name, household_id, headcount, created_ms, upload_status, uploaded_ms
      FROM hall_actions WHERE kind = 'checkin' AND ended_ms IS NULL ORDER BY created_ms`).all()) {
    last.set(a.resident_uid || a.report_id || a.resident_name, { ...a, counted: a.upload_status === 'uploaded' && a.uploaded_ms <= countedAt });
  }
  return [...last.values()];
}
function centersNow() {
  const here = checkinsNow();
  return db.prepare('SELECT * FROM evacuation_centers ORDER BY name').all().map((c) => {
    const checkins = here.filter((a) => (a.center_id != null ? a.center_id === c.center_id : a.center_name === c.name));
    const occupied = (c.occupied || 0) + checkins.reduce((n, a) => n + (a.counted ? 0 : Number(a.headcount) || 0), 0);
    const free = /full/i.test(c.status || '') ? 0
      : c.capacity > 0 ? Math.max(0, c.capacity - occupied - (c.reserved || 0)) : null; // null: its capacity is not set
    return { ...c, occupied, free, full: free === 0, closed: /closed|inactive/i.test(c.status || ''), checkins,
      room: free === null ? '' : free === 0 ? 'FULL' : `${free} of ${c.capacity} space${c.capacity === 1 ? '' : 's'} free` };
  });
}
// The nearest open center with room for the whole group. If a nearer one was passed over, say why.
// [HOW] Nearest center with room, offline: closed and full centers are skipped, and the screen says why a nearer one was passed over. If all are full, the nearest one shows as FULL.
function nearestCenter(lat, lng, people, centers) {
  if (lat == null || lng == null) return null;
  let nearest = null; let withRoom = null; let fits = null;
  for (const c of centers) {
    if (c.closed || c.lat == null || c.lng == null) continue;
    const at = { c, km: distanceKm(lat, lng, c.lat, c.lng) };
    const nearer = (best) => (!best || at.km < best.km ? at : best);
    nearest = nearer(nearest);
    if (!c.full) withRoom = nearer(withRoom);
    if (c.free === null || c.free >= people) fits = nearer(fits);
  }
  const pick = fits || withRoom || nearest; // when every center is full: the nearest one, marked full
  if (!pick) return null;
  const { center_id, name, capacity, free, full, room } = pick.c;
  const passed = nearest.c;
  return { center_id, name, capacity, free, full, room, km: Math.round(pick.km * 100) / 100,
    skipped: passed === pick.c ? null
      : passed.full ? `${passed.name} is nearer but full.`
      : `${passed.name} is nearer but has only ${passed.free} space${passed.free === 1 ? '' : 's'} left.` };
}
// Where a household should go: the center this hall already checked them in to, or else the nearest with room.
function centerFor(uid, lat, lng, people, centers) {
  const at = centers.find((c) => c.checkins.some((a) => a.resident_uid === uid));
  if (!at) return nearestCenter(lat, lng, people, centers);
  const km = [lat, lng, at.lat, at.lng].every((v) => v != null) ? Math.round(distanceKm(lat, lng, at.lat, at.lng) * 100) / 100 : null;
  return { center_id: at.center_id, name: at.name, capacity: at.capacity, km, arrived: true };
}
function householdOf(householdId) {
  if (!householdId) return null;
  const h = db.prepare('SELECT * FROM households WHERE household_id = ?').get(householdId);
  const members = db.prepare('SELECT name, relationship, age_group, is_pregnant, mobility, needs FROM household_members WHERE household_id = ? ORDER BY name').all(householdId);
  return { name: h?.name || null, sitio: h?.sitio || null, floor_level: h?.floor_level || null, house_type: h?.house_type || null, members };
}
// 60 and up, for the priority score the rescuer app works out (src/lib/hallSos.js there).
const isSenior = (birthdate) => !!birthdate && Date.now() - new Date(birthdate).getTime() >= 60 * 365.25 * 864e5;
const householdSize = (household) => (household ? household.members.length + 1 : 1);
function lookupResident(rep, centers = centersNow()) {
  const res = db.prepare('SELECT * FROM residents WHERE uid = ?').get(rep.uid || '')
    || (contactKey(rep.contact) && db.prepare('SELECT * FROM residents WHERE contact_key = ?').get(contactKey(rep.contact)));
  if (!res) return { found: false };
  const lat = rep.lat ?? res.lat; const lng = rep.lng ?? res.lng;
  const household = householdOf(res.household_id);
  return {
    found: true,
    visitor: isVisitor(res), barangay: res.barangay_name || hub?.barangay_name || null, // [HUB-VISITORS]
    name: res.name, contact: res.contact, verified: !!res.verified, sitio: res.sitio, address: res.address, landmark: res.landmark,
    mobility: res.mobility, is_pregnant: !!res.is_pregnant, senior: isSenior(res.birthdate), needs: res.needs, emerg_name: res.emerg_name, emerg_no: res.emerg_no,
    household,
    center: centerFor(res.uid, lat, lng, rep.headcount || householdSize(household), centers), // [CENTER-FULL]
    center_from: rep.lat != null ? 'SOS location' : 'home pin',
  };
}

// ---------- Staff PIN (step 3) ----------
// The PIN is stored only as a salted hash in hub.json. Unlocking gives the laptop's browser a
// token for one shift; resident details are only served with that token.
const sessions = new Map(); // token -> expires_ms
const pinGuard = { fails: 0, until: 0 };
// [HOW] Staff PIN: only a salted hash (scrypt) is saved, never the PIN. 5 wrong tries = wait 30 seconds. An unlock lasts 8 hours.
const hashPin = (pin, salt) => crypto.scryptSync(String(pin), salt, 32).toString('hex');
function checkPin(pin) {
  if (Date.now() < pinGuard.until) {
    throw Object.assign(new Error(`Too many wrong PINs. Try again in ${Math.ceil((pinGuard.until - Date.now()) / 1000)} seconds.`), { status: 429 });
  }
  const ok = hub?.pin_hash && crypto.timingSafeEqual(Buffer.from(hashPin(pin, hub.pin_salt), 'hex'), Buffer.from(hub.pin_hash, 'hex'));
  if (!ok) {
    pinGuard.fails += 1;
    if (pinGuard.fails >= 5) { pinGuard.until = Date.now() + 30_000; pinGuard.fails = 0; }
    throw Object.assign(new Error('Wrong PIN.'), { status: 401 });
  }
  pinGuard.fails = 0;
}
// A new PIN: everyone else unlocked with the old PIN is locked out (rescuer phones are not affected).
function savePin(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  hub = { ...hub, pin_salt: salt, pin_hash: hashPin(pin, salt) };
  writeJson(HUB_FILE, hub);
  sessions.clear();
  pinGuard.fails = 0; pinGuard.until = 0;
}
// Forgot PIN: is this a barangay admin of this hub's barangay? Needs internet. The password is not kept.
async function adminCheck(email, password) {
  if (!email || !password) throw bad(400, 'Type the barangay admin email and password.');
  if (!(await checkOnline())) throw bad(503, 'Forgot PIN needs internet on this laptop. Connect the laptop to a WiFi with internet for a moment, then try again.');
  let session;
  try { session = await sb('/auth/v1/token?grant_type=password', { body: { email, password } }); }
  catch { throw bad(401, 'Wrong email or password.'); }
  try {
    const out = await sb('/rest/v1/rpc/hub_admin_check', { token: session.access_token, body: { p_hub_id: hub.hub_id, p_key: hub.secret } });
    return out?.admin || 'Barangay admin';
  } catch (e) {
    throw bad(403, /administrator/i.test(e.message) ? 'That account is not an admin of this barangay.' : e.message);
  }
}
function newSession() {
  const token = crypto.randomBytes(24).toString('hex');
  sessions.set(token, Date.now() + UNLOCK_FOR_MS);
  return token;
}
function unlocked(req) {
  const token = String(req.headers['x-hub-token'] || '');
  const exp = sessions.get(token);
  if (!exp) return false;
  if (exp < Date.now()) { sessions.delete(token); return false; }
  return true;
}
// [HUB-VISITORS] With nothing typed: this barangay, plus visitors who are checked in. Typing something, or
// everyone = true, also finds people of other barangays. This barangay always comes first.
function residentsList(q, limit = 200, everyone = false) {
  const typed = String(q || '').trim().toLowerCase();
  const term = `%${typed}%`;
  const rows = db.prepare(`SELECT uid, name, contact, verified, sitio, address, landmark, mobility, is_pregnant, needs, household_id, lat, lng, barangay_id, barangay_name
    FROM residents WHERE (lower(coalesce(name,'')) LIKE ? OR coalesce(contact,'') LIKE ? OR lower(coalesce(sitio,'')) LIKE ? OR lower(coalesce(address,'')) LIKE ? OR lower(coalesce(barangay_name,'')) LIKE ?)
      AND (? OR ${OWN} OR uid IN (SELECT resident_uid FROM hall_actions WHERE kind = 'checkin' AND ended_ms IS NULL))
    ORDER BY ${OWN} DESC, name LIMIT ?`).all(term, term, term, term, term, everyone || typed ? 1 : 0, ownId(), ownId(), limit);
  const centers = centersNow();
  return rows.map(({ lat, lng, barangay_id, barangay_name, ...r }) => {
    const household = householdOf(r.household_id);
    return { ...r, visitor: isVisitor({ barangay_id }), barangay: barangay_name || hub?.barangay_name || null, verified: !!r.verified, is_pregnant: !!r.is_pregnant, household,
      center: centerFor(r.uid, lat, lng, householdSize(household), centers) }; // [CENTER-FULL] picked first in the check-in list
  });
}

// "Ibabao" for someone who lives in another barangay, null for this barangay's own people. [HUB-VISITORS]
function visitorFrom(uid) {
  const r = uid && db.prepare('SELECT barangay_id, barangay_name FROM residents WHERE uid = ?').get(uid);
  return r && isVisitor(r) ? r.barangay_name || 'another barangay' : null;
}
// Hall mode on the website: everything the admin dashboard needs to open offline, read from this
// barangay's offline copy. Read only.
function hallSnapshot() {
  const members = db.prepare('SELECT * FROM household_members ORDER BY name').all();
  const byHousehold = new Map();
  for (const m of members) {
    if (!byHousehold.has(m.household_id)) byHousehold.set(m.household_id, []);
    byHousehold.get(m.household_id).push({ ...m, is_pregnant: !!m.is_pregnant });
  }
  const households = new Map(db.prepare('SELECT * FROM households').all().map((h) => [h.household_id, h]));
  // Only this barangay's people: the website's lists, map and counts are about them. [HUB-VISITORS]
  const residents = db.prepare(`SELECT * FROM residents WHERE ${OWN} ORDER BY name`).all(ownId()).map(({ contact_key, barangay_id, barangay_name, ...r }) => {
    const h = households.get(r.household_id);
    return {
      ...r, verified: !!r.verified, is_pregnant: !!r.is_pregnant,
      household: h ? { name: h.name, head_uid: h.head_uid, sitio: h.sitio, house_type: h.house_type, floor_level: h.floor_level } : null,
      members: byHousehold.get(r.household_id) || [],
    };
  });
  return {
    barangay: hub ? { barangay_id: hub.barangay_id, barangay_name: hub.barangay_name } : null,
    copied_at: getMeta('snapshot_ms') ? Number(getMeta('snapshot_ms')) : null,
    residents, centers: centersNow().map((c) => ({ ...c, checkins: c.checkins.map((a) => ({ ...a, from: visitorFrom(a.resident_uid) })) })), // [CENTER-FULL]
  };
}

// ---------- Rescuer phones: "Connect to hall" (rescuers offline, step 2) ----------
// A signed-in rescuer's app connects by itself on the hall WiFi. Their account must be on the copied rescuer
// list (any barangay, so a team that comes to help can connect too [HUB-VISITORS]), and the phone must prove it
// is signed in as that rescuer [HALL-CODE]. If it can't (an older app, or no code yet), the staff press Allow.
// The phone then keeps a token that works for one 12-hour shift; staff can remove it at any time.
const sha256 = (v) => crypto.createHash('sha256').update(String(v)).digest('hex');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function teamOf(unitId) {
  const t = unitId == null ? null : db.prepare('SELECT unit_id, name, capabilities, active FROM rescue_teams WHERE unit_id = ?').get(unitId);
  if (!t) return null;
  let capabilities = [];
  try { capabilities = JSON.parse(t.capabilities || '[]'); } catch { /* keep empty */ }
  return { ...t, capabilities, active: !!t.active };
}
// [HALL-CODE] The random question. Each one works once, for one minute. The phone answers by scrambling it with its
// secret code (AES-128); this laptop has the same code in its offline copy and checks the answer. The code itself
// never goes over the WiFi, so someone listening learns nothing they can use again.
const questions = new Map(); // question -> expires_ms
function askQuestion() {
  const now = Date.now();
  for (const [q, until] of questions) if (until < now || questions.size > 500) questions.delete(q);
  const question = crypto.randomBytes(16).toString('hex');
  questions.set(question, now + 60_000);
  return { question };
}
function provesCode(uid, question, answer) {
  const until = questions.get(String(question || ''));
  questions.delete(String(question || ''));
  const code = db.prepare('SELECT code FROM rescuer_codes WHERE uid = ?').get(String(uid).toLowerCase())?.code;
  if (!until || until < Date.now() || !code || !HALL_CODE_RE.test(String(answer || ''))) return false;
  const aes = crypto.createCipheriv('aes-128-ctr', Buffer.from(code, 'hex'), Buffer.from(question, 'hex'));
  return crypto.timingSafeEqual(Buffer.concat([aes.update(Buffer.alloc(16)), aes.final()]), Buffer.from(answer, 'hex'));
}
// Staff pressed Remove or Don't allow on this phone: it can't come back by itself, only through Allow.
const turnedAway = (uid, device) => ['removed', 'denied'].includes(db.prepare(`SELECT status FROM rescuer_devices
  WHERE uid = ? AND device IS ? AND status IN ('allowed', 'removed', 'denied') ORDER BY decided_ms DESC LIMIT 1`).get(uid, device)?.status);
// Allowed for one shift. The same phone's earlier line leaves the list, so each phone is shown once.
function allowDevice(d, now = Date.now()) {
  db.prepare("UPDATE rescuer_devices SET status = 'allowed', decided_ms = ?, expires_ms = ? WHERE id = ?").run(now, now + RESCUER_SHIFT_MS, d.id);
  db.prepare("UPDATE rescuer_devices SET status = 'replaced', decided_ms = ? WHERE uid = ? AND device IS ? AND status = 'allowed' AND id <> ?").run(now, d.uid, d.device, d.id);
}
// [HOW] Can a stranger on the hall WiFi pretend to be a rescuer? No: the phone must answer a random question with that rescuer's secret code, which only a signed-in rescuer's phone gets from the website. It lasts 12 hours, and staff can remove a phone.
// auto = the app did this by itself. Then a phone that can't prove it does not become a request on the hall screen.
function connectRescuer({ uid, device, question, answer, auto }, ip) {
  if (!UUID_RE.test(String(uid || ''))) throw Object.assign(new Error('Sign in to the app as a rescuer first.'), { status: 400 });
  const r = db.prepare('SELECT * FROM rescuers WHERE uid = ?').get(String(uid).toLowerCase())
    || db.prepare('SELECT * FROM rescuers WHERE lower(uid) = lower(?)').get(String(uid));
  if (!r) {
    throw Object.assign(new Error("Your account is not on the hall's rescuer list. Ask the hall to press Download now while the laptop has internet."), { status: 403 });
  }
  const team = teamOf(r.unit_id);
  const token = crypto.randomBytes(32).toString('hex');
  const row = { id: crypto.randomUUID(), uid: r.uid, name: r.name, unit_id: r.unit_id, team_name: team?.name || null,
    device: String(device || '').slice(0, 60) || null, requested_ms: Date.now() };
  const proven = provesCode(r.uid, question, answer) && !turnedAway(row.uid, row.device); // [HALL-CODE]
  if (auto && !proven) throw Object.assign(new Error('The hall staff must press Allow for this phone. Open Profile and tap Connect to hall.'), { status: 403 });
  db.exec('BEGIN');
  try {
    // One request per rescuer at a time: an older waiting request from them is replaced.
    db.prepare("UPDATE rescuer_devices SET status = 'replaced', decided_ms = ? WHERE uid = ? AND status = 'pending'").run(Date.now(), r.uid);
    db.prepare(`INSERT INTO rescuer_devices (id, token_hash, uid, name, unit_id, team_name, device, status, requested_ms, last_seen_ms, from_ip)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`).run(row.id, sha256(token), row.uid, row.name, row.unit_id, row.team_name,
      row.device, row.requested_ms, row.requested_ms, ip || null);
    if (proven) allowDevice(row);
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  console.log(`[RESCUER] ${r.name}${team ? ' (' + team.name + ')' : ''} ${proven ? 'connected. The phone proved it is signed in as this rescuer.' : 'asks to connect. Allow it on the hall screen.'}`);
  return { token, ...deviceView(db.prepare('SELECT * FROM rescuer_devices WHERE id = ?').get(row.id)) };
}
function deviceView(d) {
  const expired = d.status === 'allowed' && d.expires_ms && d.expires_ms < Date.now();
  const from = db.prepare('SELECT barangay_id, barangay_name FROM rescuers WHERE uid = ?').get(d.uid);
  return { id: d.id, status: expired ? 'expired' : d.status, name: d.name, team: d.team_name, unit_id: d.unit_id,
    from: from && isVisitor(from) ? from.barangay_name || 'another barangay' : null, // [HUB-VISITORS]
    device: d.device, requested_ms: d.requested_ms, decided_ms: d.decided_ms, expires_ms: d.expires_ms, last_seen_ms: d.last_seen_ms };
}
// The phone's record from its X-Rescuer-Token header (any status), or null.
function deviceFor(req) {
  const token = String(req.headers['x-rescuer-token'] || '');
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  const d = db.prepare('SELECT * FROM rescuer_devices WHERE token_hash = ?').get(sha256(token));
  if (d) db.prepare('UPDATE rescuer_devices SET last_seen_ms = ? WHERE id = ?').run(Date.now(), d.id);
  return d || null;
}
// For the later steps: the rescuer behind this request, only if the hall allowed the phone.
function allowedRescuer(req) {
  const d = deviceFor(req);
  if (!d || deviceView(d).status !== 'allowed') {
    throw Object.assign(new Error('This phone is not connected to the hall. Tap Connect to hall and ask the staff to allow it.'), { status: 401 });
  }
  return d;
}
function decideDevice({ id, action }) {
  const d = db.prepare('SELECT * FROM rescuer_devices WHERE id = ?').get(String(id || ''));
  if (!d) throw Object.assign(new Error('That phone is not in the list any more.'), { status: 404 });
  const now = Date.now();
  if (action === 'allow') {
    if (d.status !== 'pending') throw Object.assign(new Error('Only a waiting request can be allowed.'), { status: 400 });
    allowDevice(d, now);
  } else if (action === 'deny' || action === 'remove') {
    db.prepare('UPDATE rescuer_devices SET status = ?, decided_ms = ? WHERE id = ?').run(action === 'deny' ? 'denied' : 'removed', now, d.id);
  } else throw Object.assign(new Error('Unknown action.'), { status: 400 });
  console.log(`[RESCUER] ${d.name}: ${action === 'allow' ? 'allowed for 12 hours' : action === 'deny' ? 'not allowed' : 'removed'}`);
  return deviceView(db.prepare('SELECT * FROM rescuer_devices WHERE id = ?').get(d.id));
}
// For the hall screen: waiting and allowed phones first, then the last few others.
function devicesList() {
  const rows = db.prepare('SELECT * FROM rescuer_devices ORDER BY requested_ms DESC LIMIT 60').all().map(deviceView);
  const rank = { pending: 0, allowed: 1 };
  const live = rows.filter((d) => d.status in rank).sort((a, b) => rank[a.status] - rank[b.status] || b.requested_ms - a.requested_ms);
  return [...live, ...rows.filter((d) => !(d.status in rank) && d.status !== 'replaced').slice(0, 10)];
}
// The hall's SOS list for an allowed rescuer phone (rescuers offline, step 3): every SOS that
// still needs help (not canceled, not rejected, hall has not marked it Rescued), with who sent
// it from the offline copy, plus the evacuation centers for the map.
function rescuerSosList(unitId = null, centers = centersNow()) {
  return reports
    .filter((r) => r.kind !== 'cancel' && (r.status === 'queued' || r.status === 'synced') && Date.now() - r.received_ms < DAY_MS)
    .filter((r) => !webClosed(r)) // closed or cancelled on the website since it was uploaded
    .map((r) => ({ r, hall: latestStatus(r.id) }))
    .filter(({ hall }) => hall?.status !== 'rescued')
    .map(({ r, hall }) => {
      const who = lookupResident(r, centers);
      const home = who.found ? db.prepare('SELECT lat, lng FROM residents WHERE uid = ? OR contact_key = ?').get(r.uid || '', contactKey(r.contact) || '') : null;
      return {
        id: r.id, type: r.type, received_ms: r.received_ms, headcount: r.headcount, note: r.note,
        uid: r.uid || null, alert_id: r.alert_id || null, // the app never rings twice for one SOS (src/lib/hallSos.js)
        name: who.found ? who.name : r.name || 'Resident', contact: r.contact,
        lat: r.lat ?? home?.lat ?? null, lng: r.lng ?? home?.lng ?? null,
        home_lat: home?.lat ?? null, home_lng: home?.lng ?? null,
        location_from: r.lat != null ? 'sos' : home?.lat != null ? 'home' : 'none',
        uploaded: r.status === 'synced', hall, who, web: r.web || null,
        team: teamState(r.id), mine: unitId != null && teamState(r.id)?.unit_id === unitId,
      };
    })
    .sort((a, b) => a.received_ms - b.received_ms); // who sent first. The app puts the most vulnerable on top
}
// Open centers with their free spaces, full ones last [CENTER-FULL]. The phones and the map get only those with a pin.
const openCenters = (centers = centersNow()) => centers.filter((c) => !c.closed)
  .map(({ center_id, name, type, lat, lng, capacity, status, occupied, free, full, room }) => ({ center_id, name, type, lat, lng, capacity, status, occupied, free, full, room }))
  .sort((a, b) => a.full - b.full); // the list is already in name order
const rescuerCenters = (centers) => openCenters(centers).filter((c) => c.lat != null && c.lng != null);
const devicesWaiting = () => db.prepare("SELECT COUNT(*) AS n FROM rescuer_devices WHERE status = 'pending'").get().n;

// ---------- Hall staff answers and check-ins (step 5) ----------
const HALL_STATUS = { on_the_way: '🚑 Help is on the way', rescued: '✅ Rescued' };
function residentFor(reportId, uid) {
  const rep = reportId ? reports.find((r) => r.id === reportId && r.kind !== 'cancel') : null;
  const res = db.prepare('SELECT * FROM residents WHERE uid = ?').get(uid || rep?.uid || '')
    || (rep && contactKey(rep.contact) && db.prepare('SELECT * FROM residents WHERE contact_key = ?').get(contactKey(rep.contact)));
  return { rep, res };
}
function addHallAction(a) {
  const row = { id: crypto.randomUUID(), created_ms: Date.now(), ...a };
  db.prepare(`INSERT INTO hall_actions (id, kind, report_id, resident_uid, resident_name, household_id, status, center_id, center_name, headcount, note, created_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(row.id, row.kind, row.report_id || null, row.resident_uid || null, row.resident_name || null,
    row.household_id || null, row.status || null, row.center_id ?? null, row.center_name || null, row.headcount ?? null, row.note || null, row.created_ms);
  return row;
}
function setHallStatus({ report_id, status }, { fromTeam = false, at_ms } = {}) {
  if (!HALL_STATUS[status]) throw Object.assign(new Error('Unknown status.'), { status: 400 });
  const { rep, res } = residentFor(report_id);
  if (!rep) throw Object.assign(new Error('That SOS is not on this laptop.'), { status: 404 });
  const row = addHallAction({ kind: 'status', report_id, status, resident_uid: res?.uid || rep.uid,
    resident_name: res?.name || rep.name || rep.contact, household_id: res?.household_id || null,
    ...(at_ms ? { created_ms: at_ms } : {}) });
  // The hall pressed Rescued on an SOS a team has: that team's job is done too (closes its ticket).
  const team = teamState(report_id);
  if (!fromTeam && status === 'rescued' && team?.unit_id != null && ['on_the_way', 'on_scene'].includes(team.status)) {
    addTeamAction({ report_id, kind: 'rescued', unit_id: team.unit_id, team_name: team.team, by_hall: 1 });
  }
  return row;
}
function checkIn({ report_id, resident_uid, center_id, headcount, note }) {
  const c = db.prepare('SELECT * FROM evacuation_centers WHERE center_id = ?').get(Number(center_id));
  if (!c) throw Object.assign(new Error('Pick an evacuation center.'), { status: 400 });
  const { rep, res } = residentFor(report_id, resident_uid);
  if (!rep && !res) throw Object.assign(new Error('Resident not found in the offline copy.'), { status: 404 });
  const n = Math.round(Number(headcount));
  if (!(n >= 1 && n <= 50)) throw Object.assign(new Error('Headcount must be 1 to 50.'), { status: 400 });
  return addHallAction({ kind: 'checkin', report_id: rep?.id || null, resident_uid: res?.uid || rep?.uid,
    resident_name: res?.name || rep?.name || rep?.contact, household_id: res?.household_id || null,
    center_id: c.center_id, center_name: c.name, headcount: n, note: String(note || '').slice(0, 300) });
}
const hallFor = (reportId) => db.prepare('SELECT * FROM hall_actions WHERE report_id = ? ORDER BY created_ms').all(reportId);
function latestStatus(reportId) {
  const row = db.prepare("SELECT status, created_ms FROM hall_actions WHERE report_id = ? AND kind = 'status' ORDER BY created_ms DESC LIMIT 1").get(reportId);
  return row ? { status: row.status, text: HALL_STATUS[row.status], at_ms: row.created_ms } : null;
}
// ---------- Rescue teams on an SOS (rescuers offline, steps 4 to 6) ----------
const TEAM_TEXT = {
  claim: 'took this SOS', assign: 'sent by the hall', giveback: 'gave it back',
  on_scene: 'is with the resident', rescued: 'rescued them', brought: 'brought them to',
};
// In the order the hall learned of them: a phone's clock can be wrong, so its time is only shown and uploaded.
const teamActionsFor = (reportId) => db.prepare('SELECT * FROM team_actions WHERE report_id = ? ORDER BY received_ms, rowid').all(reportId);
// Which team has this SOS now, and how far they are: waiting, on_the_way, on_scene, rescued, brought.
function teamState(reportId) {
  const rows = teamActionsFor(reportId);
  if (!rows.length) return null;
  let st = { unit_id: null, team: null, status: 'waiting', since_ms: null, by_hall: false, rescuer: null, center: null, gave_back: null };
  for (const a of rows) {
    if (a.kind === 'claim' || a.kind === 'assign') {
      st = { unit_id: a.unit_id, team: a.team_name, status: 'on_the_way', since_ms: a.created_ms, by_hall: a.kind === 'assign',
        rescuer: a.rescuer_name, center: null, gave_back: null };
    } else if (a.kind === 'giveback') {
      if (a.unit_id === st.unit_id) {
        st = { unit_id: null, team: null, status: 'waiting', since_ms: a.created_ms, by_hall: false, rescuer: null, center: null,
          gave_back: { team: a.team_name, reason: a.reason, at_ms: a.created_ms, by: a.rescuer_name } };
      }
    } else if (a.unit_id === st.unit_id) {
      st = { ...st, status: a.kind === 'on_scene' ? 'on_scene' : a.kind, since_ms: a.created_ms,
        center: a.kind === 'brought' ? a.center_name : st.center, rescuer: a.rescuer_name || st.rescuer };
    }
  }
  const pos = st.unit_id != null
    ? db.prepare('SELECT name, lat, lng, accuracy, at_ms FROM team_positions WHERE unit_id = ? ORDER BY at_ms DESC LIMIT 1').get(st.unit_id)
    : null;
  return { ...st, position: pos || null };
}
// This SOS is finished: the hall or a team marked them rescued (or brought them to a center).
const rescueDone = (reportId) => latestStatus(reportId)?.status === 'rescued' || ['rescued', 'brought'].includes(teamState(reportId)?.status);
// The resident canceled this SOS. Still only on this laptop: it is never uploaded. Already on the website: it
// closes here at once, and the cancel itself is uploaded to close it there too.
function cancelHere(rep, reason) {
  if (rep.status === 'queued') Object.assign(rep, { status: 'canceled', result: 'canceled_here', reason: CANCEL_REASONS[reason], synced_ms: Date.now() });
  else rep.web = { ...rep.web, status: 'cancelled', by_resident: CANCEL_REASONS[reason] };
}
function addTeamAction(a) {
  const now = Date.now();
  const row = { ...a, id: a.id || crypto.randomUUID(), received_ms: now, created_ms: Math.min(Number(a.created_ms) || now, now) };
  db.prepare(`INSERT INTO team_actions (id, report_id, kind, unit_id, team_name, rescuer_uid, rescuer_name, by_hall, center_id, center_name,
      headcount, reason, created_ms, received_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(row.id, row.report_id, row.kind, row.unit_id ?? null, row.team_name || null, row.rescuer_uid || null, row.rescuer_name || null,
      row.by_hall ? 1 : 0, row.center_id ?? null, row.center_name || null, row.headcount ?? null, row.reason || null, row.created_ms, row.received_ms);
  const who = `${row.team_name || 'A team'}${row.rescuer_name ? ' (' + row.rescuer_name + ')' : ''}`;
  console.log(`[TEAM] ${who} ${TEAM_TEXT[row.kind] || row.kind}${row.center_name ? ' ' + row.center_name : ''}${row.reason ? ': ' + row.reason : ''}`);
  return row;
}
const bad = (status, message) => Object.assign(new Error(message), { status });
// The SOS a team can still work on: on this laptop, not canceled or rejected, not closed anywhere.
function openSos(reportId) {
  const rep = reports.find((r) => r.id === String(reportId || '') && r.kind !== 'cancel');
  if (!rep) throw bad(404, 'That SOS is not at the hall any more.');
  if (!['queued', 'synced'].includes(rep.status)) throw bad(409, 'That SOS was canceled or not accepted.');
  if (webClosed(rep)) throw bad(409, 'That SOS was already closed on the website.');
  if (latestStatus(rep.id)?.status === 'rescued') throw bad(409, 'The hall already marked this SOS Rescued.');
  return rep;
}
const teamRow = (unitId) => db.prepare('SELECT unit_id, name FROM rescue_teams WHERE unit_id = ?').get(unitId);
// A rescuer takes an SOS for their team. The first claim wins.
// [HOW] Two teams take the same SOS (race condition): the laptop gives it to the first one, the second gets "already took this SOS".
function claimSos(d, { report_id, id }) {
  if (id && db.prepare('SELECT 1 FROM team_actions WHERE id = ?').get(String(id))) return teamState(report_id); // resent
  if (d.unit_id == null) throw bad(400, 'You are not in a rescue team, so you cannot claim. Ask the MDRRMO to add you to a team.');
  const rep = openSos(report_id);
  const st = teamState(rep.id);
  if (st?.unit_id === d.unit_id) return st; // our team already has it
  if (st?.unit_id != null) throw bad(409, `${st.team || 'Another team'} already took this SOS.`);
  addTeamAction({ id: id ? String(id) : undefined, report_id: rep.id, kind: 'claim', unit_id: d.unit_id, team_name: d.team_name,
    rescuer_uid: d.uid, rescuer_name: d.name });
  if (latestStatus(rep.id)?.status !== 'on_the_way') setHallStatus({ report_id: rep.id, status: 'on_the_way' }, { fromTeam: true });
  return teamState(rep.id);
}
// The hall sends (or swaps) a team. Staff only.
function assignTeam({ report_id, unit_id }) {
  const rep = openSos(report_id);
  const t = teamRow(Number(unit_id));
  if (!t) throw bad(400, 'Pick a rescue team.');
  const st = teamState(rep.id);
  if (st?.unit_id === t.unit_id) return st;
  addTeamAction({ report_id: rep.id, kind: 'assign', unit_id: t.unit_id, team_name: t.name, by_hall: 1 });
  if (latestStatus(rep.id)?.status !== 'on_the_way') setHallStatus({ report_id: rep.id, status: 'on_the_way' }, { fromTeam: true });
  return teamState(rep.id);
}
function giveBack(d, { report_id, reason, id }) {
  if (id && db.prepare('SELECT 1 FROM team_actions WHERE id = ?').get(String(id))) return teamState(report_id);
  const rep = openSos(report_id);
  const st = teamState(rep.id);
  if (st?.unit_id == null || st.unit_id !== d.unit_id) throw bad(409, 'Your team does not have this SOS.');
  const why = String(reason || '').trim().slice(0, 200);
  if (!why) throw bad(400, 'Say why you are giving it back.');
  addTeamAction({ id: id ? String(id) : undefined, report_id: rep.id, kind: 'giveback', unit_id: d.unit_id, team_name: d.team_name,
    rescuer_uid: d.uid, rescuer_name: d.name, reason: why });
  return teamState(rep.id);
}
// On scene / Rescued / Brought to center, from a rescuer phone (maybe saved offline first).
function fieldUpdate(d, { id, report_id, kind, center_id, headcount, created_ms }) {
  if (!['on_scene', 'rescued', 'brought'].includes(kind)) throw bad(400, 'Unknown update.');
  if (id && db.prepare('SELECT 1 FROM team_actions WHERE id = ?').get(String(id))) return teamState(report_id); // resent
  const rep = reports.find((r) => r.id === String(report_id || '') && r.kind !== 'cancel');
  if (!rep) throw bad(404, 'That SOS is not at the hall any more.');
  const st = teamState(rep.id);
  if (st?.unit_id == null || st.unit_id !== d.unit_id) {
    throw bad(409, st?.team ? `The hall gave this SOS to ${st.team}, so your update was not used.` : 'Your team does not have this SOS any more.');
  }
  if (['rescued', 'brought'].includes(st.status)) return st; // already done
  // The phone's time (it may have been saved offline), but never before what already happened on this
  // SOS: a phone clock that is behind must not put Rescued before the team was even sent.
  const last = Math.max(...teamActionsFor(rep.id).map((x) => x.created_ms), ...hallFor(rep.id).map((x) => x.created_ms), 0);
  const at = Math.max(Math.min(Number(created_ms) || Date.now(), Date.now()), last + 1);
  let center = null; let n = null;
  if (kind === 'brought') {
    center = db.prepare('SELECT * FROM evacuation_centers WHERE center_id = ?').get(Number(center_id));
    if (!center) throw bad(400, 'Pick the evacuation center.');
    n = Math.round(Number(headcount)) || rep.headcount || 1;
    if (!(n >= 1 && n <= 50)) throw bad(400, 'How many people: 1 to 50.');
  }
  addTeamAction({ id: id ? String(id) : undefined, report_id: rep.id, kind, unit_id: d.unit_id, team_name: d.team_name,
    rescuer_uid: d.uid, rescuer_name: d.name, center_id: center?.center_id, center_name: center?.name, headcount: n, created_ms: at });
  if (kind === 'brought') checkIn({ report_id: rep.id, center_id: center.center_id, headcount: n, note: `Brought by ${d.team_name || 'the rescue team'}` });
  if ((kind === 'rescued' || kind === 'brought') && latestStatus(rep.id)?.status !== 'rescued') {
    setHallStatus({ report_id: rep.id, status: 'rescued' }, { fromTeam: true, at_ms: at });
  }
  return teamState(rep.id);
}
function savePosition(d, { lat, lng, accuracy }) {
  const la = Number(lat); const ln = Number(lng);
  if (!Number.isFinite(la) || !Number.isFinite(ln) || Math.abs(la) > 90 || Math.abs(ln) > 180) throw bad(400, 'No GPS position.');
  db.prepare(`INSERT INTO team_positions (rescuer_uid, name, unit_id, team_name, lat, lng, accuracy, at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(rescuer_uid) DO UPDATE SET name = excluded.name, unit_id = excluded.unit_id, team_name = excluded.team_name,
    lat = excluded.lat, lng = excluded.lng, accuracy = excluded.accuracy, at_ms = excluded.at_ms`)
    .run(d.uid, d.name, d.unit_id ?? null, d.team_name || null, la, ln, Number.isFinite(Number(accuracy)) ? Number(accuracy) : null, Date.now());
  return { ok: true };
}
// For the hall map: each team's newest position from the last 2 hours.
const teamPositions = () => db.prepare('SELECT * FROM team_positions WHERE at_ms > ? ORDER BY at_ms DESC').all(Date.now() - 2 * 3600_000);
// Teams the hall can send: its own, plus another barangay's team while one of its phones is allowed here. [HUB-VISITORS]
const teamsList = () => db.prepare(`SELECT unit_id, name, active FROM rescue_teams WHERE ${OWN}
    OR unit_id IN (SELECT unit_id FROM rescuer_devices WHERE status = 'allowed' AND expires_ms > ?) ORDER BY ${OWN} DESC, name`)
  .all(ownId(), Date.now(), ownId()).filter((t) => t.active !== 0);
const myClaims = (unitId) => (unitId == null ? 0 : rescuerSosList(unitId).filter((s) => s.mine).length);

// ---------- The barangay's street map for offline use (step 8) ----------
// Saved once while online: the area around this barangay's residents, centers and SOS, at street
// zooms. The hall map then works with no internet. If it is not saved, the map shows dots only.
const lon2tile = (lon, z) => Math.floor(((lon + 180) / 360) * 2 ** z);
const lat2tile = (lat, z) => Math.floor(((1 - Math.log(Math.tan((lat * Math.PI) / 180) + 1 / Math.cos((lat * Math.PI) / 180)) / Math.PI) / 2) * 2 ** z);
function mapArea() {
  const pts = [
    ...db.prepare(`SELECT lat, lng FROM residents WHERE lat IS NOT NULL AND lng IS NOT NULL AND ${OWN}`).all(ownId()),
    ...db.prepare('SELECT lat, lng FROM evacuation_centers WHERE lat IS NOT NULL AND lng IS NOT NULL AND barangay_id = ?').all(hub?.barangay_id ?? -1),
    ...reports.filter((r) => r.lat != null && r.kind !== 'cancel').map((r) => ({ lat: r.lat, lng: r.lng })),
  ].filter((p) => Math.abs(p.lat) > 0.01 && Math.abs(p.lng) > 0.01);
  if (!pts.length) return null;
  const sorted = (k) => pts.map((p) => p[k]).sort((a, b) => a - b);
  const lats = sorted('lat'); const lngs = sorted('lng');
  const mid = (a) => a[Math.floor(a.length / 2)];
  // Keep it to the barangay: points far from the middle (a resident's typo) are left out.
  const near = pts.filter((p) => Math.abs(p.lat - mid(lats)) < 0.03 && Math.abs(p.lng - mid(lngs)) < 0.03);
  const M = 0.004; // about 400 m around
  return {
    south: Math.min(...near.map((p) => p.lat)) - M, north: Math.max(...near.map((p) => p.lat)) + M,
    west: Math.min(...near.map((p) => p.lng)) - M, east: Math.max(...near.map((p) => p.lng)) + M,
  };
}
async function saveMapTiles() {
  if (state.savingMap) return;
  const area = mapArea();
  if (!area) throw bad(400, 'No locations to map yet. Press Download now first.');
  if (!(await checkOnline())) throw bad(503, 'The laptop needs internet to save the map.');
  state.savingMap = true; state.mapError = null;
  let saved = 0; let failed = 0;
  try {
    const list = [];
    for (const z of TILE_ZOOMS) {
      for (let x = lon2tile(area.west, z); x <= lon2tile(area.east, z); x++) {
        for (let y = lat2tile(area.north, z); y <= lat2tile(area.south, z); y++) list.push([z, x, y]);
      }
    }
    for (const [z, x, y] of list.slice(0, MAX_TILES)) {
      const file = path.join(TILES_DIR, String(z), String(x), `${y}.png`);
      if (fs.existsSync(file)) { saved++; continue; }
      try {
        const res = await fetch(`${TILE_SERVER}/${z}/${x}/${y}.png`, {
          headers: { 'User-Agent': 'PriorityCare-WiFi-hub/1.0 (barangay disaster response prototype)' },
          signal: AbortSignal.timeout(10000),
        });
        if (!res.ok) { failed++; continue; }
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
        saved++;
        await new Promise((r) => setTimeout(r, 150)); // be gentle with the free map server
      } catch { failed++; }
    }
    setMeta('tiles_count', saved); setMeta('tiles_ms', Date.now()); setMeta('tiles_area', JSON.stringify(area));
    if (failed) state.mapError = `${failed} map pieces could not be saved. Press Save map again while online.`;
    console.log(`[MAP] Saved ${saved} street map pieces for offline use${failed ? ` (${failed} failed)` : ''}.`);
  } finally {
    state.savingMap = false;
  }
}

// Check-ins of people who are not in the hall's copy at all (someone who registered after the last copy
// and sent an SOS here), newest check-in per person, so Who has evacuated can still list them.
function othersCheckedIn() {
  const rows = db.prepare(`SELECT report_id, resident_uid, resident_name, center_name, headcount, created_ms, upload_status, upload_result
    FROM hall_actions WHERE kind = 'checkin' AND ended_ms IS NULL AND (resident_uid IS NULL OR resident_uid NOT IN (SELECT uid FROM residents))
    ORDER BY created_ms DESC`).all();
  const people = new Map();
  for (const r of rows) {
    const key = r.resident_uid || r.report_id || r.resident_name || '';
    if (!people.has(key)) {
      const rep = r.report_id ? reports.find((x) => x.id === r.report_id && x.kind !== 'cancel') : null;
      people.set(key, { key, report_id: r.report_id, resident_uid: r.resident_uid, name: r.resident_name || rep?.name || 'Resident',
        contact: rep?.contact || null, checkins: [] });
    }
    const { report_id, resident_uid, resident_name, ...c } = r;
    people.get(key).checkins.push(c);
  }
  return [...people.values()];
}
const checkinsForResident = (uid) => db.prepare("SELECT center_name, headcount, created_ms, upload_status, upload_result FROM hall_actions WHERE kind = 'checkin' AND ended_ms IS NULL AND resident_uid = ? ORDER BY created_ms DESC").all(uid || '');

// ---------- HTTP helpers ----------
function send(res, status, body, type = 'application/json') {
  const data = type === 'application/json' ? JSON.stringify(body) : body;
  res.writeHead(status, {
    'Content-Type': `${type}; charset=utf-8`,
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type, X-Hub-Token, X-Rescuer-Token',
    'Cache-Control': 'no-store',
  });
  res.end(data);
}
function readBody(req, limit = 32 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('Request too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch { reject(new Error('Body must be JSON')); }
    });
    req.on('error', reject);
  });
}
// [HOW] Who can use the hall screen? Only the laptop itself (localhost). Phones on the WiFi can only send an SOS or work as an allowed rescuer.
const isLocal = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat()
    .filter((a) => a && a.family === 'IPv4' && !a.internal).map((a) => a.address);
}

// ---------- SOS from a phone ----------
// [HOW] Input checking: every SOS is checked and cut to size before saving. SQL uses "?" placeholders, so typed text cannot run as SQL (SQL injection).
function cleanReport(b) {
  const errors = [];
  const id = String(b.id || '');
  if (!/^[A-Za-z0-9_-]{3,64}$/.test(id)) errors.push('id');
  const uid = String(b.uid || '');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(uid)) errors.push('uid');
  const contact = String(b.contact || '').replace(/\D/g, '');
  if (!/^(09\d{9}|639\d{9}|9\d{9})$/.test(contact)) errors.push('contact');
  const type = TYPES.includes(String(b.type || '').toUpperCase()) ? String(b.type).toUpperCase() : 'OTHER';
  const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  let lat = num(b.lat); let lng = num(b.lng);
  if (lat === null || lng === null || Math.abs(lat) > 90 || Math.abs(lng) > 180) { lat = null; lng = null; }
  const headcount = num(b.headcount);
  return {
    errors,
    report: {
      id, uid, contact, type,
      name: String(b.name || '').slice(0, 80),
      barangay: String(b.barangay || '').slice(0, 80),
      note: String(b.note || '').slice(0, 300),
      lat, lng,
      headcount: headcount && headcount >= 1 && headcount <= 50 ? Math.round(headcount) : null,
      with_members: Array.isArray(b.with_members) ? b.with_members.map(String).slice(0, 50) : null,
      phone_ms: num(b.phone_ms),
    },
  };
}

// ---------- SOS over Bluetooth ----------
// Keep in step with the app (src/lib/bleRelay.js) and the database (relay_ble_sos).
// The key is in every copy of the app: it keeps Bluetooth scanner apps from reading the SOS,
// it is not strong security.
const BLE_KEY = Buffer.from('dcc98399d09ae1ce0280b2f4d9018bdb', 'hex');
const BLE_TYPES = ['FLOOD', 'FIRE', 'MEDICAL', 'TRAPPED', 'OTHER'];
function bleUnscramble(id, part, buf) {
  const iv = Buffer.concat([Buffer.from('5043', 'hex'), id, Buffer.from([part]), Buffer.alloc(7)]);
  const d = crypto.createDecipheriv('aes-128-ctr', BLE_KEY, iv);
  return Buffer.concat([d.update(buf), d.final()]);
}
function readBleSos(aHex, bHex) {
  const a = /^[0-9a-f]{46}$/i.test(String(aHex || '')) ? Buffer.from(aHex, 'hex') : null;
  const b = /^[0-9a-f]{38}$/i.test(String(bHex || '')) ? Buffer.from(bHex, 'hex') : null;
  if (!a || !b) throw new Error('Not a Bluetooth SOS.');
  if (a[0] >> 4 !== 1) throw new Error('Not a Bluetooth SOS.');
  const id = a.subarray(1, 7);
  if (!id.equals(b.subarray(0, 6))) throw new Error('The two halves of this Bluetooth SOS do not match.');
  const u = bleUnscramble(id, 1, a.subarray(7)).toString('hex');
  const p = bleUnscramble(id, 2, b.subarray(6));
  if (p[0] !== 0x50 || p[1] !== 0x43) throw new Error('This Bluetooth SOS could not be unscrambled.');
  const lat = p.readInt32BE(2) / 1e6; const lng = p.readInt32BE(6) / 1e6;
  const none = lat === 0 && lng === 0;
  return {
    id: id.toString('hex'), hops: a[0] & 15,
    uid: `${u.slice(0, 8)}-${u.slice(8, 12)}-${u.slice(12, 16)}-${u.slice(16, 20)}-${u.slice(20)}`,
    lat: none ? null : lat, lng: none ? null : lng,
    type: BLE_TYPES[p[10]] || 'OTHER', headcount: p[11] || 1, age_min: p[12],
  };
}

// [BLE-CANCEL] A resident's cancel that hopped over Bluetooth (app src/lib/bleRelay.js).
// Bytes: kind 6 * 16 + hops (1), id (6), scrambled part 6 (7): "PC", reason 1-3, time in seconds (4).
const BLE_CANCEL_REASONS = ['self_evacuated', 'threat_receded', 'accidental'];
function readBleCancel(aHex) {
  const a = /^[0-9a-f]{28}$/i.test(String(aHex || '')) ? Buffer.from(aHex, 'hex') : null;
  if (!a || a[0] >> 4 !== 6) throw new Error('Not a Bluetooth cancel.');
  const id = a.subarray(1, 7);
  const p = bleUnscramble(id, 6, a.subarray(7));
  if (p[0] !== 0x50 || p[1] !== 0x43) throw new Error('This Bluetooth cancel could not be unscrambled.');
  const reason = BLE_CANCEL_REASONS[p[2] - 1];
  if (!reason) throw new Error('Unknown cancel reason.');
  return { id: id.toString('hex'), reason, at_ms: p.readUInt32BE(3) * 1000 };
}

// ---------- Pairing (staff sign in once while online) ----------
async function pairHub({ email, password, barangay_id, name }) {
  if (!(await checkOnline())) throw new Error('The laptop needs internet to pair the hub.');
  const session = await sb('/auth/v1/token?grant_type=password', { body: { email, password } });
  const token = session.access_token;
  const paired = await sb('/rest/v1/rpc/pair_hub', {
    token, body: { p_name: name || 'Barangay hall WiFi hub', p_barangay_id: Number(barangay_id) },
  });
  let barangayName = null;
  try {
    const rows = await sb(`/rest/v1/barangays?select=barangay_name&barangay_id=eq.${Number(barangay_id)}`, { method: 'GET', token });
    barangayName = rows?.[0]?.barangay_name || null;
  } catch { /* name is only for display */ }
  hub = { hub_id: paired.hub_id, secret: paired.secret, name: name || 'Barangay hall WiFi hub',
          barangay_id: Number(barangay_id), barangay_name: barangayName, paired_at: Date.now(),
          pin_hash: hub?.pin_hash, pin_salt: hub?.pin_salt }; // keep the staff PIN across a re-pair
  writeJson(HUB_FILE, hub);
  return hub;
}
async function listBarangays({ email, password }) {
  const session = await sb('/auth/v1/token?grant_type=password', { body: { email, password } });
  return sb('/rest/v1/barangays?select=barangay_id,barangay_name&order=barangay_id', { method: 'GET', token: session.access_token });
}

// ---------- Routes ----------
// [HOW] The hall laptop's own small web server (plain Node.js, no packages). Phones and the hall screen use the /api/... addresses below.
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://hub');
  try {
    if (req.method === 'OPTIONS') return send(res, 204, '');

    // Phones check this before sending, to know the hub is reachable on the WiFi.
    if (req.method === 'GET' && url.pathname === '/api/ping') {
      return send(res, 200, { hub: 'prioritycare', name: hub?.name || 'Barangay WiFi hub', paired: !!hub, online: state.online });
    }

    if (req.method === 'POST' && url.pathname === '/api/sos') {
      const { errors, report } = cleanReport(await readBody(req));
      if (errors.length) return send(res, 400, { ok: false, error: `Missing or invalid: ${errors.join(', ')}` });
      const existing = reports.find((r) => r.id === report.id);
      if (existing) return send(res, 200, { ok: true, id: existing.id, status: existing.status, duplicate: true });
      const rep = { ...report, received_ms: Date.now(), status: 'queued', from_ip: req.socket.remoteAddress };
      reports.unshift(rep);
      saveReports();
      console.log(`[SOS] ${rep.type} from ${rep.name || rep.contact} (${rep.headcount || '?'} people)`);
      setTimeout(syncNow, 100);
      return send(res, 200, { ok: true, id: rep.id, status: rep.status });
    }

    // An SOS that hopped phone to phone over Bluetooth (app src/lib/bleRelay.js), brought here by
    // whichever phone reached the hall WiFi first. Same SOS from several phones counts once.
    if (req.method === 'POST' && url.pathname === '/api/ble-sos') {
      const b = await readBody(req);
      let sos;
      try { sos = readBleSos(b.a, b.b); } catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      const id = `ble-${sos.id}`;
      const existing = reports.find((r) => r.id === id);
      if (existing) return send(res, 200, { ok: true, id, status: existing.status, duplicate: true });
      // [BLE-CANCEL] The resident already cancelled it over Bluetooth: never show or upload it.
      if (reports.some((r) => r.kind === 'cancel' && r.sos_id === id)) return send(res, 200, { ok: true, id, status: 'canceled' });
      const person = db.prepare('SELECT * FROM residents WHERE lower(uid) = lower(?)').get(sos.uid);
      if (!person) return send(res, 404, { ok: false, error: 'This SOS is from someone who is not in the hall\'s copy of residents.' });
      const relayer = /^[0-9a-f-]{36}$/i.test(String(b.relay_uid || '')) ? String(b.relay_uid) : null;
      const { errors, report } = cleanReport({
        id, uid: person.uid, contact: person.contact, name: person.name, barangay: person.barangay_name || hub?.barangay_name || '', // may be a visitor [HUB-VISITORS]
        type: sos.type, lat: sos.lat, lng: sos.lng, headcount: sos.headcount,
        note: sos.hops ? `Via Bluetooth relay (${sos.hops} phone${sos.hops === 1 ? '' : 's'})` : 'Via Bluetooth (the resident\'s own phone reached the hall later)',
        phone_ms: Date.now() - sos.age_min * 60000,
      });
      if (errors.length) return send(res, 400, { ok: false, error: `Missing or invalid: ${errors.join(', ')}` });
      const rep = { ...report, received_ms: Date.now(), status: 'queued', from_ip: req.socket.remoteAddress, via: 'bluetooth', relay_uid: relayer };
      reports.unshift(rep);
      saveReports();
      console.log(`[SOS] ${rep.type} from ${rep.name || rep.contact} over Bluetooth (${sos.hops} phone${sos.hops === 1 ? '' : 's'})`);
      setTimeout(syncNow, 100);
      return send(res, 200, { ok: true, id: rep.id, status: rep.status });
    }

    // [BLE-CANCEL] A Bluetooth cancel brought to the hall by any phone. If the SOS is still waiting
    // here, it is never uploaded; if it was uploaded, the cancel is uploaded too; if it has not
    // arrived yet, the record above blocks it when it does.
    if (req.method === 'POST' && url.pathname === '/api/ble-cancel') {
      const b = await readBody(req);
      let c;
      try { c = readBleCancel(b.a); } catch (e) { return send(res, 400, { ok: false, error: e.message }); }
      const sosId = `ble-${c.id}`;
      const cid = `blecancel-${c.id}`;
      const existing = reports.find((r) => r.id === cid);
      if (existing) return send(res, 200, { ok: true, id: cid, status: existing.status, duplicate: true });
      const sos = reports.find((r) => r.id === sosId && r.kind !== 'cancel');
      const rep = { kind: 'cancel', id: cid, uid: sos?.uid || null, contact: sos?.contact || null, name: sos?.name || null,
        barangay: sos?.barangay || hub?.barangay_name || '', reason_code: c.reason, sos_id: sosId, phone_ms: c.at_ms,
        received_ms: Date.now(), status: 'queued', from_ip: req.socket.remoteAddress, via: 'bluetooth' };
      const over = sos && rescueDone(sos.id); // a finished rescue is never erased
      // Only an SOS already on the website needs the cancel uploaded.
      if (over) Object.assign(rep, { status: 'synced', result: 'after_rescue', synced_ms: Date.now() });
      else if (!sos || sos.status !== 'synced') Object.assign(rep, { status: 'synced', result: 'canceled_here', synced_ms: Date.now() });
      if (sos && !over && ['queued', 'synced'].includes(sos.status)) cancelHere(sos, c.reason);
      reports.unshift(rep);
      saveReports();
      console.log(`[CANCEL] ${rep.name || 'Bluetooth SOS'} ${sosId} over Bluetooth: ${CANCEL_REASONS[c.reason]}`);
      if (rep.status === 'queued') setTimeout(syncNow, 100);
      return send(res, 200, { ok: true, id: cid, status: rep.status });
    }

    // A phone with no internet cancels its SOS through the hall WiFi.
    if (req.method === 'POST' && url.pathname === '/api/cancel') {
      const b = await readBody(req);
      const { errors, report } = cleanReport({ ...b, type: 'OTHER' });
      const reasonCode = String(b.reason || '');
      if (!CANCEL_REASONS[reasonCode]) errors.push('reason');
      if (errors.length) return send(res, 400, { ok: false, error: `Missing or invalid: ${errors.join(', ')}` });
      const existing = reports.find((r) => r.id === report.id);
      if (existing) return send(res, 200, { ok: true, id: existing.id, status: existing.status, duplicate: true });
      const sosId = /^[A-Za-z0-9_-]{3,64}$/.test(String(b.sos_id || '')) ? String(b.sos_id) : null;
      const alertId = /^[0-9a-f-]{36}$/i.test(String(b.alert_id || '')) ? String(b.alert_id) : null;
      const rep = { kind: 'cancel', id: report.id, uid: report.uid, contact: report.contact, name: report.name,
        barangay: report.barangay, reason_code: reasonCode, sos_id: sosId, alert_id_known: alertId,
        phone_ms: report.phone_ms, received_ms: Date.now(), status: 'queued', from_ip: req.socket.remoteAddress };
      // [HOW] Cancel SOS over the hall WiFi: it cancels every SOS of that resident that is still open here. A finished rescue is never erased.
      const mine = reports.filter((r) => r.kind !== 'cancel' && r.uid === rep.uid && ['queued', 'synced'].includes(r.status)); // newest first
      const open = mine.filter((r) => !rescueDone(r.id) && !webClosed(r));
      const uploaded = open.find((r) => r.status === 'synced');
      const over = !open.length && mine.some((r) => rescueDone(r.id) && (r.id === sosId || (alertId && r.alert_id === alertId)));
      if (over) Object.assign(rep, { status: 'synced', result: 'after_rescue', synced_ms: Date.now() });
      else if (open.length && !uploaded && !alertId) Object.assign(rep, { status: 'synced', result: 'canceled_here', synced_ms: Date.now() });
      if (open.length) rep.sos_id = (uploaded || open[0]).id; // the one the website must close, whatever the phone named
      for (const r of open) cancelHere(r, reasonCode);
      reports.unshift(rep);
      saveReports();
      console.log(`[CANCEL] ${rep.name || rep.contact}: ${over ? RESULT_TEXT.after_rescue : CANCEL_REASONS[reasonCode]}`);
      if (rep.status === 'queued') setTimeout(syncNow, 100);
      return send(res, 200, { ok: true, id: rep.id, status: rep.status, already_rescued: over });
    }

    // A phone asks whether its SOS has reached Supabase yet.
    if (req.method === 'GET' && url.pathname.startsWith('/api/sos/')) {
      const rep = reports.find((r) => r.id === decodeURIComponent(url.pathname.slice('/api/sos/'.length)));
      if (!rep) return send(res, 404, { ok: false });
      const team = teamState(rep.id);
      return send(res, 200, { ok: true, id: rep.id, status: rep.status, result: rep.result || null, hall: latestStatus(rep.id),
        team: team ? { status: team.status, team: team.team, since_ms: team.since_ms, center: team.center,
          gave_back: team.gave_back ? { at_ms: team.gave_back.at_ms } : null } : null });
    }

    // A rescuer's app connects to the hall: it gets a random question, answers it with its secret code
    // [HALL-CODE], then checks its own status here.
    if (req.method === 'GET' && url.pathname === '/api/rescuer/question') return send(res, 200, { ok: true, ...askQuestion() });
    if (req.method === 'POST' && url.pathname === '/api/rescuer/connect') {
      return send(res, 200, { ok: true, ...connectRescuer(await readBody(req), req.socket.remoteAddress) });
    }
    if (req.method === 'GET' && url.pathname === '/api/rescuer/me') {
      const d = deviceFor(req);
      if (!d) return send(res, 404, { ok: false, status: 'unknown', error: 'This phone has not asked to connect yet.' });
      return send(res, 200, { ok: true, ...deviceView(d), hub: hub?.name || 'Barangay WiFi hub', barangay: hub?.barangay_name || null,
        team_info: deviceView(d).status === 'allowed' ? teamOf(d.unit_id) : null });
    }

    if (req.method === 'GET' && url.pathname === '/api/rescuer/sos') {
      const d = allowedRescuer(req);
      const centers = centersNow();
      const sos = rescuerSosList(d.unit_id, centers);
      return send(res, 200, { ok: true, hub: hub?.name || 'Barangay WiFi hub', barangay: hub?.barangay_name || null,
        online: state.online, me: { name: d.name, team: d.team_name, unit_id: d.unit_id, claims: sos.filter((s) => s.mine).length },
        sos, now_ms: Date.now(), centers: rescuerCenters(centers), // now_ms: the phone's own clock may be wrong
        copy_ms: Number(getMeta('snapshot_ms')) || null, copy_stale: dbInfo().snapshot_stale });
    }

    // Rescuer phones: claim, give back, field updates and position (rescuers offline, steps 4 to 6).
    if (req.method === 'POST' && url.pathname === '/api/rescuer/claim') {
      return send(res, 200, { ok: true, team: claimSos(allowedRescuer(req), await readBody(req)) });
    }
    if (req.method === 'POST' && url.pathname === '/api/rescuer/giveback') {
      return send(res, 200, { ok: true, team: giveBack(allowedRescuer(req), await readBody(req)) });
    }
    if (req.method === 'POST' && url.pathname === '/api/rescuer/update') {
      return send(res, 200, { ok: true, team: fieldUpdate(allowedRescuer(req), await readBody(req)) });
    }
    if (req.method === 'POST' && url.pathname === '/api/rescuer/position') {
      const d = allowedRescuer(req);
      if (!myClaims(d.unit_id)) return send(res, 200, { ok: true, saved: false }); // only while the team has an SOS
      return send(res, 200, { ...savePosition(d, await readBody(req)), saved: true });
    }

    // Everything below is for the laptop screen only.
    if (!isLocal(req)) return send(res, 403, { error: 'Open the hub screen on the laptop itself.' });

    if (req.method === 'GET' && url.pathname === '/') {
      return send(res, 200, fs.readFileSync(path.join(HERE, 'dashboard.html'), 'utf8'), 'text/html');
    }
    if (req.method === 'GET' && url.pathname.startsWith('/vendor/leaflet/')) {
      const name = path.basename(url.pathname);
      const sub = url.pathname.includes('/images/') ? 'images' : '';
      const file = path.join(HERE, 'vendor', 'leaflet', sub, name);
      if (!/^[\w.-]+$/.test(name) || !fs.existsSync(file)) return send(res, 404, { error: 'Not found' });
      const type = name.endsWith('.css') ? 'text/css' : name.endsWith('.js') ? 'text/javascript' : 'image/png';
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'max-age=86400' });
      return res.end(fs.readFileSync(file));
    }
    const tile = url.pathname.match(/^\/tiles\/(\d{1,2})\/(\d{1,7})\/(\d{1,7})\.png$/);
    if (req.method === 'GET' && tile) {
      const file = path.join(TILES_DIR, tile[1], tile[2], `${tile[3]}.png`);
      if (!fs.existsSync(file)) { res.writeHead(404); return res.end(); }
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=86400' });
      return res.end(fs.readFileSync(file));
    }
    if (req.method === 'GET' && url.pathname === '/logo.png') {
      res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'max-age=3600' });
      return res.end(fs.readFileSync(path.join(HERE, 'logo.png')));
    }
    if (req.method === 'GET' && url.pathname === '/api/state') {
      const open = unlocked(req);
      const centers = centersNow();
      return send(res, 200, {
        ...state, port: PORT, addresses: lanAddresses(), fixed_ip: FIXED_IP,
        hub: hub ? { hub_id: hub.hub_id, name: hub.name, barangay_id: hub.barangay_id, barangay_name: hub.barangay_name, paired_at: hub.paired_at } : null,
        pin_set: !!hub?.pin_hash, unlocked: open,
        // Resident details (name, address, household) only after the staff PIN.
        reports: reports.map(({ from_ip, ...r }) => {
          if (r.kind === 'cancel') return r;
          const out = { ...r, hall: latestStatus(r.id), team: teamState(r.id) };
          if (open) Object.assign(out, { who: lookupResident(r, centers), hall_log: hallFor(r.id), team_log: teamActionsFor(r.id) });
          return out;
        }),
        centers: open ? openCenters(centers) : [],
        rescuers_waiting: devicesWaiting(),
        teams: teamsList(), positions: teamPositions(), centers_map: rescuerCenters(centers),
        map: { saving: !!state.savingMap, error: state.mapError || null, area: JSON.parse(getMeta('tiles_area') || 'null') || mapArea() },
        rescuer_devices: open ? devicesList() : [],
        resultText: RESULT_TEXT, cancelText: CANCEL_REASONS, hallText: HALL_STATUS, db: dbInfo(),
      });
    }
    if (req.method === 'POST' && url.pathname === '/api/download') {
      await downloadSnapshot();
      if (!state.online) state.snapshotError = 'No internet on this laptop right now, so nothing was copied. The last copy is kept.';
      return send(res, 200, { ok: !state.snapshotError, error: state.snapshotError, db: dbInfo() });
    }
    if (req.method === 'POST' && url.pathname === '/api/pin') {
      if (!hub) return send(res, 400, { ok: false, error: 'Pair the hub first.' });
      const b = await readBody(req);
      const pin = String(b.pin || '');
      if (!/^\d{4,8}$/.test(pin)) return send(res, 400, { ok: false, error: 'The PIN must be 4 to 8 numbers.' });
      if (hub.pin_hash) {
        checkPin(String(b.old_pin || '')); // changing it needs the old PIN
        if (hashPin(pin, hub.pin_salt) === hub.pin_hash) return send(res, 400, { ok: false, error: 'The new PIN is the same as the old one. Pick a different PIN.' });
      }
      const changed = !!hub.pin_hash;
      savePin(pin);
      console.log(changed ? '[PIN] Staff PIN changed. Other browsers must type the new PIN.' : '[PIN] Staff PIN set.');
      return send(res, 200, { ok: true, token: newSession() }); // this browser stays unlocked
    }
    // Forgot PIN: a barangay admin of this hub's barangay (or a super admin) signs in, then sets a new PIN.
    if (req.method === 'POST' && url.pathname === '/api/pin/reset') {
      if (!hub) return send(res, 400, { ok: false, error: 'Pair the hub first.' });
      const b = await readBody(req);
      const pin = String(b.pin || '');
      if (!/^\d{4,8}$/.test(pin)) return send(res, 400, { ok: false, error: 'The PIN must be 4 to 8 numbers.' });
      const who = await adminCheck(String(b.email || ''), String(b.password || ''));
      savePin(pin);
      console.log(`[PIN] Staff PIN reset by ${who}. Other browsers must type the new PIN.`);
      return send(res, 200, { ok: true, admin: who, token: newSession() });
    }
    if (req.method === 'POST' && url.pathname === '/api/unlock') {
      if (!hub?.pin_hash) return send(res, 400, { ok: false, error: 'Set a staff PIN first.' });
      checkPin(String((await readBody(req)).pin || ''));
      return send(res, 200, { ok: true, token: newSession() });
    }
    // Hall mode on the website: an admin who is signed in to the website (while there is internet)
    // gets a staff token ahead of time, so the website keeps working from the hub when the internet
    // drops. Same check as Forgot PIN: an active admin of this hub's barangay (or a super admin).
    if (req.method === 'POST' && url.pathname === '/api/unlock/admin') {
      if (!hub) return send(res, 400, { ok: false, error: 'Pair the hub first.' });
      const accessToken = String((await readBody(req)).access_token || '');
      if (!accessToken) return send(res, 400, { ok: false, error: 'Sign in to the website first.' });
      let out;
      try { out = await sb('/rest/v1/rpc/hub_admin_check', { token: accessToken, body: { p_hub_id: hub.hub_id, p_key: hub.secret } }); }
      catch (e) {
        if (!e.status) throw bad(503, 'No internet on this laptop right now. Use the staff PIN instead.');
        throw bad(403, /administrator/i.test(e.message) ? 'That account is not an admin of this barangay.' : e.message);
      }
      console.log(`[PIN] Website Hall mode unlocked for ${out?.admin || 'a barangay admin'}.`);
      return send(res, 200, { ok: true, admin: out?.admin || 'Barangay admin', token: newSession() });
    }
    if (req.method === 'POST' && url.pathname === '/api/lock') {
      sessions.delete(String(req.headers['x-hub-token'] || ''));
      return send(res, 200, { ok: true });
    }
    if (req.method === 'GET' && url.pathname === '/api/hall/snapshot') {
      if (!unlocked(req)) return send(res, 401, { ok: false, error: 'Enter the staff PIN first.' });
      return send(res, 200, { ok: true, ...hallSnapshot() });
    }
    if (req.method === 'GET' && url.pathname === '/api/residents') {
      if (!unlocked(req)) return send(res, 401, { ok: false, error: 'Enter the staff PIN to see residents.' });
      return send(res, 200, { ok: true, residents: residentsList(url.searchParams.get('q'), url.searchParams.get('all') === '1' ? 20000 : 200, url.searchParams.get('all') === '1').map((r) => ({ ...r, checkins: checkinsForResident(r.uid) })),
        others: othersCheckedIn() });
    }
    if (req.method === 'POST' && (url.pathname === '/api/hall-status' || url.pathname === '/api/checkin')) {
      if (!unlocked(req)) return send(res, 401, { ok: false, error: 'Enter the staff PIN first.' });
      const b = await readBody(req);
      const row = url.pathname === '/api/checkin' ? checkIn(b) : setHallStatus(b);
      console.log(row.kind === 'checkin'
        ? `[CHECK-IN] ${row.resident_name}: ${row.headcount} at ${row.center_name}`
        : `[HALL] ${row.resident_name}: ${HALL_STATUS[row.status]}`);
      return send(res, 200, { ok: true, action: row });
    }
    if (req.method === 'POST' && url.pathname === '/api/team/assign') {
      if (!unlocked(req)) return send(res, 401, { ok: false, error: 'Enter the staff PIN first.' });
      return send(res, 200, { ok: true, team: assignTeam(await readBody(req)) });
    }
    if (req.method === 'POST' && url.pathname === '/api/map/save') {
      saveMapTiles().catch((e) => { state.mapError = e.message; });
      return send(res, 200, { ok: true });
    }
    if (req.method === 'POST' && url.pathname === '/api/rescuer/decide') {
      if (!unlocked(req)) return send(res, 401, { ok: false, error: 'Enter the staff PIN first.' });
      return send(res, 200, { ok: true, device: decideDevice(await readBody(req)) });
    }
    if (req.method === 'POST' && url.pathname === '/api/sync') {
      await syncNow();
      return send(res, 200, { ok: true, online: state.online, error: state.lastError });
    }
    if (req.method === 'POST' && url.pathname === '/api/barangays') {
      return send(res, 200, await listBarangays(await readBody(req)));
    }
    if (req.method === 'POST' && url.pathname === '/api/pair') {
      const paired = await pairHub(await readBody(req));
      setTimeout(syncNow, 100);
      setTimeout(downloadSnapshot, 500);
      return send(res, 200, { ok: true, hub_id: paired.hub_id, barangay_name: paired.barangay_name });
    }
    // [HUB-MOVE] From the "Move this hub" card on the admin website, on this laptop only.
    if (req.method === 'POST' && url.pathname === '/api/move') {
      return send(res, 200, { ok: true, ...(await moveHub(await readBody(req))) });
    }
    if (req.method === 'POST' && url.pathname === '/api/clear-synced') {
      reports = reports.filter((r) => r.status === 'queued');
      saveReports();
      return send(res, 200, { ok: true });
    }
    return send(res, 404, { error: 'Not found' });
  } catch (e) {
    return send(res, e.status && e.status < 500 ? e.status : 500, { ok: false, error: e.message });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('PriorityCare WiFi hub is running.');
  console.log(`  Hall screen (this laptop):  http://localhost:${PORT}`);
  for (const ip of lanAddresses()) console.log(`  Phones on the WiFi use:     http://${ip}:${PORT}`);
  if (!hub) console.log('  Not paired yet: open the hall screen and pair it with a barangay admin account.');
});
checkOnline().then(downloadSnapshot);
setInterval(syncNow, SYNC_EVERY_MS);
setInterval(downloadSnapshot, SNAPSHOT_EVERY_MS);

