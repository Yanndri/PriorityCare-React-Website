/* =============================================================================
 * PriorityCare data layer: local MySQL (XAMPP) API + automatic localStorage fallback
 * =============================================================================
 * Plain script, no build tools, no libraries. Load it with a normal script tag:
 *
 *   <script src="js/api-client.js"></script>
 *   <script>
 *     PCData.init().then(({ mode }) => console.log("Data mode:", mode));
 *   </script>
 *
 * Everything is exposed on the global `PCData` object. Every data function is
 * async and returns plain objects in camelCase (see "Incident shape" below),
 * whichever backend is active.
 *
 * Backends
 *   "server"   the PHP API in api/index.php answers (XAMPP Apache + MySQL running).
 *              Data lives in the MySQL database "prioritycare". Login uses a PHP
 *              session cookie.
 *   "local"    demo only: used when a page is opened straight from disk (file://)
 *              and the API can't be reached, or when forceLocal is on. Data lives
 *              in this browser's localStorage; the demo accounts work the same.
 *   "offline"  the page is served by a web server but the API doesn't answer.
 *              Nothing is saved anywhere; every call rejects with the reason, so
 *              the page can tell the user to start Apache and MySQL.
 *
 * Maps
 *   PCData.listEvacuationCenters()                → [{ id, name, lat, lng, capacity, currentOccupancy, status, ... }]
 *   PCData.getUnitPositions()                     → units with { location: { lat, lng, accuracy, source, updatedAt } | null }
 *   PCData.updateLocation({ lat, lng, accuracy, source })   (responders: shares the unit's GPS position)
 *   PCData.assignEvacCenter(id, centerId | null)  or  assignEvacCenter(id, null, { nearest: true })
 *   PCData.distanceKm(a, b) / nearestCenters(centers, point)   (straight-line helpers)

 *
 * Responders
 *   PCData.listIncoming()        → pending, unassigned incidents (newest first): "Needs help"
 *   PCData.claimIncident(id)     → self-assign the own unit (pending → assigned); fails if taken
 *
 * Residents
 *   PCData.reportEmergency({ lat, lng, type, severity, victimCount, victimCondition, details }) → report
 *   PCData.listMyReports()   → own reports, each with responder: { unit, callsign, location } and evacCenter
 *   PCData.addReportNote(id, text)
 *
 * Auth
 *   PCData.login(username, password) → user    PCData.logout()
 *   PCData.getCurrentUser()           → user | null
 *   user = { id, username, fullName, role: "admin" | "responder", unitName }
 *   When the session expires, subscribers get { source: "auth", eventType: "LOGGED_OUT" }.
 *
 * Optional settings (put this before the script tag above):
 *   <script>
 *     window.PRIORITYCARE_CONFIG = {
 *       apiUrl: "api/index.php",   // where the PHP API lives (relative to the page, or a full URL)
 *       forceLocal: false,         // true = always use localStorage
 *       pollMs: 3000,              // how often to check the server for changes
 *     };
 *   </script>
 *
 * Incident shape
 *   { id, title, location, severity, status, type, victimCount, victimCondition,
 *     coordinates: { lat, lng } | null, reporter, assignedUnit: string | null,
 *     createdAt, updatedAt, latestNote,
 *     notes:    [{ id, incidentId, text, author, createdAt }]                       (oldest first)
 *     timeline: [{ id, incidentId, fromStatus, toStatus, changedBy, reason, timestamp }] (oldest first) }
 * ===========================================================================*/
