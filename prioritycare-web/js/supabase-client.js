/* =============================================================================
 * PriorityCare data layer: Supabase + automatic localStorage fallback
 * =============================================================================
 * Plain script, no build tools. Load it with a normal <script> tag (works even
 * when the page is opened straight from disk via file://):
 *
 *   <script>
 *     // Optional. Leave out (or leave empty) to run on localStorage.
 *     window.PRIORITYCARE_CONFIG = {
 *       supabaseUrl: "https://YOUR-PROJECT.supabase.co",
 *       supabaseAnonKey: "YOUR-ANON-KEY",
 *     };
 *   </script>
 *   <script src="js/supabase-client.js"></script>
 *   <script>
 *     PCData.init().then(({ mode }) => console.log("Data mode:", mode));
 *   </script>
 *
 * Everything is exposed on the global `PCData` object. Every data function is
 * async and returns plain objects in camelCase (see "Incident shape" below),
 * whichever backend is active.
 *
 * Backends
 *   "supabase"  when a URL + anon key are configured and the database answers.
 *               supabase-js v2 is loaded from the jsDelivr CDN on demand.
 *   "local"     otherwise (no config, offline, CDN blocked, schema missing).
 *               Data lives in localStorage and mirrors the SQL tables, so the
 *               app works immediately and behaves the same way.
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

  /** Edit these two values, or set window.PRIORITYCARE_CONFIG before this script. */
  var SUPABASE_URL = "";
  var SUPABASE_ANON_KEY = "";

  var DEFAULT_CONFIG = {
    supabaseUrl: SUPABASE_URL,
    supabaseAnonKey: SUPABASE_ANON_KEY,
    supabaseJsUrl: "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.120.0/dist/umd/supabase.js",
    storageKey: "prioritycare_web_db_v1",
    forceLocal: false, // true = always use localStorage, even if Supabase is configured
    connectTimeoutMs: 8000,
  };

  function readConfig(overrides) {
    var fromWindow = (root && root.PRIORITYCARE_CONFIG) || {};
    var cfg = Object.assign({}, DEFAULT_CONFIG, fromWindow, overrides || {});
    cfg.supabaseUrl = String(cfg.supabaseUrl || "").trim().replace(/\/+$/, "");
    cfg.supabaseAnonKey = String(cfg.supabaseAnonKey || "").trim();
    return cfg;
  }

  function isConfigured(cfg) {
    return /^https?:\/\/.+/.test(cfg.supabaseUrl) && cfg.supabaseAnonKey.length > 20 &&
      cfg.supabaseUrl.indexOf("YOUR-PROJECT") === -1 && cfg.supabaseAnonKey.indexOf("YOUR-") === -1;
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

  var DEFAULTS = freeze({ severity: "medium", type: "other", victimCondition: "unknown" });

  // Supabase seed units (also used by the local seed).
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
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      latestNote: notes.length ? notes[notes.length - 1].text : "",
      notes: notes,
      timeline: timeline,
    };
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
      var db = { version: 1, seq: 100, responder_units: [], incidents: [], incident_notes: [], status_timeline: [] };
      db.responder_units = SEED_UNITS.map(function (u) { return Object.assign({ created_at: t }, u); });
      insertRow(db, {
        id: "INC-101", title: "Flash flood stranded family", location: "Sitio Riverside, Zone 2",
        severity: "critical", status: "assigned", type: "flood", victim_count: 4, victim_condition: "trapped",
        latitude: 10.301, longitude: 123.906, reporter: "Barangay hotline", assigned_unit: "Unit Alpha",
        last_changed_by: "Admin Dispatcher", last_change_reason: "Assigned to Unit Alpha",
      });
      insertRow(db, {
        id: "INC-102", title: "Fallen tree blocking road", location: "Main Highway Km 4",
        severity: "medium", status: "en_route", type: "road_obstruction", victim_count: 0,
        victim_condition: "unknown", latitude: 10.332, longitude: 123.929, reporter: "Passing motorist",
        assigned_unit: "Unit Bravo", last_changed_by: "Admin Dispatcher", last_change_reason: "Assigned to Unit Bravo",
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
          if (isValidDb(parsed)) return parsed;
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
    };
  }

  // ---------------------------------------------------------------------------
  // 9. Supabase backend
  // ---------------------------------------------------------------------------

  function loadSupabaseJs(cfg) {
    if (root.supabase && typeof root.supabase.createClient === "function") return Promise.resolve(root.supabase);
    if (!root.document) return Promise.reject(fail("supabase-js is not available outside a browser."));
    return new Promise(function (resolve, reject) {
      var s = root.document.createElement("script");
      s.src = cfg.supabaseJsUrl;
      s.async = true;
      s.onload = function () {
        if (root.supabase && typeof root.supabase.createClient === "function") resolve(root.supabase);
        else reject(fail("supabase-js loaded but createClient is missing."));
      };
      s.onerror = function () { reject(fail("Could not load supabase-js from " + cfg.supabaseJsUrl + " (offline?).")); };
      root.document.head.appendChild(s);
    });
  }

  function withTimeout(promise, ms, message) {
    return new Promise(function (resolve, reject) {
      var timer = setTimeout(function () { reject(fail(message)); }, ms);
      promise.then(
        function (v) { clearTimeout(timer); resolve(v); },
        function (e) { clearTimeout(timer); reject(e); }
      );
    });
  }

  function check(result, action) {
    if (result && result.error) {
      throw fail(action + " failed: " + (result.error.message || "database error"), result.error);
    }
    return result ? result.data : null;
  }

  var INCIDENT_SELECT = "*, incident_notes(*), status_timeline(*)";

  function createSupabaseBackend(client) {
    function toIncident(row) { return mapIncident(row, row.incident_notes, row.status_timeline); }

    return {
      mode: "supabase",
      client: client,

      probe: function () {
        return client.from("responder_units").select("name").limit(1).then(function (r) {
          return check(r, "Connecting to Supabase");
        });
      },

      fetchAll: function () {
        return Promise.all([
          client.from("incidents").select(INCIDENT_SELECT).order("created_at", { ascending: false }),
          client.from("responder_units").select("*").order("name"),
        ]).then(function (res) {
          var rows = check(res[0], "Loading incidents") || [];
          var units = check(res[1], "Loading units") || [];
          return { incidents: rows.map(toIncident), units: units };
        });
      },

      fetchIncident: function (id) {
        return client.from("incidents").select(INCIDENT_SELECT).eq("id", id).maybeSingle().then(function (r) {
          var row = check(r, "Loading incident " + id);
          return row ? toIncident(row) : null;
        });
      },

      insertIncident: function (row) {
        return client.from("incidents").insert(row).select("id").single().then(function (r) {
          return check(r, "Creating incident").id;
        });
      },

      updateIncident: function (id, patch) {
        return client.from("incidents").update(patch).eq("id", id).select("id").then(function (r) {
          var rows = check(r, "Updating incident " + id);
          if (!rows || rows.length === 0) throw fail("Incident " + id + " not found.");
        });
      },

      deleteIncident: function (id) {
        return client.from("incidents").delete().eq("id", id).select("id").then(function (r) {
          var rows = check(r, "Deleting incident " + id);
          if (!rows || rows.length === 0) throw fail("Incident " + id + " not found.");
        });
      },

      insertNote: function (row) {
        return client.from("incident_notes").insert(row).then(function (r) { check(r, "Adding note"); });
      },

      /** Supabase Realtime: one channel, row changes on every table. */
      subscribe: function (cb) {
        var channel = client.channel("prioritycare-live-" + uuid().slice(0, 8));
        ["incidents", "incident_notes", "status_timeline", "responder_units"].forEach(function (table) {
          channel.on("postgres_changes", { event: "*", schema: "public", table: table }, function (payload) {
            cb({
              source: "supabase",
              table: table,
              eventType: payload.eventType,
              record: payload.new || null,
              old: payload.old || null,
            });
          });
        });
        channel.subscribe(function (status) {
          if (status === "CHANNEL_ERROR" || status === "TIMED_OUT") {
            if (root.console) root.console.warn("[PCData] Realtime " + status + ". Is Realtime enabled for these tables?");
          }
        });
        return function () { client.removeChannel(channel); };
      },

      reset: function () { return Promise.reject(fail("resetLocalData() only works in local mode.")); },
    };
  }

  // ---------------------------------------------------------------------------
  // 10. Startup
  // ---------------------------------------------------------------------------

  var backend = null;
  var readyPromise = null;
  var status = { mode: "starting", reason: "" };
  var backendUnsubs = [];

  function useLocal(cfg, reason) {
    backend = createLocalBackend(cfg);
    status = { mode: "local", reason: reason };
    return status;
  }

  /**
   * Pick a backend. Safe to call many times; the first call wins.
   * options: same keys as window.PRIORITYCARE_CONFIG.
   * Resolves to { mode: "supabase" | "local", reason }.
   */
  function init(options) {
    if (readyPromise) return readyPromise;
    var cfg = readConfig(options);

    if (cfg.forceLocal) {
      readyPromise = Promise.resolve(useLocal(cfg, "forceLocal is on."));
    } else if (!isConfigured(cfg)) {
      readyPromise = Promise.resolve(useLocal(cfg, "No Supabase URL / anon key configured."));
    } else {
      readyPromise = withTimeout(
        loadSupabaseJs(cfg).then(function (lib) {
          var sb = createSupabaseBackend(lib.createClient(cfg.supabaseUrl, cfg.supabaseAnonKey));
          return sb.probe().then(function () { return sb; });
        }),
        cfg.connectTimeoutMs,
        "Supabase did not answer within " + cfg.connectTimeoutMs + " ms."
      ).then(
        function (sb) {
          backend = sb;
          status = { mode: "supabase", reason: "Connected to " + cfg.supabaseUrl };
          return status;
        },
        function (err) {
          if (root.console) root.console.warn("[PCData] Falling back to localStorage:", err.message);
          return useLocal(cfg, "Supabase unavailable: " + err.message);
        }
      );
    }

    return readyPromise.then(function (s) {
      // Attach the backend's cross-tab / realtime feed to our listeners once.
      backendUnsubs.push(backend.subscribe(function (evt) { emit(evt); }));
      return Object.assign({}, s);
    });
  }

  function ready() {
    return (readyPromise ? readyPromise : init()).then(function () { return backend; });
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
    var actor = str(o.actor) || "Admin Dispatcher";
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
        var actor = str(o.actor) || inc.assignedUnit || "Admin Dispatcher";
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
              last_changed_by: str(o.actor) || "Admin Dispatcher",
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
        var author = str(options && options.author) || inc.assignedUnit || "Admin Dispatcher";
        return b.insertNote({ incident_id: id, text: note, author: author })
          .then(function () { return done(b, id, "UPDATE"); });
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
   *   - other devices (Supabase)     { source: "supabase", table, eventType, record, old }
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

  /** Supabase client (null in local mode), for anything not covered here. */
  function getSupabaseClient() { return backend && backend.client ? backend.client : null; }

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
    CHANGE_EVENT: CHANGE_EVENT,

    // lifecycle
    init: init,
    getMode: getMode,
    getStatus: getStatus,
    getSupabaseClient: getSupabaseClient,

    // reads
    listIncidents: listIncidents,
    listIncidentsForUnit: listIncidentsForUnit,
    getIncident: getIncident,
    listUnits: listUnits,
    getSnapshot: getSnapshot,

    // writes
    createIncident: createIncident,
    updateIncidentDetails: updateIncidentDetails,
    updateStatus: updateStatus,
    advanceStatus: advanceStatus,
    assignUnit: assignUnit,
    addNote: addNote,
    deleteIncident: deleteIncident,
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
