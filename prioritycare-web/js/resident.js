/* =============================================================================
 * PriorityCare · Resident emergency portal (resident.html)
 * Needs js/api-client.js (PCData), js/app.js (PCApp) and js/geo.js (PCGeo, Leaflet).
 *
 *  - SOS form: location from live GPS (or a simulated location for indoor
 *    testing), adjustable by tapping the map / dragging the pin; type,
 *    severity, people, condition, details → PCData.reportEmergency().
 *  - Live rescue tracker for the open report: my pin, the assigned unit's live
 *    marker, a road route unit → me with distance + ETA (dashed straight line
 *    if the routing server is unreachable), status steps, notes, timeline.
 *    Refreshes every 4 seconds while a report is open.
 * ===========================================================================*/
(function () {
  "use strict";

  var D = window.PCData;
  var A = window.PCApp;
  var G = window.PCGeo;
  var $ = A.$;
  var esc = A.esc;
  var L = null;

  var POLL_MS = 4000;
  var REROUTE_METERS = 100;
  var REROUTE_MS = 60000;
  var STEPS = ["pending"].concat(D.RESPONDER_FLOW);
  var TYPE_ICONS = { flood: "🌊", fire: "🔥", earthquake: "🌐", landslide: "⛰️", typhoon: "🌀", road_obstruction: "🚧",
    medical: "🩺", structural_collapse: "🏚️", other: "❗" };
  var STATUS_TEXT = {
    pending: ["Report received", "Dispatch has your location and is assigning a rescue unit."],
    assigned: ["Rescuer assigned", "{unit} has been assigned to you and is getting ready."],
    en_route: ["Rescuers on the way", "{unit} is driving to your location. Stay where you are if it is safe."],
    on_scene: ["Rescuers have arrived", "{unit} is at your location. Make yourself visible and follow their instructions."],
    rescue_in_progress: ["Rescue in progress", "{unit} is helping you now. Follow the rescuers' instructions."],
    resolved: ["Rescue completed", "This emergency is closed. Stay safe."],
  };

  var state = {
    user: null,
    reports: [],
    selectedId: null,
    showForm: false,
    pin: null,            // { lat, lng, source: "gps" | "simulated" | "pinned" }
    pinnedByHand: false,
  };

  // ---------------------------------------------------------------------------
  // SOS form: location picker
  // ---------------------------------------------------------------------------

  var reportMap = null;
  var reportMarker = null;
  var tracker = null;
  var lastFix = null;   // newest live GPS fix, even while the pin is placed by hand

  function initReportMap() {
    if (!G.available()) {
      $("#report-map").innerHTML = '<div class="pc-map__fallback">The map could not load. Your GPS location is still sent with the report.</div>';
      return;
    }
    L = window.L;
    reportMap = G.createMap($("#report-map"), { zoom: 15 });
    reportMap.on("click", function (e) {
      state.pinnedByHand = true;
      setPin(e.latlng.lat, e.latlng.lng, "pinned");
    });
  }

  function setPin(lat, lng, source, accuracy, zoom) {
    state.pin = { lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)), source: source,
      accuracy: isFinite(accuracy) && accuracy !== null ? accuracy : null };
    $("#sos-lat").value = state.pin.lat;
    $("#sos-lng").value = state.pin.lng;
    if (reportMap) {
      var ll = [state.pin.lat, state.pin.lng];
      if (!reportMarker) {
        reportMarker = L.marker(ll, { draggable: true, icon: G.icons.resident(), title: "Your location" }).addTo(reportMap)
          .on("dragend", function () {
            var p = reportMarker.getLatLng();
            state.pinnedByHand = true;
            setPin(p.lat, p.lng, "pinned");
          });
      } else {
        reportMarker.setLatLng(ll);
      }
      if (zoom) reportMap.setView(ll, zoom);
      else if (source !== "pinned") reportMap.setView(ll, Math.max(reportMap.getZoom(), 16));
    }
    renderLocLine();
  }

  function renderLocLine() {
    var line = $("#loc-line");
    var p = state.pin;
    var live = tracker && tracker.isRunning();
    line.className = "pc-gps-line " + (!p ? "is-off" : p.source === "gps" ? "is-live" : p.source === "simulated" ? "is-sim" : "is-live");
    var label = !p ? (live ? "Finding your location…" : "No location yet. Tap “Use Current Location” or tap the map.")
      : p.source === "gps" ? G.lockLabel(p.accuracy) + (live ? " · live" : "") : p.source === "simulated" ? "Simulated location (testing)" : "Pinned on the map";
    line.innerHTML = '<span class="pc-dot"></span><span data-testid="loc-state">' + esc(label) + "</span>" +
      (p ? '<span class="pc-mono" data-testid="loc-coords">' + esc(p.lat.toFixed(5) + ", " + p.lng.toFixed(5)) + "</span>" : "");
  }

  function showLocBanner(text) {
    var b = $("#loc-banner");
    b.hidden = !text;
    b.textContent = text ? "⚠️ " + text : "";
  }

  function startGps(userAsked) {
    var problem = G.gpsProblem();
    if (problem) {
      showLocBanner(problem.replace("“Simulate GPS movement”", "“Simulate location”") + " You can also tap the map to pin where you are.");
      if (userAsked) A.toast("GPS is not available on this connection. Tap the map or simulate a location.", "warning");
      renderLocLine();
      return;
    }
    if (!tracker) {
      tracker = G.createTracker({
        onPosition: function (pos) {
          lastFix = { lat: pos.lat, lng: pos.lng, accuracy: pos.accuracy, source: "gps", at: Date.now() };
          if (state.pinnedByHand) return; // the resident moved the pin: keep their choice
          showLocBanner("");
          setPin(pos.lat, pos.lng, "gps", pos.accuracy);
        },
        onError: function (msg) {
          tracker.stop();
          showLocBanner(msg.replace("“Simulate GPS movement”", "“Simulate location”") + " You can also tap the map to pin where you are.");
          renderLocLine();
        },
      });
    }
    state.pinnedByHand = false;
    tracker.start();
    renderLocLine();
  }

  /** "Use Current Location": one precise fix now, pin + center the map, then keep following GPS. */
  function useCurrentLocation() {
    var btn = $("#locate-btn");
    if (btn.disabled) return;
    btn.disabled = true;
    btn.classList.add("is-busy");
    btn.textContent = "⏳ Finding you…";
    var line = $("#loc-line");
    line.className = "pc-gps-line is-off";
    line.innerHTML = '<span class="pc-dot"></span><span data-testid="loc-state">Getting a precise GPS fix…</span>';
    G.locateOnce({ latest: function () { return lastFix; } }).then(function (pos) {
      state.pinnedByHand = false;
      showLocBanner("");
      setPin(pos.lat, pos.lng, "gps", pos.accuracy, 17);
      A.toast(G.lockLabel(pos.accuracy) + ". Your pin is on the map.", "success");
      startGps(false); // keep it fresh while the form is open
    }).catch(function (err) {
      var text = err.blocked && G.gpsProblem()
        ? "This browser blocks GPS on this connection (http). Tap the map to pin where you are, or use Simulate location."
        : err.message + " Tap the map to pin where you are instead.";
      showLocBanner(text);
      A.toast(text, "warning", { timeout: 8000 });
      renderLocLine();
    }).then(function () {
      btn.disabled = false;
      btn.classList.remove("is-busy");
      btn.textContent = "📍 Use Current Location";
    });
  }

  function simulateLocation() {
    if (tracker) tracker.stop();
    state.pinnedByHand = true;
    // A random spot in Lapu-Lapu City, so testing indoors still gives a realistic map.
    var c = G.DEFAULT_CENTER;
    setPin(c[0] + (Math.random() - 0.5) * 0.02, c[1] + (Math.random() - 0.5) * 0.02, "simulated");
    showLocBanner("");
    A.toast("Simulated location set. Drag the pin to adjust.", "info");
  }

  // ---------------------------------------------------------------------------
  // SOS form: fields + submit
  // ---------------------------------------------------------------------------

  function chip(name, value, label, checked) {
    var id = name + "-" + value;
    return '<label class="pc-choice-chip" for="' + esc(id) + '"><input type="radio" id="' + esc(id) + '" name="' + esc(name) +
      '" value="' + esc(value) + '"' + (checked ? " checked" : "") + "><span>" + label + "</span></label>";
  }

  function buildForm() {
    $("#type-chips").innerHTML = D.INCIDENT_TYPES.map(function (t) {
      return chip("type", t, esc(TYPE_ICONS[t] || "") + " " + esc(D.typeLabel(t)), t === "flood");
    }).join("");
    $("#severity-chips").innerHTML = D.SEVERITY_LEVELS.map(function (s) {
      return chip("severity", s, esc(D.severityLabel(s)), s === "high");
    }).join("");
    $("#severity-chips").setAttribute("data-sev", "");
    $("#sos-condition").innerHTML = D.VICTIM_CONDITIONS.map(function (c) {
      return '<option value="' + esc(c) + '">' + esc(D.conditionLabel(c)) + "</option>";
    }).join("");
    A.$$("[data-step]").forEach(function (b) {
      b.addEventListener("click", function () {
        var box = $("#sos-victims");
        box.value = Math.max(0, (parseInt(box.value, 10) || 0) + Number(b.getAttribute("data-step")));
      });
    });
    $("#locate-btn").addEventListener("click", useCurrentLocation);
    $("#simulate-btn").addEventListener("click", simulateLocation);
    $("#sos-form").addEventListener("submit", submitReport);
    $("#sos-cancel").addEventListener("click", function () { state.showForm = false; render(); });
    $("#new-report-btn").addEventListener("click", function () {
      state.showForm = true;
      render();
      if (!state.pin) startGps(false);
      if (reportMap) setTimeout(function () { reportMap.invalidateSize(); }, 60);
      $("#sos-panel").scrollIntoView({ behavior: "smooth" });
    });
  }

  function radioValue(name) {
    var el = document.querySelector('input[name="' + name + '"]:checked');
    return el ? el.value : "";
  }

  function submitReport(e) {
    e.preventDefault();
    if (!state.pin) {
      A.toast("We need your location: allow GPS, tap the map, or use Simulate location.", "error");
      return;
    }
    var data = {
      lat: state.pin.lat, lng: state.pin.lng,
      type: radioValue("type"), severity: radioValue("severity"),
      victimCount: $("#sos-victims").value, victimCondition: $("#sos-condition").value,
      details: $("#sos-details").value, location: $("#sos-location").value,
    };
    A.withButton($("#sos-submit"), function () {
      return D.reportEmergency(data).then(function (report) {
        A.toast("SOS sent as " + report.id + ". Dispatch has your location.", "success", { timeout: 6000 });
        if (navigator.vibrate) navigator.vibrate([150, 80, 150]);
        $("#sos-details").value = "";
        $("#sos-location").value = "";
        if (tracker) tracker.stop();
        state.showForm = false;
        state.selectedId = report.id;
        return refresh();
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Tracker
  // ---------------------------------------------------------------------------

  var trackMap = null;
  var layers = {};
  var trackRoute = { key: "", from: null, at: 0, data: null, kind: "" };
  var fittedFor = "";

  function openReports() { return state.reports.filter(function (r) { return r.status !== "resolved"; }); }
  function current() { return openReports().filter(function (r) { return r.id === state.selectedId; })[0] || openReports()[0] || null; }

  function initTrackMap() {
    if (!G.available()) {
      $("#track-map").innerHTML = '<div class="pc-map__fallback">The map could not load. Status and notes below still update live.</div>';
      return;
    }
    L = window.L;
    trackMap = G.createMap($("#track-map"), { zoom: 14 });
    ["route", "evac", "me", "unit"].forEach(function (k) { layers[k] = L.layerGroup().addTo(trackMap); });
    $("#track-legend").innerHTML =
      '<span class="pc-map-legend__item">🆘 You</span>' +
      '<span class="pc-map-legend__item">🚑 Your rescuer (live)</span>' +
      '<span class="pc-map-legend__item"><span class="pc-map-legend__line pc-map-legend__line--resident"></span>Rescuer → you (dashed = estimate)</span>';
  }

  function unitLocation(r) {
    var loc = r.responder && r.responder.location;
    return loc && !G.isStale(loc, 10 * 60000) ? loc : null;
  }

  function drawTracker(r) {
    if (!trackMap) return;
    var me = r.coordinates;
    layers.me.clearLayers();
    layers.unit.clearLayers();
    layers.evac.clearLayers();
    if (me) {
      L.marker([me.lat, me.lng], { icon: G.icons.resident(), title: "You", zIndexOffset: 1000 })
        .bindPopup('<div class="pc-popup"><strong>Your reported location</strong><br>' + esc(r.location) + "</div>").addTo(layers.me);
    }
    var loc = unitLocation(r);
    if (loc) {
      L.marker([loc.lat, loc.lng], {
        icon: G.icons.unit({ name: r.responder.unit, callsign: r.responder.callsign, available: false }, false),
        title: r.responder.unit, zIndexOffset: 2000,
      }).bindPopup('<div class="pc-popup"><strong>' + esc(r.responder.unit) + "</strong><br>Last GPS fix " + esc(D.timeAgo(loc.updatedAt)) + "</div>")
        .addTo(layers.unit);
    }
    if (r.evacCenter && ["on_scene", "rescue_in_progress"].indexOf(r.status) !== -1) {
      L.marker([r.evacCenter.lat, r.evacCenter.lng], { icon: G.icons.center(r.evacCenter, true), title: r.evacCenter.name })
        .bindPopup('<div class="pc-popup"><strong>🏥 ' + esc(r.evacCenter.name) + "</strong><br>" + esc(r.evacCenter.address) + "</div>")
        .addTo(layers.evac);
    }
    planRoute(r, loc);
  }

  /** Approach: unit → me while Assigned / En Route. Evacuation: me → center while On Scene / Rescue. */
  function planRoute(r, loc) {
    var me = r.coordinates;
    var from = null, to = null, kind = "";
    if (me && loc && ["assigned", "en_route"].indexOf(r.status) !== -1) { from = loc; to = me; kind = "approach"; }
    else if (me && r.evacCenter && ["on_scene", "rescue_in_progress"].indexOf(r.status) !== -1) { from = me; to = r.evacCenter; kind = "evac"; }
    if (!from) {
      trackRoute = { key: "", from: null, at: 0, data: null, kind: "" };
      if (trackMap) layers.route.clearLayers();
      fit(r, null);
      return;
    }
    var key = r.id + ":" + kind + ":" + to.lat + "," + to.lng;
    var moved = trackRoute.from ? D.distanceKm(trackRoute.from, from) * 1000 : Infinity;
    if (trackRoute.key === key && moved < REROUTE_METERS && Date.now() - trackRoute.at < REROUTE_MS) return;
    var f = { lat: from.lat, lng: from.lng };
    var isNew = trackRoute.key !== key;
    trackRoute = { key: key, from: f, at: Date.now(), data: isNew ? G.straightLine(f, to) : trackRoute.data, kind: kind };
    drawRoute(kind);
    G.route(f, to).then(function (res) {
      if (trackRoute.key !== key || trackRoute.from !== f) return;
      trackRoute.data = res;
      drawRoute(kind);
      renderBanner(current());
    });
  }

  function drawRoute(kind) {
    if (!trackMap) return;
    layers.route.clearLayers();
    var d = trackRoute.data;
    if (!d) return;
    var road = d.source === "osrm";
    L.polyline(d.coords, { color: "#ffffff", weight: 11, opacity: 0.9, interactive: false }).addTo(layers.route);
    L.polyline(d.coords, {
      color: kind === "evac" ? "#16a34a" : "#2563eb", weight: 7, opacity: 0.95, dashArray: road ? null : "10 12", lineCap: "round",
      className: "pc-route-line pc-route-line--track" + (road ? "" : " is-estimate"),
    }).addTo(layers.route);
    fit(current(), d);
  }

  function fit(r, d) {
    if (!trackMap || !r || !r.coordinates) return;
    var key = r.id + ":" + (d ? trackRoute.kind : "pin");
    if (fittedFor === key) return;
    fittedFor = key;
    var pts = [[r.coordinates.lat, r.coordinates.lng]];
    if (d) d.coords.forEach(function (c) { pts.push(c); });
    var loc = unitLocation(r);
    if (loc) pts.push([loc.lat, loc.lng]);
    if (pts.length === 1) trackMap.setView(pts[0], 16);
    else trackMap.fitBounds(L.latLngBounds(pts).pad(0.2), { maxZoom: 16 });
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  function render() {
    var open = openReports();
    var r = current();
    var tracking = !!r && !state.showForm;
    $("#tracker").hidden = !r || state.showForm;
    $("#sos-panel").hidden = tracking;
    $("#sos-cancel").hidden = !r;
    renderHistory();
    if (!r) return;
    state.selectedId = r.id;
    $("#report-tabs").innerHTML = open.length > 1 ? open.map(function (x) {
      return '<button type="button" class="pc-btn pc-btn--sm' + (x.id === r.id ? " is-on" : "") + '" data-report="' + esc(x.id) + '">' + esc(x.id) + "</button>";
    }).join("") : '<span class="pc-incident-row__id">' + esc(r.id) + "</span>";
    if (state.showForm) return;
    renderStatus(r);
    renderBanner(r);
    $("#track-steps").innerHTML = A.stepper(r.status, { steps: STEPS });
    renderResponder(r);
    $("#report-notes").innerHTML = A.notesList(r.notes);
    $("#report-timeline").innerHTML = A.timelineList(r.timeline);
    if (trackMap) setTimeout(function () { trackMap.invalidateSize(); }, 0);
    drawTracker(r);
  }

  function renderStatus(r) {
    var t = STATUS_TEXT[r.status] || [D.statusLabel(r.status), ""];
    var unit = r.responder ? r.responder.unit : "A rescue unit";
    $("#rescue-status").innerHTML = '<div class="pc-rescue-status pc-rescue-status--' + esc(r.status) + '" data-testid="rescue-status">' +
      '<div class="pc-rescue-status__title">' + esc(t[0]) + "</div>" +
      '<div class="pc-rescue-status__text">' + esc(t[1].replace("{unit}", unit)) + "</div>" +
      '<div class="pc-row">' + A.statusBadge(r.status) + A.severityBadge(r.severity) + A.typeBadge(r.type) + "</div></div>";
  }

  function renderBanner(r) {
    var box = $("#track-banner");
    if (!r) { box.innerHTML = ""; return; }
    var loc = unitLocation(r);
    var d = trackRoute.data;
    if (trackRoute.kind === "approach" && d) {
      var straight = D.distanceKm(loc || trackRoute.from, r.coordinates) * 1000;
      box.innerHTML = '<div class="pc-nav-banner pc-nav-banner--resident">' +
        '<div class="pc-nav-banner__label">🚑 ' + esc(r.responder.unit) + " → you</div>" +
        '<div class="pc-nav-banner__dest">' + esc(D.statusLabel(r.status)) + "</div>" +
        '<div class="pc-nav-banner__stats"><div><span>Distance</span><b data-testid="track-distance">' + esc(G.formatKm(d.distanceKm)) + "</b></div>" +
        '<div><span>ETA</span><b data-testid="track-eta">' + esc(G.formatMin(d.durationMin)) + "</b></div></div>" +
        '<div class="pc-nav-banner__note" data-testid="track-note">' + (d.source === "osrm" ? "By road. " : "Straight-line estimate (routing server unreachable). ") +
        "Straight-line distance " + esc(straight < 1000 ? Math.round(straight) + " m" : (straight / 1000).toFixed(2) + " km") + ".</div></div>";
      return;
    }
    if (trackRoute.kind === "evac" && d) {
      box.innerHTML = '<div class="pc-nav-banner pc-nav-banner--evac"><div class="pc-nav-banner__label">🏥 Evacuation destination</div>' +
        '<div class="pc-nav-banner__dest">' + esc(r.evacCenter.name) + "</div>" +
        '<div class="pc-nav-banner__stats"><div><span>Distance</span><b data-testid="track-distance">' + esc(G.formatKm(d.distanceKm)) + "</b></div>" +
        '<div><span>Drive</span><b data-testid="track-eta">' + esc(G.formatMin(d.durationMin)) + "</b></div></div></div>";
      return;
    }
    var msg = r.status === "pending" ? "Waiting for dispatch to assign a rescuer. Your location is on their map."
      : ["assigned", "en_route"].indexOf(r.status) !== -1 ? "Waiting for the rescuer's live location…"
      : r.status === "resolved" ? "Rescue completed." : "Rescuers are with you.";
    box.innerHTML = '<div class="pc-nav-banner pc-nav-banner--idle" data-testid="track-waiting">' + esc(msg) + "</div>";
  }

  function renderResponder(r) {
    var box = $("#responder-card");
    if (!r.responder) { box.innerHTML = ""; return; }
    var loc = r.responder.location;
    box.innerHTML = '<div class="pc-responder-card"><span class="pc-responder-card__icon">🚑</span><div>' +
      '<div class="pc-responder-card__name" data-testid="responder-name">' + esc(r.responder.unit) + " · " + esc(r.responder.callsign) + "</div>" +
      '<div class="pc-small pc-muted">' + esc(r.responder.unitType === "medical" ? "Medical team" : "Rescue team") +
      (loc ? " · live GPS " + esc(D.timeAgo(loc.updatedAt)) + (loc.source === "simulated" ? " (simulated)" : "") : " · location not shared yet") +
      "</div></div></div>";
  }

  function renderHistory() {
    var done = state.reports.filter(function (r) { return r.status === "resolved"; });
    $("#history-count").textContent = done.length;
    $("#history-list").innerHTML = done.length ? done.map(function (r) {
      var last = r.timeline[r.timeline.length - 1];
      return '<div class="pc-card pc-row pc-row--between" style="background:#020617;border-color:#1e293b">' +
        '<span><span class="pc-incident-row__id">' + esc(r.id) + "</span> " + esc(D.typeLabel(r.type)) +
        (r.responder ? " · " + esc(r.responder.unit) : "") + "</span>" +
        '<span class="pc-small pc-muted">' + esc(last ? D.timeAgo(last.timestamp) : "") + "</span></div>";
    }).join("") : '<p class="pc-small pc-muted">No closed reports yet.</p>';
  }

  // ---------------------------------------------------------------------------
  // Data
  // ---------------------------------------------------------------------------

  function refresh(options) {
    return D.listMyReports().then(function (list) {
      if (options && options.announce) announce(state.reports, list);
      state.reports = list;
      render();
    }).catch(function (err) { A.toast("Could not load your reports: " + err.message, "error"); });
  }

  function announce(before, after) {
    var had = {};
    before.forEach(function (r) { had[r.id] = r; });
    after.forEach(function (r) {
      var old = had[r.id];
      if (!old || old.status === r.status) return;
      var t = STATUS_TEXT[r.status];
      A.toast(r.id + ": " + (t ? t[0] : D.statusLabel(r.status)) + (r.responder ? " · " + r.responder.unit : ""),
        r.status === "resolved" ? "success" : "info", { timeout: 7000 });
      if (navigator.vibrate) navigator.vibrate([120, 60, 120]);
    });
  }

  function sendUpdate(e) {
    e.preventDefault();
    var r = current();
    var box = $("#update-text");
    if (!r) return;
    A.withButton($("#update-submit"), function () {
      return D.addReportNote(r.id, box.value).then(function () {
        box.value = "";
        A.toast("Update sent to dispatch.", "success");
        return refresh();
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Start
  // ---------------------------------------------------------------------------

  A.guardPage("resident").then(function (user) {
    state.user = user;
    $("#resident-name").textContent = user.fullName;
    A.bindLogout($("#logout-btn"));
    A.modePill($("#mode-pill"));
    A.startClock($("#clock"));
    buildForm();
    initReportMap();
    initTrackMap();
    $("#update-form").addEventListener("submit", sendUpdate);
    $("#report-tabs").addEventListener("click", function (e) {
      var b = e.target.closest("[data-report]");
      if (!b) return;
      state.selectedId = b.getAttribute("data-report");
      fittedFor = "";
      render();
    });
    A.onLiveChange(function () { refresh({ announce: true }); });
    // The rescuer's GPS doesn't change the data version, so poll while a report is open.
    setInterval(function () { if (!document.hidden && openReports().length) refresh({ announce: true }); }, POLL_MS);
    return refresh().then(function () {
      if (!current()) startGps(false);
      else render();
    });
  }).catch(function (err) {
    if (err && err.message !== "redirect" && err.message !== "offline") A.toast(err.message, "error");
  });
})();