(function (root, factory) {
  "use strict";
  var api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.PCData = api;
})(typeof window !== "undefined" ? window : globalThis, function (root) {
  "use strict";

  // ---------------------------------------------------------------------------
  // 1. Configuration
  // ---------------------------------------------------------------------------

  /** Used when the page is opened straight from disk (file://) while XAMPP is running. */
  var XAMPP_DEFAULT_API = "http://localhost/VictorRepository/prioritycare-web/api/index.php";

  var DEFAULT_CONFIG = {
    apiUrl: "",             // empty = "api/index.php" next to the page (or XAMPP_DEFAULT_API from file://)
    storageKey: "prioritycare_web_db_v1",
    forceLocal: false,      // true = always use localStorage, even if the server is running
    fallbackToLocal: "auto", // "auto" = only for pages opened from disk; true / false to force
    connectTimeoutMs: 4000,
    requestTimeoutMs: 10000,
    pollMs: 3000,           // live refresh: how often to ask the server whether data changed
  };

  function defaultApiUrl() {
    var loc = root && root.location;
    if (loc && /^https?:$/.test(loc.protocol)) return "api/index.php";
    return XAMPP_DEFAULT_API;
  }

  function readConfig(overrides) {
    var fromWindow = (root && root.PRIORITYCARE_CONFIG) || {};
    var cfg = Object.assign({}, DEFAULT_CONFIG, fromWindow, overrides || {});
    cfg.apiUrl = String(cfg.apiUrl || "").trim() || defaultApiUrl();
    return cfg;
  }

  // ---------------------------------------------------------------------------
  // 2. Shared constants (single source of truth for both pages)
  // ---------------------------------------------------------------------------

  function freeze(obj) { return Object.freeze(obj); }

  var STATUSES = freeze(["pending", "assigned", "en_route", "on_scene", "rescue_in_progress", "resolved"]);

  /** A unit holding an incident in one of these statuses is Busy. */
  var ACTIVE_STATUSES = freeze(["assigned", "en_route", "on_scene", "rescue_in_progress"]);

  /** The responder's step-by-step flow. */
  var RESPONDER_FLOW = freeze(["assigned", "en_route", "on_scene", "rescue_in_progress", "resolved"]);

  var STATUS_LABELS = freeze({
    pending: "Pending",
    assigned: "Assigned",
    en_route: "En Route",
    on_scene: "On Scene",
    rescue_in_progress: "Rescue in Progress",
    resolved: "Resolved",
  });

  /** Button text for moving TO each status in the responder terminal. */
  var STATUS_ACTIONS = freeze({
    en_route: "Mark En Route",
    on_scene: "Arrived On Scene",
    rescue_in_progress: "Start Rescue",
    resolved: "Mark Resolved",
  });

  var SEVERITY_LEVELS = freeze(["low", "medium", "high", "critical"]);
  var SEVERITY_LABELS = freeze({ low: "Low", medium: "Medium", high: "High", critical: "Critical" });
  var SEVERITY_RANK = freeze({ low: 1, medium: 2, high: 3, critical: 4 });

  var INCIDENT_TYPES = freeze([
    "flood", "fire", "earthquake", "landslide", "typhoon",
    "road_obstruction", "medical", "structural_collapse", "other",
  ]);
  var INCIDENT_TYPE_LABELS = freeze({
    flood: "Flood", fire: "Fire", earthquake: "Earthquake", landslide: "Landslide",
    typhoon: "Typhoon", road_obstruction: "Road Obstruction", medical: "Medical",
    structural_collapse: "Structural Collapse", other: "Other",
  });

  var VICTIM_CONDITIONS = freeze(["unknown", "stable", "injured", "critical", "trapped", "deceased"]);
  var VICTIM_CONDITION_LABELS = freeze({
    unknown: "Unknown", stable: "Stable", injured: "Injured",
    critical: "Critical", trapped: "Trapped", deceased: "Deceased",
  });

  var RESPONDER_UNITS = freeze(["Unit Alpha", "Unit Bravo", "Unit Charlie", "Med Team 1"]);
  var UNASSIGNED_LABEL = "Unassigned";

  /** Quick-select note chips for the responder terminal. */
  var QUICK_NOTES = freeze([
    "Departed station",
    "Road blocked, rerouting",
    "Arrived on scene",
    "Victims located",
    "Requesting medical backup",
    "Requesting additional unit",
    "Victims evacuated",
    "Area secured",
    "Transporting to hospital",
    "All clear",
  ]);

  /** Demo logins seeded in database/schema.sql (also used by local mode). */
  var DEMO_ACCOUNTS = freeze([
    freeze({ username: "admin", password: "admin123", fullName: "Admin Dispatcher", role: "admin", unitName: null }),
    freeze({ username: "responder1", password: "resp123", fullName: "Alpha Team Lead", role: "responder", unitName: "Unit Alpha" }),
    freeze({ username: "responder2", password: "resp123", fullName: "Bravo Team Lead", role: "responder", unitName: "Unit Bravo" }),
    freeze({ username: "responder3", password: "resp123", fullName: "Charlie Team Lead", role: "responder", unitName: "Unit Charlie" }),
    freeze({ username: "medic1", password: "resp123", fullName: "Med Team Lead", role: "responder", unitName: "Med Team 1" }),
    freeze({ username: "resident1", password: "res123", fullName: "Maria Santos", role: "resident", unitName: null }),
    freeze({ username: "resident2", password: "res123", fullName: "Juan Dela Cruz", role: "resident", unitName: null }),
  ]);

  var ROLE_LABELS = freeze({ admin: "Admin Dispatcher", responder: "Field Responder", resident: "Resident" });

  var DEFAULTS = freeze({ severity: "medium", type: "other", victimCondition: "unknown" });

  // Evacuation centers (same as database/schema.sql; approximate coordinates).
  var SEED_CENTERS = [
    { id: 1, name: "Hoops Dome Evacuation Center", address: "Hoops Dome, Lapu-Lapu City", lat: 10.3117, lng: 123.9496, capacity: 1500, current_occupancy: 420, status: "Open" },
    { id: 2, name: "Lapu-Lapu City Central School", address: "Poblacion, Lapu-Lapu City", lat: 10.3104, lng: 123.9474, capacity: 600, current_occupancy: 510, status: "Near Full" },
    { id: 3, name: "Basak Elementary School", address: "Basak, Lapu-Lapu City", lat: 10.2921, lng: 123.9632, capacity: 400, current_occupancy: 400, status: "Full" },
    { id: 4, name: "Marigondon Barangay Gymnasium", address: "Marigondon, Lapu-Lapu City", lat: 10.2748, lng: 123.9766, capacity: 350, current_occupancy: 120, status: "Open" },
    { id: 5, name: "Cebu City Sports Center", address: "Osmeña Blvd, Cebu City", lat: 10.2996, lng: 123.8958, capacity: 2000, current_occupancy: 650, status: "Open" },
  ];

  var EVAC_STATUSES = freeze(["Open", "Near Full", "Full"]);

  // Titles of resident reports (same words as api/index.php).
  var REPORT_TYPE_LABELS = freeze({ flood: "Flood", fire: "Fire", earthquake: "Earthquake", landslide: "Landslide",
    typhoon: "Typhoon", road_obstruction: "Road obstruction", medical: "Medical emergency",
    structural_collapse: "Structural collapse", other: "Emergency" });


  // Seed units (same as database/schema.sql).
  var SEED_UNITS = [
    { name: "Unit Alpha", callsign: "ALPHA", unit_type: "rescue" },
    { name: "Unit Bravo", callsign: "BRAVO", unit_type: "rescue" },
    { name: "Unit Charlie", callsign: "CHARLIE", unit_type: "rescue" },
    { name: "Med Team 1", callsign: "MED-1", unit_type: "medical" },
  ];

  // ---------------------------------------------------------------------------
  // 3. Small pure helpers
  // ---------------------------------------------------------------------------

  function nowIso() { return new Date().toISOString(); }

  function uuid() {
    var c = root && root.crypto;
    if (c && typeof c.randomUUID === "function") return c.randomUUID();
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, function (ch) {
      var r = (Math.random() * 16) | 0;
      return (ch === "x" ? r : (r & 0x3) | 0x8).toString(16);
    });
  }

  function clone(value) { return value == null ? value : JSON.parse(JSON.stringify(value)); }

  function str(value) {
    if (typeof value === "string") return value.trim();
    if (typeof value === "number" && isFinite(value)) return String(value);
    return "";
  }

  function incidentNumber(id) {
    var m = /^INC-(\d+)$/.exec(String(id || ""));
    return m ? Number(m[1]) : 0;
  }

  function labelFor(map, value) {
    if (map[value]) return map[value];
    return String(value || "").replace(/_/g, " ").replace(/\b\w/g, function (c) { return c.toUpperCase(); });
  }

  function statusLabel(status) { return labelFor(STATUS_LABELS, status); }
  function severityLabel(severity) { return labelFor(SEVERITY_LABELS, severity); }
  function typeLabel(type) { return labelFor(INCIDENT_TYPE_LABELS, type); }
  function conditionLabel(condition) { return labelFor(VICTIM_CONDITION_LABELS, condition); }

  /** Next step in the responder flow, or null at the end / outside the flow. */
  function nextStatus(status) {
    var i = RESPONDER_FLOW.indexOf(status);
    return i >= 0 && i < RESPONDER_FLOW.length - 1 ? RESPONDER_FLOW[i + 1] : null;
  }

  function isActiveStatus(status) { return ACTIVE_STATUSES.indexOf(status) !== -1; }

  function formatDateTime(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "—";
    return d.toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  }

  function formatClock(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "—";
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
  }

  function timeAgo(iso, now) {
    var t = Date.parse(iso);
    if (isNaN(t)) return "";
    var s = Math.max(0, Math.round(((now || Date.now()) - t) / 1000));
    if (s < 10) return "just now";
    if (s < 60) return s + "s ago";
    var m = Math.round(s / 60);
    if (m < 60) return m + "m ago";
    var h = Math.round(m / 60);
    if (h < 24) return h + "h ago";
    return Math.round(h / 24) + "d ago";
  }

  /** Escape text before putting it in innerHTML. */
  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function fail(message, cause) {
    var err = new Error(message);
    if (cause) err.cause = cause;
    return err;
  }

  // ---------------------------------------------------------------------------
  // 4. Validation (same rules as the SQL check constraints)
  // ---------------------------------------------------------------------------

  function oneOf(value, allowed, fallback, field) {
    if (value === undefined || value === null || value === "") {
      if (fallback !== undefined) return fallback;
      throw fail(field + " is required.");
    }
    if (allowed.indexOf(value) === -1) throw fail("Invalid " + field + ": " + value);
    return value;
  }

  function validCoordinates(value) {
    if (value === undefined || value === null || value === "") return null;
    if (typeof value !== "object") throw fail("Coordinates must be { lat, lng }.");
    var emptyLat = value.lat === undefined || value.lat === null || value.lat === "";
    var emptyLng = value.lng === undefined || value.lng === null || value.lng === "";
    if (emptyLat && emptyLng) return null;
    if (emptyLat || emptyLng) throw fail("Enter both latitude and longitude, or neither.");
    var lat = Number(value.lat);
    var lng = Number(value.lng);
    if (!isFinite(lat) || lat < -90 || lat > 90) throw fail("Latitude must be between -90 and 90.");
    if (!isFinite(lng) || lng < -180 || lng > 180) throw fail("Longitude must be between -180 and 180.");
    return { lat: lat, lng: lng };
  }

  function validVictimCount(value) {
    if (value === undefined || value === null || value === "") return 0;
    var n = Number(value);
    if (!isFinite(n) || n < 0 || Math.floor(n) !== n) throw fail("Victim count must be a whole number, 0 or more.");
    return n;
  }

  function validUnit(value) {
    var unit = str(value);
    if (!unit || unit === UNASSIGNED_LABEL) return null;
    if (RESPONDER_UNITS.indexOf(unit) === -1) throw fail("Unknown unit: " + unit);
    return unit;
  }

  function requiredText(value, field) {
    var text = str(value);
    if (!text) throw fail(field + " is required.");
    return text;
  }

  // ---------------------------------------------------------------------------
  // 5. Row <-> object mapping (rows are snake_case like the SQL tables)
  // ---------------------------------------------------------------------------

  function mapNote(row) {
    return { id: row.id, incidentId: row.incident_id, text: row.text, author: row.author, createdAt: row.created_at };
  }

  function mapTimeline(row) {
    return {
      id: row.id,
      incidentId: row.incident_id,
      fromStatus: row.from_status || null,
      toStatus: row.to_status,
      changedBy: row.changed_by,
      reason: row.reason || "",
      timestamp: row.changed_at,
    };
  }

  function byTime(field) {
    return function (a, b) {
      var d = Date.parse(a[field]) - Date.parse(b[field]);
      if (d !== 0) return d;
      // Same instant: the "created" entry (fromStatus null) goes first.
      if (field === "timestamp") return (a.fromStatus ? 1 : 0) - (b.fromStatus ? 1 : 0);
      return 0;
    };
  }

  function mapIncident(row, noteRows, timelineRows) {
    var notes = (noteRows || []).map(mapNote).sort(byTime("createdAt"));
    var timeline = (timelineRows || []).map(mapTimeline).sort(byTime("timestamp"));
    var hasCoords = row.latitude !== null && row.latitude !== undefined &&
      row.longitude !== null && row.longitude !== undefined;
    return {
      id: row.id,
      title: row.title,
      location: row.location,
      severity: row.severity,
      status: row.status,
      type: row.type,
      victimCount: row.victim_count,
      victimCondition: row.victim_condition,
      coordinates: hasCoords ? { lat: Number(row.latitude), lng: Number(row.longitude) } : null,
      reporter: row.reporter || "",
      assignedUnit: row.assigned_unit || null,
      targetEvacCenterId: row.target_evac_center_id === undefined || row.target_evac_center_id === null ? null : Number(row.target_evac_center_id),
      reporterUserId: row.reporter_user_id === undefined || row.reporter_user_id === null ? null : Number(row.reporter_user_id),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      latestNote: notes.length ? notes[notes.length - 1].text : "",
      notes: notes,
      timeline: timeline,
    };
  }

  function mapLocation(u) {
    if (!u || u.lat === null || u.lat === undefined || u.lng === null || u.lng === undefined) return null;
    return {
      lat: Number(u.lat),
      lng: Number(u.lng),
      accuracy: u.location_accuracy === null || u.location_accuracy === undefined ? null : Number(u.location_accuracy),
      source: u.location_source || null,
      updatedAt: u.location_updated_at || null,
    };
  }

  function mapCenter(c) {
    var cap = Number(c.capacity) || 0;
    var occ = Number(c.current_occupancy) || 0;
    return {
      id: Number(c.id),
      name: c.name,
      address: c.address || "",
      lat: Number(c.lat),
      lng: Number(c.lng),
      capacity: cap,
      currentOccupancy: occ,
      availableSlots: Math.max(0, cap - occ),
      occupancyPercent: cap > 0 ? Math.round((occ * 100) / cap) : 100,
      status: c.status,
      incomingIncidentIds: c.incoming_incident_ids || [],
    };
  }

  /** Straight-line distance in km between { lat, lng } points. */
  function distanceKm(a, b) {
    if (!a || !b) return Infinity;
    var r = 6371;
    var toRad = Math.PI / 180;
    var dLat = (b.lat - a.lat) * toRad;
    var dLng = (b.lng - a.lng) * toRad;
    var h = Math.pow(Math.sin(dLat / 2), 2) +
      Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.pow(Math.sin(dLng / 2), 2);
    return 2 * r * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  /** Centers sorted by straight-line distance from `point`, Full ones left out unless includeFull. */
  function nearestCenters(centers, point, options) {
    var includeFull = options && options.includeFull;
    return (centers || [])
      .filter(function (c) { return includeFull || c.status !== "Full"; })
      .map(function (c) { return Object.assign({ distanceKm: distanceKm(point, c) }, c); })
      .sort(function (x, y) { return x.distanceKm - y.distanceKm; });
  }

  function mapUser(row) {
    if (!row) return null;
    return {
      id: row.id,
      username: row.username,
      fullName: row.full_name,
      role: row.role,
      unitName: row.unit_name || null,
    };
  }

  /** Name written to timelines / notes (the server builds the same string). */
  function actorName(user) {
    if (!user) return "";
    if (user.role === "responder" && user.unitName) return user.unitName + " (" + user.fullName + ")";
    return user.role === "resident" ? user.fullName + " (resident)" : user.fullName;
  }

  function groupBy(rows, key) {
    var out = {};
    (rows || []).forEach(function (r) { (out[r[key]] = out[r[key]] || []).push(r); });
    return out;
  }

  function sortIncidents(list) {
    return list.sort(function (a, b) {
      var d = Date.parse(b.createdAt) - Date.parse(a.createdAt);
      return d !== 0 ? d : incidentNumber(b.id) - incidentNumber(a.id);
    });
  }

  // ---------------------------------------------------------------------------
  // 6. Pure query helpers (usable on any incident list)
  // ---------------------------------------------------------------------------

  /**
   * filters: { status, severity, unit, type, search, activeOnly }
   * status/severity/type/unit accept a single value, an array, or "all".
   * unit accepts a unit name or "unassigned".
   */
  function filterIncidents(incidents, filters) {
    var f = filters || {};
    function matches(value, wanted) {
      if (wanted === undefined || wanted === null || wanted === "" || wanted === "all") return true;
      return Array.isArray(wanted) ? wanted.length === 0 || wanted.indexOf(value) !== -1 : value === wanted;
    }
    var q = str(f.search).toLowerCase();
    return incidents.filter(function (inc) {
      if (f.activeOnly && !isActiveStatus(inc.status)) return false;
      if (!matches(inc.status, f.status)) return false;
      if (!matches(inc.severity, f.severity)) return false;
      if (!matches(inc.type, f.type)) return false;
      if (f.unit === "unassigned") { if (inc.assignedUnit) return false; }
      else if (!matches(inc.assignedUnit, f.unit)) return false;
      if (!q) return true;
      var haystack = [inc.id, inc.title, inc.location, inc.reporter, inc.assignedUnit || "",
        statusLabel(inc.status), inc.severity, typeLabel(inc.type), inc.latestNote].join(" ").toLowerCase();
      return haystack.indexOf(q) !== -1;
    });
  }

  /** [{ name, callsign, unitType, available, activeIncidentIds }] */
  function computeUnitAvailability(incidents, unitRows) {
    var units = unitRows && unitRows.length ? unitRows : SEED_UNITS;
    return units.map(function (u) {
      var active = incidents.filter(function (inc) {
        return inc.assignedUnit === u.name && isActiveStatus(inc.status);
      });
      return {
        name: u.name,
        callsign: u.callsign || "",
        unitType: u.unit_type || u.unitType || "rescue",
        available: active.length === 0,
        activeIncidentIds: active.map(function (inc) { return inc.id; }),
        location: mapLocation(u),
      };
    });
  }

  /** Numbers for the KPI bar. */
  function computeStats(incidents, units) {
    var stats = {
      total: incidents.length, pending: 0, active: 0, resolved: 0,
      critical: 0, victims: 0, unitsAvailable: 0, unitsBusy: 0, byStatus: {},
    };
    STATUSES.forEach(function (s) { stats.byStatus[s] = 0; });
    incidents.forEach(function (inc) {
      stats.byStatus[inc.status] = (stats.byStatus[inc.status] || 0) + 1;
      if (inc.status === "pending") stats.pending += 1;
      if (inc.status === "resolved") stats.resolved += 1;
      if (isActiveStatus(inc.status)) stats.active += 1;
      if (inc.severity === "critical" && inc.status !== "resolved") stats.critical += 1;
      if (inc.status !== "resolved") stats.victims += inc.victimCount || 0;
    });
    (units || []).forEach(function (u) {
      if (u.available) stats.unitsAvailable += 1; else stats.unitsBusy += 1;
    });
    return stats;
  }

  // ---------------------------------------------------------------------------
  // 7. Change events (same tab) — both backends emit these after every write
  // ---------------------------------------------------------------------------

  var CHANGE_EVENT = "prioritycare:change";
  var listeners = [];

  function emit(event) {
    var payload = Object.assign({ at: nowIso() }, event);
    listeners.slice().forEach(function (cb) {
      try { cb(payload); } catch (e) { if (root.console) root.console.error("[PCData] subscriber error", e); }
    });
    if (root && typeof root.dispatchEvent === "function" && typeof root.CustomEvent === "function") {
      root.dispatchEvent(new root.CustomEvent(CHANGE_EVENT, { detail: payload }));
    }
  }

  // ---------------------------------------------------------------------------
  // 8. Local backend (localStorage tables that mirror schema.sql)
  // ---------------------------------------------------------------------------

  function createLocalBackend(cfg) {
    var key = cfg.storageKey;
    var memory = null; // used when localStorage is unavailable
    var sessionUser = null; // demo login when localStorage is unavailable

    function storage() {
      try {
        var ls = root && root.localStorage;
        if (!ls) return null;
        var probe = key + "__probe";
        ls.setItem(probe, "1");
        ls.removeItem(probe);
        return ls;
      } catch (e) {
        return null;
      }
    }

    function seedDb() {
      var t = nowIso();
      var db = { version: 1, seq: 100, responder_units: [], incidents: [], incident_notes: [], status_timeline: [], evacuation_centers: clone(SEED_CENTERS) };
      db.responder_units = SEED_UNITS.map(function (u) { return Object.assign({ created_at: t }, u); });
      insertRow(db, {
        id: "INC-101", title: "Flash flood stranded family", location: "Sitio Riverside, Zone 2",
        severity: "critical", status: "assigned", type: "flood", victim_count: 4, victim_condition: "trapped",
        latitude: 10.301, longitude: 123.906, reporter: "Barangay hotline", assigned_unit: "Unit Alpha",
        last_changed_by: "Admin Dispatcher", last_change_reason: "Assigned to Unit Alpha",
      });
      insertRow(db, {
        id: "INC-102", title: "Fallen tree blocking road", location: "Main Highway Km 4",
        severity: "medium", status: "assigned", type: "road_obstruction", victim_count: 0,
        victim_condition: "unknown", latitude: 10.332, longitude: 123.929, reporter: "Passing motorist",
        assigned_unit: "Unit Bravo", last_changed_by: "Admin Dispatcher", last_change_reason: "Assigned to Unit Bravo",
      });
      // Bravo is already on the way (same as the MySQL seed).
      db.incidents[1].status = "en_route";
      db.status_timeline.push({
        id: uuid(), incident_id: "INC-102", from_status: "assigned", to_status: "en_route",
        changed_by: "Unit Bravo", reason: "", changed_at: db.incidents[1].created_at,
      });
      db.incident_notes.push(
        { id: uuid(), incident_id: "INC-101", text: "Water rising near ground floor.", author: "Admin Dispatcher", created_at: t },
        { id: uuid(), incident_id: "INC-102", text: "Clearing debris before ambulance passes.", author: "Unit Bravo", created_at: t }
      );
      return db;
    }

    function isValidDb(db) {
      return db && typeof db === "object" && Array.isArray(db.incidents) && Array.isArray(db.incident_notes) &&
        Array.isArray(db.status_timeline) && Array.isArray(db.responder_units);
    }

    function load() {
      var ls = storage();
      if (!ls) {
        if (!memory) memory = seedDb();
        return clone(memory);
      }
      var raw = ls.getItem(key);
      if (raw) {
        try {
          var parsed = JSON.parse(raw);
          if (isValidDb(parsed)) {
            if (!Array.isArray(parsed.evacuation_centers)) parsed.evacuation_centers = clone(SEED_CENTERS); // older demo data
            return parsed;
          }
        } catch (e) { /* fall through to reseed */ }
        try { ls.setItem(key + "_corrupt_backup", raw); } catch (e) { /* ignore */ }
      }
      var fresh = seedDb();
      save(fresh);
      return fresh;
    }

    function save(db) {
      var ls = storage();
      if (!ls) { memory = clone(db); return; }
      try {
        ls.setItem(key, JSON.stringify(db));
      } catch (e) {
        throw fail("Could not save to browser storage (it may be full or blocked).", e);
      }
    }

    // Emulates the SQL default id + AFTER INSERT trigger.
    function insertRow(db, input) {
      var t = nowIso();
      var highest = db.incidents.reduce(function (m, r) { return Math.max(m, incidentNumber(r.id)); }, 100);
      var id = input.id;
      if (!id) {
        var next = Math.max(db.seq || 100, highest) + 1;
        id = "INC-" + next;
      }
      if (db.incidents.some(function (r) { return r.id === id; })) throw fail("Incident " + id + " already exists.");
      db.seq = Math.max(db.seq || 100, highest, incidentNumber(id));
      var row = Object.assign({
        severity: "medium", status: "pending", type: "other", victim_count: 0, victim_condition: "unknown",
        latitude: null, longitude: null, reporter: "", assigned_unit: null,
        last_changed_by: "System", last_change_reason: "",
      }, input, { id: id, created_at: t, updated_at: t });
      db.incidents.push(row);
      db.status_timeline.push({
        id: uuid(), incident_id: id, from_status: null, to_status: "pending",
        changed_by: row.last_changed_by, reason: "Incident created", changed_at: t,
      });
      if (row.status !== "pending") {
        db.status_timeline.push({
          id: uuid(), incident_id: id, from_status: "pending", to_status: row.status,
          changed_by: row.last_changed_by,
          reason: row.last_change_reason || (row.assigned_unit ? "Assigned to " + row.assigned_unit : ""),
          changed_at: t,
        });
      }
      return row;
    }

    function rowsFor(db, id) {
      return {
        notes: db.incident_notes.filter(function (n) { return n.incident_id === id; }),
        timeline: db.status_timeline.filter(function (e) { return e.incident_id === id; }),
      };
    }

    return {
      mode: "local",

      fetchAll: function () {
        var db = load();
        var notes = groupBy(db.incident_notes, "incident_id");
        var timeline = groupBy(db.status_timeline, "incident_id");
        return Promise.resolve({
          incidents: db.incidents.map(function (r) { return mapIncident(r, notes[r.id], timeline[r.id]); }),
          units: clone(db.responder_units),
        });
      },

      fetchIncident: function (id) {
        var db = load();
        var row = db.incidents.filter(function (r) { return r.id === id; })[0];
        if (!row) return Promise.resolve(null);
        var rel = rowsFor(db, id);
        return Promise.resolve(mapIncident(row, rel.notes, rel.timeline));
      },

      insertIncident: function (row) {
        var db = load();
        var created = insertRow(db, row);
        save(db);
        return Promise.resolve(created.id);
      },

      // Emulates the BEFORE/AFTER UPDATE triggers.
      updateIncident: function (id, patch) {
        var db = load();
        var row = db.incidents.filter(function (r) { return r.id === id; })[0];
        if (!row) return Promise.reject(fail("Incident " + id + " not found."));
        var old = Object.assign({}, row);
        Object.assign(row, patch, { updated_at: nowIso() });
        if (!Object.prototype.hasOwnProperty.call(patch, "last_change_reason")) row.last_change_reason = "";
        if (row.status !== "pending" && row.status !== "resolved" && !row.assigned_unit) {
          Object.assign(row, old);
          return Promise.reject(fail("Assign a unit before moving to " + statusLabel(row.status) + "."));
        }
        if (row.status !== old.status || row.assigned_unit !== old.assigned_unit) {
          var reason = row.last_change_reason;
          if (!reason && row.assigned_unit !== old.assigned_unit) {
            reason = "Reassigned " + (old.assigned_unit || UNASSIGNED_LABEL) + " → " + (row.assigned_unit || UNASSIGNED_LABEL);
          }
          db.status_timeline.push({
            id: uuid(), incident_id: id, from_status: old.status, to_status: row.status,
            changed_by: row.last_changed_by, reason: reason, changed_at: row.updated_at,
          });
        }
        save(db);
        return Promise.resolve();
      },

      deleteIncident: function (id) {
        var db = load();
        var before = db.incidents.length;
        db.incidents = db.incidents.filter(function (r) { return r.id !== id; });
        if (db.incidents.length === before) return Promise.reject(fail("Incident " + id + " not found."));
        db.incident_notes = db.incident_notes.filter(function (r) { return r.incident_id !== id; });
        db.status_timeline = db.status_timeline.filter(function (r) { return r.incident_id !== id; });
        save(db);
        return Promise.resolve();
      },

      insertNote: function (row) {
        var db = load();
        if (!db.incidents.some(function (r) { return r.id === row.incident_id; })) {
          return Promise.reject(fail("Incident " + row.incident_id + " not found."));
        }
        db.incident_notes.push(Object.assign({ id: uuid(), created_at: nowIso() }, row));
        save(db);
        return Promise.resolve();
      },

      /** Other tabs: the browser fires "storage" when another tab writes our key. */
      subscribe: function (cb) {
        if (!root || typeof root.addEventListener !== "function") return function () {};
        function onStorage(e) {
          if (!e || e.key === null || e.key === undefined || e.key === key) {
            cb({ source: "storage", table: "*", eventType: "*" });
          }
        }
        root.addEventListener("storage", onStorage);
        return function () { root.removeEventListener("storage", onStorage); };
      },

      reset: function () {
        var ls = storage();
        memory = null;
        if (ls) ls.removeItem(key);
        load();
        return Promise.resolve();
      },

      // Demo auth: the same accounts as the MySQL seed, remembered in localStorage.
      login: function (username, password) {
        var acc = DEMO_ACCOUNTS.filter(function (a) { return a.username === username; })[0];
        if (!acc || acc.password !== password) return Promise.reject(Object.assign(fail("Wrong username or password."), { status: 401 }));
        sessionUser = acc.username;
        var ls = storage();
        if (ls) ls.setItem(key + "_session", acc.username);
        return Promise.resolve(accountRow(acc));
      },

      logout: function () {
        sessionUser = null;
        var ls = storage();
        if (ls) ls.removeItem(key + "_session");
        return Promise.resolve();
      },

      me: function () {
        var ls = storage();
        var name = ls ? ls.getItem(key + "_session") : sessionUser;
        var acc = DEMO_ACCOUNTS.filter(function (a) { return a.username === name; })[0];
        return Promise.resolve(acc ? accountRow(acc) : null);
      },

      fetchCenters: function () {
        var db = load();
        return Promise.resolve(db.evacuation_centers.map(function (c) {
          var incoming = db.incidents.filter(function (i) {
            return i.target_evac_center_id === c.id && isActiveStatus(i.status);
          }).map(function (i) { return i.id; });
          return Object.assign({ incoming_incident_ids: incoming }, c);
        }));
      },

      fetchUnits: function () {
        return this.fetchAll().then(function (all) { return computeUnitAvailability(all.incidents, all.units); });
      },

      reportEmergency: function (body, user) {
        var db = load();
        var mine = db.incidents.filter(function (r) { return r.reporter_user_id === user.id; });
        if (mine.filter(function (r) { return r.status !== "resolved"; }).length >= 3) {
          return Promise.reject(fail("You already have 3 open reports. Dispatch is working on them."));
        }
        var last = mine.reduce(function (m, r) { return Math.max(m, Date.parse(r.created_at)); }, 0);
        if (last > Date.now() - 30000) return Promise.reject(fail("Report sent a moment ago. Wait 30 seconds before sending another."));
        var actor = user.full_name + " (resident)";
        var row = insertRow(db, {
          title: (REPORT_TYPE_LABELS[body.type] || "Emergency") + " reported by " + user.full_name,
          location: body.location || "GPS " + body.lat.toFixed(5) + ", " + body.lng.toFixed(5),
          severity: body.severity, type: body.type, victim_count: body.victim_count, victim_condition: body.victim_condition,
          latitude: body.lat, longitude: body.lng, reporter: user.full_name + " (resident app)",
          reporter_user_id: user.id, last_changed_by: actor,
        });
        db.status_timeline[db.status_timeline.length - 1].reason = "Reported from the resident app";
        if (body.details) db.incident_notes.push({ id: uuid(), incident_id: row.id, text: body.details, author: actor, created_at: row.created_at });
        save(db);
        return Promise.resolve(row.id);
      },

      fetchMyReports: function (user) {
        var db = load();
        var notes = groupBy(db.incident_notes, "incident_id");
        var timeline = groupBy(db.status_timeline, "incident_id");
        return Promise.resolve(db.incidents.filter(function (r) { return r.reporter_user_id === user.id; })
          .sort(function (a, b) { return Date.parse(b.created_at) - Date.parse(a.created_at); })
          .map(function (r) {
            var u = r.assigned_unit ? db.responder_units.filter(function (x) { return x.name === r.assigned_unit; })[0] : null;
            var active = isActiveStatus(r.status);
            var c = r.target_evac_center_id ? db.evacuation_centers.filter(function (x) { return x.id === r.target_evac_center_id; })[0] : null;
            return Object.assign({}, r, {
              incident_notes: notes[r.id] || [], status_timeline: timeline[r.id] || [],
              responder: u ? { unit: u.name, callsign: u.callsign, unit_type: u.unit_type,
                lat: active ? u.lat : null, lng: active ? u.lng : null,
                location_source: active ? u.location_source : null, location_updated_at: active ? u.location_updated_at : null } : null,
              evac_center: c ? { id: c.id, name: c.name, address: c.address, lat: c.lat, lng: c.lng, status: c.status } : null,
            });
          }));
      },

      claimIncident: function (id, user) {
        var db = load();
        var row = db.incidents.filter(function (r) { return r.id === id; })[0];
        if (!row) return Promise.reject(fail("Incident " + id + " not found."));
        if (row.assigned_unit) return Promise.reject(fail(id + " is already assigned to " + (row.assigned_unit === user.unitName ? "your unit" : row.assigned_unit) + "."));
        if (row.status !== "pending") return Promise.reject(fail(id + " is no longer waiting for a responder."));
        save(db);
        return this.updateIncident(id, {
          assigned_unit: user.unitName, status: "assigned",
          last_changed_by: actorName(user), last_change_reason: "Claimed by " + user.unitName + " (self-dispatch)",
        });
      },

      updateLocation: function (unit, loc) {
        var db = load();
        var row = db.responder_units.filter(function (u) { return u.name === unit; })[0];
        if (!row) return Promise.reject(fail("Only responders with a unit can share a location."));
        Object.assign(row, { lat: loc.lat, lng: loc.lng, location_accuracy: loc.accuracy, location_source: loc.source, location_updated_at: nowIso() });
        save(db);
        return Promise.resolve();
      },

      assignEvacCenter: function (id, body, actor) {
        var db = load();
        var inc = db.incidents.filter(function (r) { return r.id === id; })[0];
        if (!inc) return Promise.reject(fail("Incident " + id + " not found."));
        var center = null;
        if (body.nearest) {
          var from = body.from_lat !== undefined ? { lat: body.from_lat, lng: body.from_lng }
            : inc.latitude !== null ? { lat: inc.latitude, lng: inc.longitude } : null;
          if (!from) return Promise.reject(fail("This incident has no coordinates, so the nearest center cannot be found. Pick one instead."));
          center = nearestCenters(db.evacuation_centers, from)[0] || null;
          if (!center) return Promise.reject(fail("Every evacuation center is Full."));
        } else if (body.center_id !== null && body.center_id !== undefined) {
          center = db.evacuation_centers.filter(function (c) { return c.id === Number(body.center_id); })[0];
          if (!center) return Promise.reject(fail("Evacuation center not found."));
          if (center.status === "Full" && !body.allow_full) return Promise.reject(fail(center.name + " is Full. Choose another center."));
        }
        var newId = center ? center.id : null;
        if ((inc.target_evac_center_id || null) !== newId) {
          inc.target_evac_center_id = newId;
          inc.updated_at = nowIso();
          db.incident_notes.push({ id: uuid(), incident_id: id, author: actor, created_at: inc.updated_at,
            text: center ? "Evacuation destination set: " + center.name : "Evacuation destination cleared" });
          save(db);
        }
        return Promise.resolve(center);
      },
    };
  }

  function accountRow(acc) {
    return {
      id: DEMO_ACCOUNTS.indexOf(acc) + 1, username: acc.username, full_name: acc.fullName,
      role: acc.role, unit_name: acc.unitName,
    };
  }

  // ---------------------------------------------------------------------------
  // 9. Server backend (PHP API + MySQL)
  // ---------------------------------------------------------------------------

  function createServerBackend(cfg) {
    var base = cfg.apiUrl;
    var lastVersion = null;

    function url(action, id) {
      var sep = base.indexOf("?") === -1 ? "?" : "&";
      return base + sep + "action=" + encodeURIComponent(action) + (id ? "&id=" + encodeURIComponent(id) : "");
    }

    function request(method, action, id, body, timeoutMs) {
      if (typeof root.fetch !== "function") return Promise.reject(fail("This browser cannot make network requests."));
      var controller = typeof AbortController === "function" ? new AbortController() : null;
      var timer = controller ? setTimeout(function () { controller.abort(); }, timeoutMs || cfg.requestTimeoutMs) : null;
      var init = { method: method, headers: { Accept: "application/json" }, cache: "no-store", credentials: "same-origin" };
      if (controller) init.signal = controller.signal;
      if (body !== undefined) {
        init.headers["Content-Type"] = "application/json";
        init.body = JSON.stringify(body);
      }
      return root.fetch(url(action, id), init).then(
        function (res) {
          if (timer) clearTimeout(timer);
          return res.text().then(function (text) {
            var data = null;
            try { data = text ? JSON.parse(text) : {}; } catch (e) {
              throw fail("The server sent an unreadable answer (is PHP running?).");
            }
            if (!res.ok) {
              var err = fail((data && data.error) || "Request failed (" + res.status + ").");
              err.status = res.status;
              if (res.status === 401 && action !== "login") {
                currentUser = null;
                emit({ source: "auth", table: "users", eventType: "LOGGED_OUT" });
              }
              throw err;
            }
            return data;
          });
        },
        function (err) {
          if (timer) clearTimeout(timer);
          throw fail(err && err.name === "AbortError" ? "The server did not answer in time." : "Cannot reach the server.", err);
        }
      );
    }

    function toIncident(row) { return mapIncident(row, row.incident_notes, row.status_timeline); }

    return {
      mode: "server",
      apiUrl: base,

      probe: function () {
        return request("GET", "health", null, undefined, cfg.connectTimeoutMs).then(function (data) {
          if (!data || data.ok !== true) throw fail("Unexpected answer from " + base);
          lastVersion = data.version;
          return data;
        });
      },

      fetchAll: function () {
        return request("GET", "list").then(function (data) {
          lastVersion = data.version;
          return { incidents: (data.incidents || []).map(toIncident), units: data.units || [] };
        });
      },

      fetchIncident: function (id) {
        return request("GET", "read", id).then(
          function (data) { return data.incident ? toIncident(data.incident) : null; },
          function (err) { if (err.status === 404 || err.status === 400) return null; throw err; }
        );
      },

      insertIncident: function (row) {
        return request("POST", "create", null, row).then(function (data) { return data.id; });
      },

      updateIncident: function (id, patch) {
        return request("PATCH", "update", id, patch).then(function () {});
      },

      deleteIncident: function (id) {
        return request("DELETE", "delete", id).then(function () {});
      },

      insertNote: function (row) {
        return request("POST", "add_note", row.incident_id, { text: row.text }).then(function () {});
      },

      /** Live refresh: poll the data version; any change (from any browser) fires cb. */
      subscribe: function (cb) {
        var stopped = false;
        var timer = null;
        function tick() {
          if (stopped) return;
          var hidden = root.document && root.document.hidden;
          var check = hidden ? Promise.resolve() : request("GET", "version", null, undefined, cfg.connectTimeoutMs).then(
            function (data) {
              if (lastVersion !== null && data.version !== lastVersion) {
                cb({ source: "server", table: "*", eventType: "*", version: data.version });
              }
              lastVersion = data.version;
            },
            function () { /* server briefly unreachable: try again next tick */ }
          );
          check.then(function () {
            if (stopped) return;
            timer = setTimeout(tick, cfg.pollMs);
            if (timer && typeof timer.unref === "function") timer.unref();
          });
        }
        if (cfg.pollMs > 0) {
          timer = setTimeout(tick, cfg.pollMs);
          if (timer && typeof timer.unref === "function") timer.unref();
        }
        return function () { stopped = true; clearTimeout(timer); };
      },

      reset: function () {
        return Promise.reject(fail("resetLocalData() only works in local mode. Reset the server data in phpMyAdmin."));
      },

      login: function (username, password) {
        return request("POST", "login", null, { username: username, password: password }).then(function (d) { return d.user; });
      },

      logout: function () {
        return request("POST", "logout", null, {}).then(function () {});
      },

      me: function () {
        return request("GET", "me").then(function (d) { return d.user || null; });
      },

      fetchCenters: function () {
        return request("GET", "evacuation_centers").then(function (d) { return d.centers || []; });
      },

      fetchUnits: function () {
        return request("GET", "list_units").then(function (d) { return d.units || []; });
      },

      reportEmergency: function (body) {
        return request("POST", "report_emergency", null, body).then(function (d) { return d.id; });
      },

      fetchMyReports: function () {
        return request("GET", "my_reports").then(function (d) { return d.reports || []; });
      },

      claimIncident: function (id) {
        return request("POST", "claim_incident", id, {}).then(function () {});
      },

      updateLocation: function (unit, loc) {
        return request("POST", "update_location", null, { lat: loc.lat, lng: loc.lng, accuracy: loc.accuracy, source: loc.source })
          .then(function () {});
      },

      assignEvacCenter: function (id, body) {
        return request("POST", "assign_evac_center", id, body).then(function (d) { return d.center || null; });
      },
    };
  }

  // ---------------------------------------------------------------------------
  // 10. Startup
  // ---------------------------------------------------------------------------

  var backend = null;
  var readyPromise = null;
  var status = { mode: "starting", reason: "" };
  var backendUnsubs = [];

  var currentUser = null;

  function isWebPage() {
    var loc = root && root.location;
    return !!(loc && /^https?:$/.test(loc.protocol));
  }

  function useLocal(cfg, reason) {
    backend = createLocalBackend(cfg);
    status = { mode: "local", reason: reason };
    return status;
  }

  /**
   * Pick a backend. Safe to call many times; the first call wins.
   * options: same keys as window.PRIORITYCARE_CONFIG.
   * Resolves to { mode: "server" | "local", reason }.
   */
  function init(options) {
    if (readyPromise) return readyPromise;
    var cfg = readConfig(options);

    if (cfg.forceLocal) {
      readyPromise = Promise.resolve(useLocal(cfg, "forceLocal is on."));
    } else {
      var server = createServerBackend(cfg);
      readyPromise = server.probe().then(
        function (info) {
          backend = server;
          status = { mode: "server", reason: "Connected to " + (info.database || "database") + " via " + cfg.apiUrl };
          return status;
        },
        function (err) {
          var fallback = cfg.fallbackToLocal === "auto" ? !isWebPage() : !!cfg.fallbackToLocal;
          if (!fallback) {
            backend = null;
            status = {
              mode: "offline",
              reason: "Cannot reach the PriorityCare server (" + err.message + "). Start Apache and MySQL in XAMPP, then reload.",
            };
            return status;
          }
          if (root.console) root.console.warn("[PCData] Server unavailable, using localStorage:", err.message);
          return useLocal(cfg, "Server unavailable (" + err.message + ")");
        }
      );
    }

    readyPromise = readyPromise.then(function (s) {
      // Attach the backend's live feed (cross-tab events or server polling) once.
      if (backend) backendUnsubs.push(backend.subscribe(function (evt) { emit(evt); }));
      return Object.assign({}, s);
    });
    return readyPromise;
  }

  function ready() {
    return (readyPromise ? readyPromise : init()).then(function () {
      if (!backend) throw fail(status.reason || "No data backend.");
      return backend;
    });
  }

  // ---------------------------------------------------------------------------
  // 10b. Public API: auth
  // ---------------------------------------------------------------------------

  /** Log in. Resolves to the user; rejects with "Wrong username or password." */
  function login(username, password) {
    var u = str(username);
    if (!u || !password) return Promise.reject(fail("Enter your username and password."));
    return ready().then(function (b) { return b.login(u, String(password)); }).then(function (row) {
      currentUser = mapUser(row);
      emit({ source: "auth", table: "users", eventType: "LOGGED_IN" });
      return currentUser;
    });
  }

  function logout() {
    disconnect(); // stop live polling: the session is about to end
    return ready().then(function (b) { return b.logout(); }).then(function () {
      currentUser = null;
      emit({ source: "auth", table: "users", eventType: "LOGGED_OUT" });
      return true;
    });
  }

  /** The logged-in user, or null. Asks the server once, then caches (pass { refresh: true } to re-ask). */
  function getCurrentUser(options) {
    if (currentUser && !(options && options.refresh)) return Promise.resolve(currentUser);
    return ready().then(function (b) { return b.me(); }).then(function (row) {
      currentUser = mapUser(row);
      return currentUser;
    });
  }

  /** Default "who did it" for local mode (the server always uses its own session). */
  function defaultActor(inc) {
    if (currentUser) return actorName(currentUser);
    return (inc && inc.assignedUnit) || "Admin Dispatcher";
  }

  /** Stop live refresh (polling / storage listener). Mostly for tests. */
  function disconnect() {
    backendUnsubs.forEach(function (off) { off(); });
    backendUnsubs = [];
  }

  // ---------------------------------------------------------------------------
  // 11. Public API: reads
  // ---------------------------------------------------------------------------

  /** All incidents (newest first), optionally filtered. See filterIncidents for filter keys. */
  function listIncidents(filters) {
    return ready().then(function (b) { return b.fetchAll(); }).then(function (all) {
      return filterIncidents(sortIncidents(all.incidents), filters);
    });
  }

  function getIncident(id) {
    return ready().then(function (b) { return b.fetchIncident(String(id || "")); });
  }

  function listUnits() {
    return ready().then(function (b) { return b.fetchAll(); }).then(function (all) {
      return computeUnitAvailability(all.incidents, all.units);
    });
  }

  /** One round trip for a full dashboard refresh: { incidents, units, stats }. */
  function getSnapshot(filters) {
    return ready().then(function (b) { return b.fetchAll(); }).then(function (all) {
      var incidents = sortIncidents(all.incidents);
      var units = computeUnitAvailability(incidents, all.units);
      return {
        incidents: filterIncidents(incidents, filters),
        allIncidents: incidents,
        units: units,
        stats: computeStats(incidents, units),
        mode: status.mode,
      };
    });
  }

  /** Incidents currently held by one unit (what the responder terminal shows). */
  function listIncidentsForUnit(unit, options) {
    var includeResolved = options && options.includeResolved;
    return listIncidents({ unit: unit }).then(function (list) {
      return list.filter(function (inc) { return includeResolved || inc.status !== "resolved"; });
    });
  }

  /** Incoming emergencies: pending and not assigned to any unit yet (newest first). */
  function listIncoming() {
    return listIncidents({ unit: "unassigned" }).then(function (list) {
      return list.filter(function (inc) { return inc.status === "pending"; })
        .sort(function (a, b) { return Date.parse(b.createdAt) - Date.parse(a.createdAt); });
    });
  }

  /** Responder: self-assign the own unit to an incoming (pending, unassigned) emergency. */
  function claimIncident(id) {
    return Promise.all([ready(), getCurrentUser()]).then(function (res) {
      var b = res[0], user = res[1];
      if (!user || user.role !== "responder" || !user.unitName) throw fail("Only responders with a unit can claim an incident.");
      return b.claimIncident(String(id || ""), user).then(function () { return done(b, id, "UPDATE"); });
    });
  }

  function requireIncident(b, id) {
    return b.fetchIncident(id).then(function (inc) {
      if (!inc) throw fail("Incident " + id + " not found.");
      return inc;
    });
  }

  function assertUnitFree(b, unit, exceptId, allowBusy) {
    if (!unit || allowBusy) return Promise.resolve();
    return b.fetchAll().then(function (all) {
      var busy = all.incidents.filter(function (inc) {
        return inc.assignedUnit === unit && inc.id !== exceptId && isActiveStatus(inc.status);
      });
      if (busy.length) {
        throw fail(unit + " is busy on " + busy.map(function (i) { return i.id; }).join(", ") + ".");
      }
    });
  }

  function done(b, id, action) {
    emit({ source: "local-write", table: "incidents", eventType: action, incidentId: id });
    return id ? b.fetchIncident(id) : null;
  }

  // ---------------------------------------------------------------------------
  // 12. Public API: writes
  // ---------------------------------------------------------------------------

  /**
   * input: { title*, location*, severity, type, victimCount, victimCondition,
   *          coordinates: {lat,lng}, reporter, assignedUnit, note }
   * options: { actor = "Admin Dispatcher", allowBusy = false }
   * Status becomes "assigned" when a unit is given, otherwise "pending".
   */
  function createIncident(input, options) {
    var o = options || {};
    var data = input || {};
    var actor = str(o.actor) || defaultActor(null);
    var row;
    try {
      var coords = validCoordinates(data.coordinates);
      var unit = validUnit(data.assignedUnit);
      row = {
        title: requiredText(data.title, "Title"),
        location: requiredText(data.location, "Location"),
        severity: oneOf(data.severity, SEVERITY_LEVELS, DEFAULTS.severity, "severity"),
        type: oneOf(data.type, INCIDENT_TYPES, DEFAULTS.type, "incident type"),
        victim_count: validVictimCount(data.victimCount),
        victim_condition: oneOf(data.victimCondition, VICTIM_CONDITIONS, DEFAULTS.victimCondition, "victim condition"),
        latitude: coords ? coords.lat : null,
        longitude: coords ? coords.lng : null,
        reporter: str(data.reporter),
        assigned_unit: unit,
        status: unit ? "assigned" : "pending",
        last_changed_by: actor,
        last_change_reason: unit ? "Assigned to " + unit : "",
      };
    } catch (err) {
      return Promise.reject(err);
    }
    var note = str(data.note);
    return ready().then(function (b) {
      return assertUnitFree(b, row.assigned_unit, null, o.allowBusy)
        .then(function () { return b.insertIncident(row); })
        .then(function (id) {
          if (!note) return id;
          return b.insertNote({ incident_id: id, text: note, author: actor }).then(function () { return id; });
        })
        .then(function (id) { return done(b, id, "INSERT"); });
    });
  }

  /**
   * Edit descriptive fields only. Status, unit and notes have their own audited functions.
   * patch keys: title, location, severity, type, victimCount, victimCondition, coordinates, reporter
   */
  function updateIncidentDetails(id, patch) {
    var p = patch || {};
    var row = {};
    function has(k) { return Object.prototype.hasOwnProperty.call(p, k); }
    try {
      if (has("title")) row.title = requiredText(p.title, "Title");
      if (has("location")) row.location = requiredText(p.location, "Location");
      if (has("severity")) row.severity = oneOf(p.severity, SEVERITY_LEVELS, undefined, "severity");
      if (has("type")) row.type = oneOf(p.type, INCIDENT_TYPES, undefined, "incident type");
      if (has("victimCount")) row.victim_count = validVictimCount(p.victimCount);
      if (has("victimCondition")) row.victim_condition = oneOf(p.victimCondition, VICTIM_CONDITIONS, undefined, "victim condition");
      if (has("coordinates")) {
        var c = validCoordinates(p.coordinates);
        row.latitude = c ? c.lat : null;
        row.longitude = c ? c.lng : null;
      }
      if (has("reporter")) row.reporter = str(p.reporter);
    } catch (err) {
      return Promise.reject(err);
    }
    if (Object.keys(row).length === 0) return getIncident(id);
    return ready().then(function (b) {
      return b.updateIncident(id, row).then(function () { return done(b, id, "UPDATE"); });
    });
  }

  /**
   * Change status (logged to the timeline), optionally with a note.
   * options: { actor, reason, note }
   * Active statuses need an assigned unit. Same status = no status change (note still added).
   */
  function updateStatus(id, nextStatusValue, options) {
    var o = options || {};
    if (STATUSES.indexOf(nextStatusValue) === -1) return Promise.reject(fail("Invalid status: " + nextStatusValue));
    return ready().then(function (b) {
      return requireIncident(b, id).then(function (inc) {
        var actor = str(o.actor) || defaultActor(inc);
        var step = Promise.resolve();
        if (inc.status !== nextStatusValue) {
          if (isActiveStatus(nextStatusValue) && !inc.assignedUnit) {
            throw fail("Assign a unit before moving " + id + " to " + statusLabel(nextStatusValue) + ".");
          }
          step = b.updateIncident(id, {
            status: nextStatusValue,
            last_changed_by: actor,
            last_change_reason: str(o.reason),
          });
        }
        var note = str(o.note);
        if (note) {
          step = step.then(function () { return b.insertNote({ incident_id: id, text: note, author: actor }); });
        }
        return step.then(function () { return done(b, id, "UPDATE"); });
      });
    });
  }

  /** Responder flow: move to the next step (Assigned → En Route → … → Resolved). */
  function advanceStatus(id, options) {
    return getIncident(id).then(function (inc) {
      if (!inc) throw fail("Incident " + id + " not found.");
      var next = nextStatus(inc.status);
      if (!next) {
        throw fail(inc.status === "resolved" ? id + " is already resolved." : id + " has no unit assigned yet.");
      }
      return updateStatus(id, next, options);
    });
  }

  /**
   * Assign, reassign or unassign (unit = null / "" / "Unassigned").
   * options: { actor = "Admin Dispatcher", reason, allowBusy = false }
   * Rules: pending + unit → assigned. Unassigning an unresolved incident → pending.
   */
  function assignUnit(id, unitName, options) {
    var o = options || {};
    var unit;
    try { unit = validUnit(unitName); } catch (err) { return Promise.reject(err); }
    return ready().then(function (b) {
      return requireIncident(b, id).then(function (inc) {
        if (inc.assignedUnit === unit) return inc;
        var nextStatusValue = inc.status;
        if (!unit && inc.status !== "resolved") nextStatusValue = "pending";
        else if (unit && inc.status === "pending") nextStatusValue = "assigned";
        var reason = str(o.reason) ||
          (inc.assignedUnit
            ? "Reassigned " + inc.assignedUnit + " → " + (unit || UNASSIGNED_LABEL)
            : "Assigned to " + unit);
        return assertUnitFree(b, unit, id, o.allowBusy || inc.status === "resolved")
          .then(function () {
            return b.updateIncident(id, {
              assigned_unit: unit,
              status: nextStatusValue,
              last_changed_by: str(o.actor) || defaultActor(null),
              last_change_reason: reason,
            });
          })
          .then(function () { return done(b, id, "UPDATE"); });
      });
    });
  }

  /** Append a timestamped note. options: { author } */
  function addNote(id, text, options) {
    var note = str(text);
    if (!note) return Promise.reject(fail("Note text is required."));
    return ready().then(function (b) {
      return requireIncident(b, id).then(function (inc) {
        var author = str(options && options.author) || defaultActor(inc);
        return b.insertNote({ incident_id: id, text: note, author: author })
          .then(function () { return done(b, id, "UPDATE"); });
      });
    });
  }

  // ---------------------------------------------------------------------------
  // 12b. Public API: maps
  // ---------------------------------------------------------------------------

  /** All evacuation centers (sorted by name) with capacity and status. */
  function listEvacuationCenters() {
    return ready().then(function (b) { return b.fetchCenters(); }).then(function (rows) {
      return rows.map(mapCenter).sort(function (a, c) { return a.name.localeCompare(c.name); });
    });
  }

  // ---------------------------------------------------------------------------
  // 12c. Public API: residents
  // ---------------------------------------------------------------------------

  function mapReport(row) {
    var inc = mapIncident(row, row.incident_notes, row.status_timeline);
    var r = row.responder;
    inc.responder = r ? {
      unit: r.unit, callsign: r.callsign || "", unitType: r.unit_type || "rescue",
      location: mapLocation(r),
    } : null;
    var c = row.evac_center;
    inc.evacCenter = c ? { id: Number(c.id), name: c.name, address: c.address || "", lat: Number(c.lat), lng: Number(c.lng), status: c.status } : null;
    return inc;
  }

  /**
   * Resident: send an emergency report from the current location.
   * data: { lat, lng, type, severity, victimCount, victimCondition, details, location }
   * Resolves to the new report (same shape as listMyReports items).
   */
  function reportEmergency(data) {
    var d = data || {};
    var body;
    try {
      var coords = validCoordinates({ lat: d.lat, lng: d.lng });
      if (!coords) throw fail("Your location is required. Allow GPS, or tap the map to pin where you are.");
      body = {
        lat: coords.lat, lng: coords.lng,
        type: oneOf(d.type, INCIDENT_TYPES, "other", "incident type"),
        severity: oneOf(d.severity, SEVERITY_LEVELS, "high", "severity"),
        victim_count: validVictimCount(d.victimCount === undefined || d.victimCount === "" ? 1 : d.victimCount),
        victim_condition: oneOf(d.victimCondition, VICTIM_CONDITIONS, "unknown", "victim condition"),
        details: str(d.details).slice(0, 2000),
        location: str(d.location).slice(0, 255),
      };
    } catch (err) {
      return Promise.reject(err);
    }
    return Promise.all([ready(), getCurrentUser()]).then(function (res) {
      var b = res[0], user = res[1];
      if (!user || user.role !== "resident") throw fail("Only residents can send emergency reports.");
      return b.reportEmergency(body, { id: user.id, full_name: user.fullName }).then(function (id) {
        emit({ source: "local-write", table: "incidents", eventType: "INSERT", incidentId: id });
        return listMyReports().then(function (list) { return list.filter(function (r) { return r.id === id; })[0] || { id: id }; });
      });
    });
  }

  /** Resident: own reports, newest first, with the assigned unit's live position while active. */
  function listMyReports() {
    return Promise.all([ready(), getCurrentUser()]).then(function (res) {
      var user = res[1];
      if (!user || user.role !== "resident") return [];
      return res[0].fetchMyReports({ id: user.id }).then(function (rows) { return rows.map(mapReport); });
    });
  }

  /** Resident: add an update to an own, unresolved report. */
  function addReportNote(id, text) {
    var note = str(text);
    if (!note) return Promise.reject(fail("Type a message first."));
    return Promise.all([ready(), getCurrentUser()]).then(function (res) {
      var user = res[1];
      return res[0].insertNote({ incident_id: id, text: note.slice(0, 5000), author: actorName(user) }).then(function () {
        emit({ source: "local-write", table: "incident_notes", eventType: "INSERT", incidentId: id });
        return true;
      });
    });
  }

  /** Units with availability and last known position (cheap: used by the 3-second map refresh). */
  function getUnitPositions() {
    return ready().then(function (b) { return b.fetchUnits(); }).then(function (rows) {
      return rows.map(function (u) {
        return {
          name: u.name,
          callsign: u.callsign || "",
          unitType: u.unit_type || u.unitType || "rescue",
          available: u.available !== undefined ? !!u.available : true,
          activeIncidentIds: u.active_incident_ids || u.activeIncidentIds || [],
          location: u.location !== undefined ? u.location : mapLocation(u),
        };
      });
    });
  }

  /** Share the logged-in responder's position. loc: { lat, lng, accuracy?, source?: "gps" | "simulated" | "manual" } */
  function updateLocation(loc) {
    var l = loc || {};
    var lat = Number(l.lat);
    var lng = Number(l.lng);
    if (!isFinite(lat) || lat < -90 || lat > 90 || !isFinite(lng) || lng < -180 || lng > 180) {
      return Promise.reject(fail("Invalid GPS position."));
    }
    var clean = {
      lat: lat, lng: lng,
      accuracy: isFinite(Number(l.accuracy)) && l.accuracy !== null && l.accuracy !== undefined ? Number(l.accuracy) : null,
      source: ["gps", "simulated", "manual"].indexOf(l.source) !== -1 ? l.source : "gps",
    };
    return ready().then(function (b) {
      return b.updateLocation(currentUser && currentUser.unitName, clean);
    }).then(function () {
      emit({ source: "location", table: "responder_units", eventType: "UPDATE" });
      return clean;
    });
  }

  /**
   * Link an incident to an evacuation center.
   *   assignEvacCenter(id, 3)                          a chosen center
   *   assignEvacCenter(id, null)                       clear it
   *   assignEvacCenter(id, null, { nearest: true, from: { lat, lng } })  nearest that isn't Full
   * Resolves to { incident, center }.
   */
  function assignEvacCenter(id, centerId, options) {
    var o = options || {};
    var body;
    if (o.nearest) {
      body = { nearest: true };
      if (o.from) { body.from_lat = o.from.lat; body.from_lng = o.from.lng; }
    } else {
      body = { center_id: centerId === undefined || centerId === "" ? null : centerId };
      if (o.allowFull) body.allow_full = true;
    }
    return ready().then(function (b) {
      return b.assignEvacCenter(id, body, defaultActor(null)).then(function (center) {
        emit({ source: "local-write", table: "incidents", eventType: "UPDATE", incidentId: id });
        return b.fetchIncident(id).then(function (inc) {
          return { incident: inc, center: center ? mapCenter(center) : null };
        });
      });
    });
  }

  /** Delete an incident with its notes and timeline. Resolves to true. */
  function deleteIncident(id) {
    return ready().then(function (b) {
      return b.deleteIncident(id).then(function () {
        emit({ source: "local-write", table: "incidents", eventType: "DELETE", incidentId: id });
        return true;
      });
    });
  }

  /** Local mode only: wipe browser data and restore the two sample incidents. */
  function resetLocalData() {
    return ready().then(function (b) {
      return b.reset().then(function () {
        emit({ source: "local-write", table: "*", eventType: "RESET" });
        return true;
      });
    });
  }

  // ---------------------------------------------------------------------------
  // 13. Public API: live updates
  // ---------------------------------------------------------------------------

  /**
   * cb(event) runs after every change:
   *   - this tab's own writes        { source: "local-write", table, eventType, incidentId }
   *   - other tabs (local mode)      { source: "storage", table: "*", eventType: "*" }
   *   - other browsers (server mode) { source: "server", table: "*", eventType: "*", version }
   * One user action can produce several events; re-render from getSnapshot(),
   * ideally debounced (see PCData.debounce). Returns an unsubscribe function.
   */
  function subscribe(cb) {
    if (typeof cb !== "function") throw fail("subscribe(callback) needs a function.");
    listeners.push(cb);
    if (!readyPromise) init();
    return function () {
      listeners = listeners.filter(function (fn) { return fn !== cb; });
    };
  }

  function debounce(fn, ms) {
    var timer = null;
    return function () {
      var args = arguments;
      var self = this;
      clearTimeout(timer);
      timer = setTimeout(function () { fn.apply(self, args); }, ms === undefined ? 120 : ms);
    };
  }

  function getMode() { return status.mode; }
  function getStatus() { return Object.assign({}, status); }

  /** The API address in server mode, or null in local mode. */
  function getApiUrl() { return backend && backend.apiUrl ? backend.apiUrl : null; }

  // ---------------------------------------------------------------------------
  // 14. Export
  // ---------------------------------------------------------------------------

  return Object.freeze({
    // constants
    STATUSES: STATUSES,
    ACTIVE_STATUSES: ACTIVE_STATUSES,
    RESPONDER_FLOW: RESPONDER_FLOW,
    STATUS_LABELS: STATUS_LABELS,
    STATUS_ACTIONS: STATUS_ACTIONS,
    SEVERITY_LEVELS: SEVERITY_LEVELS,
    SEVERITY_LABELS: SEVERITY_LABELS,
    SEVERITY_RANK: SEVERITY_RANK,
    INCIDENT_TYPES: INCIDENT_TYPES,
    INCIDENT_TYPE_LABELS: INCIDENT_TYPE_LABELS,
    VICTIM_CONDITIONS: VICTIM_CONDITIONS,
    VICTIM_CONDITION_LABELS: VICTIM_CONDITION_LABELS,
    RESPONDER_UNITS: RESPONDER_UNITS,
    UNASSIGNED_LABEL: UNASSIGNED_LABEL,
    QUICK_NOTES: QUICK_NOTES,
    DEMO_ACCOUNTS: DEMO_ACCOUNTS,
    ROLE_LABELS: ROLE_LABELS,
    CHANGE_EVENT: CHANGE_EVENT,

    // lifecycle
    init: init,
    login: login,
    logout: logout,
    getCurrentUser: getCurrentUser,
    actorName: actorName,
    getMode: getMode,
    getStatus: getStatus,
    getApiUrl: getApiUrl,
    disconnect: disconnect,

    // reads
    listIncidents: listIncidents,
    listIncidentsForUnit: listIncidentsForUnit,
    listIncoming: listIncoming,
    getIncident: getIncident,
    listUnits: listUnits,
    getSnapshot: getSnapshot,

    // writes
    createIncident: createIncident,
    updateIncidentDetails: updateIncidentDetails,
    updateStatus: updateStatus,
    advanceStatus: advanceStatus,
    assignUnit: assignUnit,
    claimIncident: claimIncident,
    addNote: addNote,
    deleteIncident: deleteIncident,

    // maps
    listEvacuationCenters: listEvacuationCenters,
    getUnitPositions: getUnitPositions,
    reportEmergency: reportEmergency,
    listMyReports: listMyReports,
    addReportNote: addReportNote,
    updateLocation: updateLocation,
    assignEvacCenter: assignEvacCenter,
    distanceKm: distanceKm,
    nearestCenters: nearestCenters,
    EVAC_STATUSES: EVAC_STATUSES,
    resetLocalData: resetLocalData,

    // live updates
    subscribe: subscribe,

    // pure helpers
    filterIncidents: filterIncidents,
    computeUnitAvailability: computeUnitAvailability,
    computeStats: computeStats,
    nextStatus: nextStatus,
    isActiveStatus: isActiveStatus,
    statusLabel: statusLabel,
    severityLabel: severityLabel,
    typeLabel: typeLabel,
    conditionLabel: conditionLabel,
    formatDateTime: formatDateTime,
    formatClock: formatClock,
    timeAgo: timeAgo,
    escapeHtml: escapeHtml,
    debounce: debounce,
  });
});
