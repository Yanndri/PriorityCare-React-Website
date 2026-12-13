/* =============================================================================
 * PriorityCare map helpers (global `PCGeo`): Leaflet maps, markers, OSRM road
 * routes, live GPS tracking and a GPS simulator for desktop testing.
 * Needs Leaflet (window.L, loaded from the CDN in the page) and js/api-client.js.
 *
 *   PCGeo.available()                        → true when Leaflet loaded
 *   PCGeo.createMap(el, options)             → Leaflet map with OpenStreetMap tiles
 *   PCGeo.icons.incident(sev) / unit(u) / center(c) / me() / resident()
 *   PCGeo.route(from, to)                    → Promise<{ coords, distanceKm, durationMin, source }>
 *   PCGeo.formatKm(km) / formatMin(min)
 *   PCGeo.createTracker({ onPosition, onError })   real GPS (watchPosition)
 *   PCGeo.createSimulator({ onPosition, getPath }) fake movement along a route
 *   PCGeo.createPicker(el, latInput, lngInput)     click-to-pick coordinates
 * ===========================================================================*/
(function (root) {
  "use strict";

  var D = root.PCData;
  var esc = D.escapeHtml;

  /** Lapu-Lapu City, Mactan. */
  var DEFAULT_CENTER = [10.3103, 123.9494];
  var OSRM_URL = "https://router.project-osrm.org/route/v1/driving/";

  function available() { return !!(root.L && root.L.map); }

  // ---------------------------------------------------------------------------
  // Map + icons
  // ---------------------------------------------------------------------------

  function createMap(el, options) {
    if (!available()) throw new Error("The map library (Leaflet) did not load. Check the internet connection.");
    var o = options || {};
    var map = root.L.map(el, {
      center: o.center || DEFAULT_CENTER,
      zoom: o.zoom || 13,
      zoomControl: true,
      attributionControl: true,
    });
    root.L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors · routes by OSRM',
    }).addTo(map);
    return map;
  }

  function divIcon(html, cls, size, anchor) {
    return root.L.divIcon({
      html: html,
      className: "pc-marker " + cls,
      iconSize: size,
      iconAnchor: anchor || [size[0] / 2, size[1] / 2],
      popupAnchor: [0, -size[1] / 2],
    });
  }

  var icons = {
    incident: function (severity, selected) {
      return divIcon('<span class="pc-marker__dot"></span>', "pc-marker--incident pc-marker--sev-" + esc(severity) +
        (selected ? " is-selected" : ""), [22, 22]);
    },
    unit: function (u, stale) {
      var cls = "pc-marker--unit " + (u.available ? "is-available" : "is-busy") + (stale ? " is-stale" : "");
      return divIcon('<span class="pc-marker__label">🚑 ' + esc(u.callsign || u.name) + "</span>", cls, [86, 26], [43, 13]);
    },
    center: function (c, selected) {
      var cls = "pc-marker--center pc-marker--evac-" + esc(String(c.status).toLowerCase().replace(/\s+/g, "-")) + (selected ? " is-selected" : "");
      return divIcon('<span class="pc-marker__box">🏥</span>', cls, [30, 30]);
    },
    resident: function () {
      return divIcon('<span class="pc-marker__pulse"></span><span class="pc-marker__sos">SOS</span>', "pc-marker--resident", [34, 34]);
    },
    me: function () {
      return divIcon('<span class="pc-marker__pulse"></span><span class="pc-marker__me"></span>', "pc-marker--me", [22, 22]);
    },
  };

  function centerPopup(c) {
    var pct = Math.min(100, c.occupancyPercent);
    return '<div class="pc-popup"><strong>' + esc(c.name) + "</strong><br>" +
      '<span class="pc-muted">' + esc(c.address) + "</span><br>" +
      '<span class="pc-evac-status pc-evac-status--' + esc(String(c.status).toLowerCase().replace(/\s+/g, "-")) + '">' + esc(c.status) + "</span> " +
      esc(c.currentOccupancy) + " / " + esc(c.capacity) + " (" + esc(c.availableSlots) + " free)" +
      '<div class="pc-capacity"><span style="width:' + pct + '%"></span></div>' +
      (c.incomingIncidentIds && c.incomingIncidentIds.length ? "Incoming: " + esc(c.incomingIncidentIds.join(", ")) : "") +
      "</div>";
  }

  function isStale(location, maxAgeMs) {
    if (!location || !location.updatedAt) return true;
    return Date.now() - Date.parse(location.updatedAt) > (maxAgeMs || 120000);
  }

  // ---------------------------------------------------------------------------
  // Routing (OSRM public demo server: be gentle → cache + 1 request/second)
  // ---------------------------------------------------------------------------

  var routeCache = {};
  var queue = Promise.resolve();
  var lastRequestAt = 0;

  function roundKey(p) { return p.lat.toFixed(4) + "," + p.lng.toFixed(4); }

  function straightLine(from, to) {
    var km = D.distanceKm(from, to) * 1.3; // roads are rarely straight
    return { coords: [[from.lat, from.lng], [to.lat, to.lng]], distanceKm: km, durationMin: (km / 30) * 60, source: "estimate" };
  }

  /** Road route from → to ({ lat, lng }). Falls back to a straight-line estimate if OSRM can't be reached. */
  function route(from, to) {
    if (!from || !to) return Promise.reject(new Error("Missing start or destination."));
    var key = roundKey(from) + ">" + roundKey(to);
    if (routeCache[key]) return routeCache[key];
    var p = queue.then(function () {
      var wait = Math.max(0, lastRequestAt + 1100 - Date.now());
      return new Promise(function (r) { setTimeout(r, wait); });
    }).then(function () {
      lastRequestAt = Date.now();
      var url = OSRM_URL + from.lng + "," + from.lat + ";" + to.lng + "," + to.lat + "?overview=full&geometries=geojson&alternatives=false&steps=false";
      var ctrl = typeof AbortController === "function" ? new AbortController() : null;
      var timer = ctrl ? setTimeout(function () { ctrl.abort(); }, 8000) : null;
      return root.fetch(url, ctrl ? { signal: ctrl.signal } : undefined).then(function (res) {
        if (timer) clearTimeout(timer);
        if (!res.ok) throw new Error("OSRM " + res.status);
        return res.json();
      }).then(function (data) {
        var r = data && data.routes && data.routes[0];
        if (!r || data.code !== "Ok") throw new Error("No route");
        return {
          coords: r.geometry.coordinates.map(function (c) { return [c[1], c[0]]; }),
          distanceKm: r.distance / 1000,
          durationMin: r.duration / 60,
          source: "osrm",
        };
      });
    }).catch(function () {
      delete routeCache[key]; // try the real route again next time
      return straightLine(from, to);
    });
    queue = p.then(function () {}, function () {});
    routeCache[key] = p;
    return p;
  }

  function formatKm(km) { return km < 1 ? Math.round(km * 1000) + " m" : km.toFixed(km < 10 ? 1 : 0) + " km"; }
  function formatMin(min) {
    if (min < 1) return "< 1 min";
    if (min < 60) return Math.round(min) + " min";
    return Math.floor(min / 60) + " h " + Math.round(min % 60) + " min";
  }

  // ---------------------------------------------------------------------------
  // Real GPS
  // ---------------------------------------------------------------------------

  /** Why live GPS can't work here, or "" when it can. */
  function gpsProblem() {
    if (!root.navigator || !root.navigator.geolocation) return "This browser has no GPS / location support.";
    if (root.isSecureContext === false) {
      return "Live GPS needs HTTPS or http://localhost. Over Wi-Fi (http://192.168…) the browser blocks it, so use “Simulate GPS movement”.";
    }
    return "";
  }

  /** Friendly text for a geolocation error code. */
  function gpsErrorText(err) {
    return err && err.code === 1 ? "Location permission was denied. Allow location for this site in the browser settings."
      : err && err.code === 3 ? "GPS timed out. Move near a window or open sky and try again."
      : "Your position is unavailable right now.";
  }

  /**
   * One high-accuracy fix right now ("Use Current Location").
   * Resolves { lat, lng, accuracy, source: "gps" }; rejects with { message, blocked }.
   * blocked = true when the browser can't give GPS on this connection at all (plain http on a LAN IP).
   */
  function locateOnce(options) {
    var o = options || {};
    return new Promise(function (resolve, reject) {
      var problem = gpsProblem();
      if (problem) { reject({ message: problem, blocked: true }); return; }
      var started = Date.now();
      var finished = false;
      var poll = null;
      function finish(fn, value) {
        if (finished) return;
        finished = true;
        if (poll) clearInterval(poll);
        fn(value);
      }
      root.navigator.geolocation.getCurrentPosition(function (pos) {
        finish(resolve, { lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy, source: "gps" });
      }, function (err) {
        finish(reject, { message: gpsErrorText(err), blocked: err && err.code === 1, code: err && err.code });
      }, { enableHighAccuracy: true, timeout: o.timeout || 15000, maximumAge: 0 });
      // While live tracking is on, some browsers hold the fresh fix back. Accept a
      // tracker fix that arrives now, or (after a few seconds) one from the last 30 s.
      if (o.latest) {
        poll = setInterval(function () {
          var fix = o.latest();
          if (!fix || fix.source !== "gps") return;
          var waited = Date.now() - started;
          if (fix.at >= started || (waited > (o.graceMs || 4000) && Date.now() - fix.at < 30000)) {
            finish(resolve, { lat: fix.lat, lng: fix.lng, accuracy: fix.accuracy, source: "gps" });
          }
        }, 250);
      }
    });
  }

  /** "GPS Locked (±12 m)" style label. */
  function lockLabel(accuracy) {
    return "GPS Locked" + (isFinite(accuracy) && accuracy !== null ? " (±" + Math.max(1, Math.round(accuracy)) + " m)" : "");
  }

  function createTracker(options) {
    var o = options || {};
    var watchId = null;
    function start() {
      var problem = gpsProblem();
      if (problem) { if (o.onError) o.onError(problem); return false; }
      stop();
      watchId = root.navigator.geolocation.watchPosition(function (pos) {
        o.onPosition({ lat: pos.coords.latitude, lng: pos.coords.longitude, accuracy: pos.coords.accuracy, source: "gps" });
      }, function (err) {
        var msg = err.code === 1 ? "Location permission was denied. Allow it in the browser, or use “Simulate GPS movement”."
          : err.code === 3 ? "GPS timed out. Move to open sky, or use “Simulate GPS movement”."
          : "GPS position unavailable. Use “Simulate GPS movement”.";
        if (o.onError) o.onError(msg, err);
      }, { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
      return true;
    }
    function stop() {
      if (watchId !== null) root.navigator.geolocation.clearWatch(watchId);
      watchId = null;
    }
    return { start: start, stop: stop, isRunning: function () { return watchId !== null; } };
  }

  // ---------------------------------------------------------------------------
  // GPS simulator: moves along the current route (fast-forwarded)
  // ---------------------------------------------------------------------------

  /** Point `meters` along a [[lat,lng],…] path. Returns { point, done }. */
  function walk(path, meters) {
    var left = meters;
    for (var i = 0; i < path.length - 1; i++) {
      var a = { lat: path[i][0], lng: path[i][1] };
      var b = { lat: path[i + 1][0], lng: path[i + 1][1] };
      var seg = D.distanceKm(a, b) * 1000;
      if (left <= seg && seg > 0) {
        var t = left / seg;
        return { point: { lat: a.lat + (b.lat - a.lat) * t, lng: a.lng + (b.lng - a.lng) * t }, done: false };
      }
      left -= seg;
    }
    var last = path[path.length - 1];
    return { point: { lat: last[0], lng: last[1] }, done: true };
  }

  /**
   * options: { onPosition(pos), getPath() → [[lat,lng],…] | null, onArrive(), metersPerTick = 80, tickMs = 1000 }
   * The path is re-read when it changes (e.g. new route after a status change).
   */
  function createSimulator(options) {
    var o = options || {};
    var timer = null;
    var path = null;
    var travelled = 0;
    function samePath(a, b) {
      return a && b && a.length === b.length && a[0][0] === b[0][0] && a[a.length - 1][0] === b[b.length - 1][0];
    }
    function tick() {
      var next = o.getPath ? o.getPath() : null;
      if (!next || next.length < 2) return;
      if (!samePath(next, path)) { path = next; travelled = 0; }
      travelled += o.metersPerTick || 80;
      var step = walk(path, travelled);
      o.onPosition({ lat: step.point.lat, lng: step.point.lng, accuracy: 5, source: "simulated" });
      if (step.done) {
        stop();
        if (o.onArrive) o.onArrive();
      }
    }
    function start() { stop(); path = null; timer = setInterval(tick, o.tickMs || 1000); tick(); }
    function stop() { if (timer) clearInterval(timer); timer = null; }
    return { start: start, stop: stop, isRunning: function () { return timer !== null; } };
  }

  // ---------------------------------------------------------------------------
  // Click-to-pick coordinates (create / edit incident form)
  // ---------------------------------------------------------------------------

  function createPicker(el, latInput, lngInput) {
    var map = createMap(el, { zoom: 12 });
    var marker = null;
    function place(lat, lng, pan) {
      var ll = [lat, lng];
      if (!marker) marker = root.L.marker(ll, { draggable: true, icon: icons.incident("critical", true), title: "Incident location" }).addTo(map).on("dragend", function () {
        var p = marker.getLatLng();
        latInput.value = p.lat.toFixed(6);
        lngInput.value = p.lng.toFixed(6);
      });
      else marker.setLatLng(ll);
      if (pan) map.setView(ll, Math.max(map.getZoom(), 15));
    }
    map.on("click", function (e) {
      latInput.value = e.latlng.lat.toFixed(6);
      lngInput.value = e.latlng.lng.toFixed(6);
      place(e.latlng.lat, e.latlng.lng, false);
      latInput.dispatchEvent(new Event("change", { bubbles: true }));
    });
    function syncFromInputs() {
      var lat = parseFloat(latInput.value);
      var lng = parseFloat(lngInput.value);
      if (isFinite(lat) && isFinite(lng) && Math.abs(lat) <= 90 && Math.abs(lng) <= 180) place(lat, lng, true);
      else if (marker) { map.removeLayer(marker); marker = null; }
    }
    latInput.addEventListener("input", syncFromInputs);
    lngInput.addEventListener("input", syncFromInputs);
    return {
      map: map,
      /** Call after the dialog opens (Leaflet needs the real size). */
      refresh: function () {
        setTimeout(function () {
          map.invalidateSize();
          var lat = parseFloat(latInput.value);
          var lng = parseFloat(lngInput.value);
          if (isFinite(lat) && isFinite(lng)) place(lat, lng, true);
          else {
            if (marker) { map.removeLayer(marker); marker = null; }
            map.setView(DEFAULT_CENTER, 12);
          }
        }, 60);
      },
    };
  }

  root.PCGeo = {
    DEFAULT_CENTER: DEFAULT_CENTER,
    available: available,
    createMap: createMap,
    icons: icons,
    centerPopup: centerPopup,
    isStale: isStale,
    route: route,
    straightLine: straightLine,
    formatKm: formatKm,
    formatMin: formatMin,
    gpsProblem: gpsProblem,
    gpsErrorText: gpsErrorText,
    locateOnce: locateOnce,
    lockLabel: lockLabel,
    createTracker: createTracker,
    createSimulator: createSimulator,
    walk: walk,
    createPicker: createPicker,
  };
})(window);
