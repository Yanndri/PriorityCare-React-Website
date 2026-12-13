/* =============================================================================
 * PriorityCare · Responder navigation panel (global `PCResponderNav`)
 * Needs Leaflet, js/api-client.js (PCData), js/app.js (PCApp), js/geo.js (PCGeo).
 *
 *  - Streams the unit's position to the server (real GPS via watchPosition, or
 *    the "Simulate GPS movement" button), at most once every 3 seconds.
 *  - Assigned / En Route: bold road route from my live position to the resident /
 *    incident (OSRM; dashed straight line while offline), with a banner showing
 *    the distance and ETA.
 *  - On Scene / Rescue in Progress: finds the nearest evacuation centers,
 *    routes to each, highlights the best Open one and lets the responder
 *    confirm or switch the destination with one tap.
 *
 *  - "Use Current Location": one high-accuracy fix (getCurrentPosition), sent to
 *    dispatch at once, route + ETA recalculated, then live tracking (watchPosition).
 *    If the browser blocks GPS (plain http on a Wi-Fi IP), tap the map to set
 *    your position by hand.
 *  - Incoming SOS reports (pending, no unit yet) as pulsing markers with a
 *    "Respond / Claim" button in the popup.
 *
 *   PCResponderNav.init({ onChanged, onClaim(id) }) → call once after login
 *   PCResponderNav.update(incident|null)  → call after every terminal render
 *   PCResponderNav.setIncoming(list)      → incoming emergencies for the map
 *   PCResponderNav.focusIncoming(id)      → pan to one and open its popup
 *   PCResponderNav.getPosition()          → { lat, lng, accuracy, source } | null
 * ===========================================================================*/
(function (root) {
  "use strict";

  var D = root.PCData;
  var A = root.PCApp;
  var G = root.PCGeo;
  var $ = A.$;
  var esc = A.esc;
  var L = null;

  var SEND_EVERY_MS = 3000;
  var REROUTE_METERS = 150;
  var REROUTE_MS = 60000;
  var CENTERS_EVERY_MS = 30000;
  var APPROACH = ["assigned", "en_route"];
  var EVAC = ["on_scene", "rescue_in_progress"];
  var ROUTE_COLOR = "#2563eb";  // responder → resident
  var EVAC_COLOR = "#16a34a";   // resident → evacuation center

  var map = null;
  var layers = {};
  var meMarker = null;
  var incidentMarker = null;
  var centerMarkers = {};
  var routeLine = null;

  var me = null;            // { lat, lng, accuracy, source, at }
  var incident = null;
  var centers = [];
  var centersAt = 0;
  var phase = "none";       // none | approach | evac
  var route = null;         // { coords, distanceKm, durationMin, source, key, from }
  var routeAt = 0;
  var routing = false;
  var evac = { key: "", options: [], recommendedId: null, loading: false };
  var fittedKey = "";
  var onChanged = function () {};
  var onClaim = function () {};
  var incoming = [];
  var incomingMarkers = {};
  var locating = false;
  var lockState = null;     // { tone: ok | warn | busy, text }

  var tracker = null;
  var simulator = null;
  var lastSentAt = 0;
  var sendTimer = null;
  var pendingSend = null;
  var sendFailed = false;

  // ---------------------------------------------------------------------------
  // Setup
  // ---------------------------------------------------------------------------

  function init(options) {
    onChanged = (options && options.onChanged) || onChanged;
    onClaim = (options && options.onClaim) || onClaim;
    $("#nav-panel").hidden = false;
    if (G.available()) {
      L = root.L;
      map = G.createMap($("#nav-map"), { zoom: 14 });
      ["route", "centers", "incoming", "incident", "me"].forEach(function (k) { layers[k] = L.layerGroup().addTo(map); });
      // Manual fallback: tap the map to set my position when live GPS is off / blocked.
      map.on("click", function (e) {
        if ((tracker && tracker.isRunning()) || (simulator && simulator.isRunning())) {
          A.toast("Live GPS is on. Stop it first to set your position by hand.", "info");
          return;
        }
        setLock("ok", "Position set on the map (manual)");
        onPosition({ lat: e.latlng.lat, lng: e.latlng.lng, accuracy: null, source: "manual" }, { now: true });
      });
    } else {
      $("#nav-map").innerHTML = '<div class="pc-map__fallback">The map could not load (Leaflet comes from the internet). ' +
        "GPS sharing and evacuation suggestions still work.</div>";
    }

    tracker = G.createTracker({ onPosition: onPosition, onError: onGpsError });
    simulator = G.createSimulator({
      onPosition: onPosition,
      getPath: function () { return route && route.coords.length > 1 ? route.coords : null; },
      onArrive: function () {
        setSimButton(false);
        A.toast("Simulated arrival at " + (phase === "evac" ? "the evacuation center" : "the resident") + ".", "success");
        renderGpsLine();
      },
      metersPerTick: 90,
      tickMs: 1000,
    });

    $("#locate-btn").addEventListener("click", useCurrentLocation);
    $("#gps-btn").addEventListener("click", function () {
      if (tracker.isRunning()) { tracker.stop(); setGpsButton(false); renderGpsLine(); return; }
      startGps(true);
    });
    $("#sim-btn").addEventListener("click", toggleSim);
    $("#recenter-btn").addEventListener("click", function () { fittedKey = ""; fitView(); });
    $("#evac-panel").addEventListener("click", function (e) {
      var btn = e.target.closest("[data-evac-center]");
      if (btn) chooseCenter(Number(btn.getAttribute("data-evac-center")), btn);
    });

    var problem = G.gpsProblem();
    if (problem) { showBanner(problem); setLock("warn", blockedText()); }
    else startGps(false);
    renderGpsLine();
    loadCenters(true);
    setInterval(function () {
      if (document.hidden) return;
      if (Date.now() - centersAt > CENTERS_EVERY_MS) loadCenters(true);
      if (phase === "approach" && me && me.source !== "simulated" && Date.now() - routeAt > REROUTE_MS) planApproach(true);
      renderSummary();
    }, 5000);
  }

  function startGps(userAsked) {
    var problem = G.gpsProblem();
    if (problem) { showBanner(problem); if (userAsked) A.toast(problem, "warning", { timeout: 8000 }); return; }
    if (simulator.isRunning()) { simulator.stop(); setSimButton(false); }
    if (tracker.start()) { setGpsButton(true); hideBanner(); }
    renderGpsLine();
  }

  function onGpsError(message) {
    tracker.stop();
    setGpsButton(false);
    showBanner(message);
    setLock("warn", message.replace(/ or use “Simulate GPS movement”\.?|Use “Simulate GPS movement”\./, "") + " Tap the map to set your position.");
    renderGpsLine();
  }

  function blockedText() {
    return "GPS blocked on this connection (http). Tap the map to set your position, or use Simulate.";
  }

  function setLock(tone, text) {
    lockState = text ? { tone: tone, text: text } : null;
    var el = $("#locate-status");
    if (!el) return;
    el.hidden = !lockState;
    el.className = "pc-locate-status" + (lockState ? " is-" + lockState.tone : "");
    el.textContent = lockState ? (tone === "ok" ? "✅ " : tone === "busy" ? "⏳ " : "⚠️ ") + lockState.text : "";
  }

  /** "Use Current Location": one precise fix now → share → reroute → keep tracking. */
  function useCurrentLocation() {
    if (locating) return;
    var btn = $("#locate-btn");
    locating = true;
    btn.disabled = true;
    btn.classList.add("is-busy");
    setLock("busy", "Getting a precise GPS fix…");
    G.locateOnce({ latest: function () { return me; } }).then(function (pos) {
      if (simulator.isRunning()) { simulator.stop(); setSimButton(false); }
      setLock("ok", G.lockLabel(pos.accuracy));
      hideBanner();
      onPosition(pos, { now: true });
      if (!tracker.isRunning() && tracker.start()) setGpsButton(true);
      A.toast(G.lockLabel(pos.accuracy) + ". Shared with dispatch" + (phase === "approach" ? "; route updated." : "."), "success");
    }).catch(function (err) {
      var text = err.blocked && G.gpsProblem() ? blockedText() : err.message + " You can tap the map to set your position.";
      setLock("warn", text);
      showBanner(text);
      A.toast(text, "warning", { timeout: 8000 });
    }).then(function () {
      locating = false;
      btn.disabled = false;
      btn.classList.remove("is-busy");
      renderGpsLine();
    });
  }

  function showBanner(text) {
    var b = $("#gps-banner");
    b.hidden = false;
    b.innerHTML = "⚠️ " + esc(text);
  }
  function hideBanner() { $("#gps-banner").hidden = true; }

  function setGpsButton(on) {
    var b = $("#gps-btn");
    b.classList.toggle("is-on", on);
    b.setAttribute("aria-pressed", String(on));
    b.textContent = on ? "Stop live GPS" : "Live GPS";
  }
  function setSimButton(on) {
    var b = $("#sim-btn");
    b.classList.toggle("is-on", on);
    b.setAttribute("aria-pressed", String(on));
    b.textContent = on ? "Stop simulation" : "Simulate GPS movement";
  }

  // ---------------------------------------------------------------------------
  // Positions
  // ---------------------------------------------------------------------------

  function onPosition(pos, opts) {
    var now = opts && opts.now;
    me = { lat: pos.lat, lng: pos.lng, accuracy: pos.accuracy, source: pos.source, at: Date.now() };
    if (pos.source === "gps") {
      hideBanner();
      if (!lockState || lockState.tone !== "busy") setLock("ok", G.lockLabel(pos.accuracy));
    }
    drawMe();
    if (now) {
      // Explicit fix: share it at once and recalculate the route from here.
      sendNow();
      if (phase === "approach") { route = null; fittedKey = ""; planApproach(true); }
      else { fittedKey = ""; fitView(); }
      renderIncomingDistances();
      renderSummary();
      renderGpsLine();
      return;
    }
    queueSend();
    if (phase === "approach" && pos.source !== "simulated") {
      if (!route || !route.from || D.distanceKm(route.from, me) * 1000 > REROUTE_METERS) planApproach(false);
    }
    if (phase === "approach" && !route && !routing) planApproach(false);
    renderSummary();
    renderGpsLine();
  }

  /** Throttle to one request every 3 s; always send the newest position. */
  function queueSend() {
    pendingSend = { lat: me.lat, lng: me.lng, accuracy: me.accuracy, source: me.source };
    if (sendTimer) return;
    var wait = Math.max(0, lastSentAt + SEND_EVERY_MS - Date.now());
    sendTimer = setTimeout(flushSend, wait);
  }

  function sendNow() {
    if (sendTimer) { clearTimeout(sendTimer); sendTimer = null; }
    pendingSend = { lat: me.lat, lng: me.lng, accuracy: me.accuracy, source: me.source };
    flushSend();
  }

  function flushSend() {
    sendTimer = null;
    if (!pendingSend) return;
    var p = pendingSend;
    pendingSend = null;
    lastSentAt = Date.now();
    D.updateLocation(p).then(function () {
      if (sendFailed) A.toast("Location sharing restored.", "success");
      sendFailed = false;
      renderGpsLine();
    }).catch(function (err) {
      if (!sendFailed) A.toast("Could not share location: " + err.message, "error");
      sendFailed = true;
      renderGpsLine();
    });
  }

  function toggleSim() {
    if (simulator.isRunning()) {
      simulator.stop();
      setSimButton(false);
      renderGpsLine();
      return;
    }
    if (phase === "none" || !incident || !incident.coordinates) {
      A.toast("Simulation needs an active assignment with coordinates.", "warning");
      return;
    }
    if (tracker.isRunning()) { tracker.stop(); setGpsButton(false); }
    if (phase === "evac") {
      if (!evac.options.length) { A.toast("Waiting for the evacuation route…", "info"); return; }
      // On scene: the unit starts at the incident and drives to the destination.
      onPosition({ lat: incident.coordinates.lat, lng: incident.coordinates.lng, accuracy: 5, source: "simulated" });
    } else if (!me || D.distanceKm(me, incident.coordinates) > 25) {
      onPosition(Object.assign({ accuracy: 5, source: "simulated" }, simStart(incident.coordinates)));
      route = null;
      planApproach(true);
    }
    setSimButton(true);
    simulator.start();
    renderGpsLine();
  }

  /** A plausible starting point ~1.5–4 km from the incident (the nearest center, or an offset). */
  function simStart(target) {
    var far = centers.map(function (c) { return { c: c, d: D.distanceKm(target, c) }; })
      .filter(function (x) { return x.d > 1.2 && x.d < 6; })
      .sort(function (a, b) { return a.d - b.d; })[0];
    return far ? { lat: far.c.lat, lng: far.c.lng } : { lat: target.lat + 0.018, lng: target.lng - 0.012 };
  }

  // ---------------------------------------------------------------------------
  // Incident + phases
  // ---------------------------------------------------------------------------

  function update(next) {
    var prevId = incident && incident.id;
    var prevCoords = incident && incident.coordinates ? incident.coordinates.lat + "," + incident.coordinates.lng : "";
    incident = next || null;
    var coords = incident && incident.coordinates ? incident.coordinates.lat + "," + incident.coordinates.lng : "";
    var nextPhase = !incident || !incident.coordinates ? "none"
      : APPROACH.indexOf(incident.status) !== -1 ? "approach"
      : EVAC.indexOf(incident.status) !== -1 ? "evac" : "none";
    var changed = nextPhase !== phase || (incident && incident.id) !== prevId || coords !== prevCoords;
    phase = nextPhase;
    if (changed) {
      route = null;
      fittedKey = "";
      if (simulator && simulator.isRunning()) { simulator.stop(); setSimButton(false); }
    }
    drawIncident();
    drawCenters();
    if (phase === "approach" && (changed || !route)) planApproach(true);
    if (phase === "evac") planEvac(changed);
    if (phase === "none") clearRoute();
    renderSummary();
    renderEvacPanel();
    renderGpsLine();
  }

  function planApproach(force) {
    if (phase !== "approach" || !incident || !incident.coordinates) return;
    if (!me) { clearRoute(); renderSummary(); return; }
    if (routing && !force) return;
    routing = true;
    var from = { lat: me.lat, lng: me.lng };
    var forId = incident.id;
    if (!route) {
      // Show something at once: a dashed straight line until the road route arrives.
      route = Object.assign({ key: "approach:" + forId + ":straight", from: from }, G.straightLine(from, incident.coordinates));
      drawRoute(ROUTE_COLOR);
      fitView();
    }
    G.route(from, incident.coordinates).then(function (r) {
      routing = false;
      if (phase !== "approach" || !incident || incident.id !== forId) return;
      route = Object.assign({ key: "approach:" + forId, from: from }, r);
      routeAt = Date.now();
      drawRoute(ROUTE_COLOR);
      renderSummary();
      fitView();
    });
  }

  function planEvac(force) {
    var origin = incident.coordinates;
    var key = incident.id + "@" + origin.lat + "," + origin.lng + "|" + centers.map(function (c) { return c.id + c.status; }).join(",");
    if (!force && key === evac.key) { showChosenRoute(); return; }
    if (!centers.length) { loadCenters(false).then(function () { if (phase === "evac") planEvac(true); }); return; }
    evac = { key: key, options: [], recommendedId: null, loading: true };
    var ranked = D.nearestCenters(centers, origin);
    var picks = ranked.slice(0, 3);
    var firstOpen = ranked.filter(function (c) { return c.status === "Open"; })[0];
    if (firstOpen && !picks.some(function (c) { return c.id === firstOpen.id; })) picks.push(firstOpen);
    var target = incident.targetEvacCenterId ? centerById(incident.targetEvacCenterId) : null;
    if (target && !picks.some(function (c) { return c.id === target.id; })) picks.push(Object.assign({ distanceKm: D.distanceKm(origin, target) }, target));
    renderEvacPanel();
    if (!picks.length) { evac.loading = false; renderEvacPanel(); return; }
    var forKey = key;
    Promise.all(picks.map(function (c) {
      return G.route(origin, c).then(function (r) {
        if (evac.key !== forKey) return;
        evac.options.push({ center: c, route: r });
        evac.options.sort(function (a, b) { return a.route.durationMin - b.route.durationMin; });
        renderEvacPanel();
      });
    })).then(function () {
      if (evac.key !== forKey) return;
      evac.loading = false;
      var open = evac.options.filter(function (o) { return o.center.status === "Open"; });
      var best = (open.length ? open : evac.options)[0];
      evac.recommendedId = best ? best.center.id : null;
      renderEvacPanel();
      showChosenRoute();
    });
  }

  function chosenOption() {
    var id = incident && incident.targetEvacCenterId ? incident.targetEvacCenterId : evac.recommendedId;
    return evac.options.filter(function (o) { return o.center.id === id; })[0] || null;
  }

  function showChosenRoute() {
    var opt = chosenOption();
    if (!opt) { clearRoute(); renderSummary(); return; }
    var key = "evac:" + incident.id + ">" + opt.center.id;
    if (route && route.key === key) { renderSummary(); return; }
    route = Object.assign({ key: key, from: incident.coordinates }, opt.route);
    drawRoute(EVAC_COLOR);
    drawCenters();
    renderSummary();
    fitView();
  }

  function chooseCenter(centerId, btn) {
    if (!incident) return;
    if (incident.targetEvacCenterId === centerId) { A.toast("Already your destination.", "info"); return; }
    var c = centerById(centerId);
    A.withButton(btn, function () {
      return D.assignEvacCenter(incident.id, centerId).then(function (res) {
        A.toast("Destination: " + res.center.name + " · " + res.center.availableSlots + " free", "success");
        incident = Object.assign({}, incident, { targetEvacCenterId: centerId });
        evac.key = ""; // re-plan with fresh capacity
        return loadCenters(false).then(function () { onChanged(); });
      }).catch(function (err) {
        A.toast((c ? c.name + ": " : "") + err.message, "error");
        return loadCenters(false).then(function () { onChanged(); });
      });
    });
  }

  function loadCenters(refreshPlan) {
    return D.listEvacuationCenters().then(function (list) {
      centers = list;
      centersAt = Date.now();
      drawCenters();
      if (refreshPlan && phase === "evac") planEvac(false);
      return list;
    }).catch(function () { return centers; });
  }

  function centerById(id) { return centers.filter(function (c) { return c.id === id; })[0] || null; }

  // ---------------------------------------------------------------------------
  // Map drawing
  // ---------------------------------------------------------------------------

  function drawMe() {
    if (!map || !me) return;
    var ll = [me.lat, me.lng];
    if (!meMarker) meMarker = L.marker(ll, { icon: G.icons.me(), zIndexOffset: 3000, title: "You" }).addTo(layers.me);
    else meMarker.setLatLng(ll);
    if (!fittedKey) fitView();
  }

  function drawIncident() {
    if (!map) return;
    layers.incident.clearLayers();
    incidentMarker = null;
    if (!incident || !incident.coordinates) return;
    incidentMarker = L.marker([incident.coordinates.lat, incident.coordinates.lng], {
      icon: G.icons.incident(incident.severity, true), title: incident.id,
    }).bindPopup('<div class="pc-popup"><span class="pc-muted">Resident / incident</span><br><strong>' + esc(incident.id) + "</strong> " + esc(incident.title) +
      "<br>📍 " + esc(incident.location) + "<br>" + esc(incident.victimCount) + " · " + esc(D.conditionLabel(incident.victimCondition)) + "</div>")
      .addTo(layers.incident);
  }

  function drawCenters() {
    if (!map) return;
    layers.centers.clearLayers();
    centerMarkers = {};
    var chosen = phase === "evac" ? chosenOption() : null;
    centers.forEach(function (c) {
      centerMarkers[c.id] = L.marker([c.lat, c.lng], {
        icon: G.icons.center(c, chosen && chosen.center.id === c.id), title: c.name,
      }).bindPopup(G.centerPopup(c)).addTo(layers.centers);
    });
  }

  function drawRoute(color) {
    if (!map) return;
    layers.route.clearLayers();
    routeLine = null;
    if (!route) return;
    var road = route.source === "osrm";
    // White casing under a bold colored line so the route stands out on any map background.
    L.polyline(route.coords, { color: "#ffffff", weight: 11, opacity: 0.9, interactive: false }).addTo(layers.route);
    routeLine = L.polyline(route.coords, {
      color: color, weight: 7, opacity: 0.95, dashArray: road ? null : "10 12", lineCap: "round",
      className: road ? "pc-route-line" : "pc-route-line is-estimate",
    }).addTo(layers.route);
  }

  function clearRoute() {
    route = null;
    if (map) layers.route.clearLayers();
  }

  function fitView() {
    if (!map) return;
    var key = (route && route.key) || (incident ? incident.id : "") + (me ? "+me" : "") +
      (phase === "none" ? "|" + incoming.map(function (i) { return i.id; }).join(",") : "");
    if (key === fittedKey) return;
    var pts = [];
    if (route) route.coords.forEach(function (c) { pts.push(c); });
    if (me) pts.push([me.lat, me.lng]);
    if (incident && incident.coordinates) pts.push([incident.coordinates.lat, incident.coordinates.lng]);
    if (phase === "none") incoming.forEach(function (i) { if (i.coordinates) pts.push([i.coordinates.lat, i.coordinates.lng]); });
    if (!pts.length) return;
    fittedKey = key;
    if (pts.length === 1) map.setView(pts[0], 15);
    else map.fitBounds(L.latLngBounds(pts).pad(0.15), { maxZoom: 16 });
  }

  // ---------------------------------------------------------------------------
  // Text panels
  // ---------------------------------------------------------------------------

  /** Distance left along the route from the closest route point to me. */
  function remaining() {
    if (!route) return null;
    if (route.source !== "osrm" && me && route.coords.length === 2) {
      var to = { lat: route.coords[1][0], lng: route.coords[1][1] };
      var est = D.distanceKm(me, to) * 1.3;
      return { km: est, min: (est / 30) * 60 };
    }
    var total = pathKm(route.coords, 0);
    if (!me || total <= 0) return { km: route.distanceKm, min: route.durationMin };
    var best = 0, bestD = Infinity;
    route.coords.forEach(function (c, idx) {
      var d = D.distanceKm(me, { lat: c[0], lng: c[1] });
      if (d < bestD) { bestD = d; best = idx; }
    });
    if (bestD > 0.5) return { km: route.distanceKm, min: route.durationMin }; // off the route: show the full plan
    var left = pathKm(route.coords, best) / total;
    return { km: route.distanceKm * left, min: route.durationMin * left };
  }

  function pathKm(coords, from) {
    var km = 0;
    for (var i = from; i < coords.length - 1; i++) {
      km += D.distanceKm({ lat: coords[i][0], lng: coords[i][1] }, { lat: coords[i + 1][0], lng: coords[i + 1][1] });
    }
    return km;
  }

  function banner(kind, label, title, sub, km, min, note) {
    return '<div class="pc-nav-banner pc-nav-banner--' + kind + '">' +
      '<div class="pc-nav-banner__label">' + esc(label) + "</div>" +
      '<div class="pc-nav-banner__dest" data-testid="nav-dest">' + esc(title) + "</div>" +
      (sub ? '<div class="pc-nav-banner__sub">' + esc(sub) + "</div>" : "") +
      '<div class="pc-nav-banner__stats">' +
      '<div><span>Distance</span><b data-testid="nav-distance">' + (km === null ? "…" : esc(G.formatKm(km))) + "</b></div>" +
      '<div><span>ETA</span><b data-testid="nav-eta">' + (min === null ? "…" : esc(G.formatMin(min))) + "</b></div>" +
      "</div>" + (note ? '<div class="pc-nav-banner__note" data-testid="nav-note">' + esc(note) + "</div>" : "") + "</div>";
  }

  function renderSummary() {
    var box = $("#nav-summary");
    if (!incident) { box.innerHTML = '<div class="pc-nav-banner pc-nav-banner--idle">No active assignment. Your position is still shared with dispatch.</div>'; return; }
    if (!incident.coordinates) { box.innerHTML = '<div class="pc-nav-banner pc-nav-banner--idle">This incident has no coordinates yet. Ask dispatch to pin the resident on the map.</div>'; return; }
    if (phase === "none") { box.innerHTML = '<div class="pc-nav-banner pc-nav-banner--idle">Navigation starts once the incident is assigned to you.</div>'; return; }
    var left = route ? remaining() : null;
    var estimate = route && route.source !== "osrm";
    if (phase === "approach") {
      var straight = me ? D.distanceKm(me, incident.coordinates) * 1000 : null;
      var note = !me ? "Waiting for your position. Tap “Use Current Location”, tap the map, or “Simulate GPS movement”."
        : !route ? "Calculating route…"
        : (estimate ? "Dashed line = straight-line estimate (routing server unreachable). " : "Road route. ") +
          "Straight-line distance " + (straight < 1000 ? Math.round(straight) + " m" : (straight / 1000).toFixed(2) + " km") + ".";
      box.innerHTML = banner("resident", "🧍 To resident · " + incident.id, incident.title, "📍 " + incident.location,
        left ? left.km : null, left ? left.min : null, note);
      return;
    }
    var opt = chosenOption();
    box.innerHTML = banner("evac", "🏥 Evacuation route", opt ? "Evacuate to " + opt.center.name : "Finding the nearest evacuation center…",
      opt ? opt.center.address : "", left ? left.km : null, left ? left.min : null, estimate ? "Straight-line estimate (routing server unreachable)." : "");
  }

  function renderEvacPanel() {
    var panel = $("#evac-panel");
    if (phase !== "evac") { panel.hidden = true; panel.innerHTML = ""; return; }
    panel.hidden = false;
    var targetId = incident.targetEvacCenterId || null;
    var rec = evac.recommendedId;
    var head = targetId
      ? '<div class="pc-small" style="color:#4ade80">✓ Destination confirmed. Tap another center to switch.</div>'
      : '<div class="pc-small pc-muted">Nearest Open center is highlighted. Tap one to confirm it as your destination.</div>';
    var list = evac.options.map(function (o) {
      var c = o.center;
      var selected = targetId ? c.id === targetId : c.id === rec;
      return '<button type="button" class="pc-evac-option' + (selected ? " is-selected" : "") + '" data-evac-center="' + esc(c.id) + '">' +
        '<span class="pc-evac-option__name">' + esc(c.name) + (c.id === rec ? " · recommended" : "") + (c.id === targetId ? " · ✓ confirmed" : "") + "</span>" +
        '<span class="pc-evac-option__eta">' + esc(G.formatMin(o.route.durationMin)) + "</span>" +
        '<span class="pc-evac-option__meta"><span class="pc-evac-status pc-evac-status--' + esc(c.status.toLowerCase().replace(/\s+/g, "-")) + '">' + esc(c.status) + "</span> " +
        esc(G.formatKm(o.route.distanceKm)) + " · " + esc(c.availableSlots) + " of " + esc(c.capacity) + " free" +
        (o.route.source === "osrm" ? "" : " · estimate") + "</span></button>";
    }).join("");
    var confirm = !targetId && rec
      ? '<button type="button" class="pc-btn pc-btn--success pc-btn--block" data-evac-center="' + esc(rec) + '" data-testid="evac-confirm">Confirm ' +
        esc((centerById(rec) || {}).name || "destination") + "</button>"
      : "";
    var empty = !evac.options.length
      ? '<div class="pc-small pc-muted">' + (evac.loading ? "Routing to nearby centers…" : "No evacuation center has space. Tell dispatch.") + "</div>"
      : "";
    panel.innerHTML = '<span class="pc-panel__title">Evacuation destination</span>' + head + confirm +
      '<div class="pc-evac-options">' + list + "</div>" + empty;
  }

  function renderGpsLine() {
    var line = $("#gps-line");
    var sim = simulator && simulator.isRunning();
    var live = tracker && tracker.isRunning();
    line.className = "pc-gps-line " + (sim ? "is-sim" : live ? "is-live" : "is-off");
    var where = me ? me.lat.toFixed(5) + ", " + me.lng.toFixed(5) + (me.accuracy ? " ±" + Math.round(me.accuracy) + " m" : "") : "no position yet";
    var label = sim ? "Simulated GPS" : live ? (me && me.source === "gps" ? "Live GPS" : "Waiting for GPS fix…")
      : me && me.source === "manual" ? "Manual position (map tap)" : me && me.source === "gps" ? "GPS fix (one-time)" : "GPS off";
    line.innerHTML = '<span class="pc-dot"></span><span data-testid="gps-state">' + esc(label) + "</span>" +
      '<span class="pc-mono">' + esc(where) + "</span>" +
      (sendFailed ? '<span style="color:#f87171">· not reaching dispatch</span>' : lastSentAt ? "<span>· shared with dispatch</span>" : "");
  }

  // ---------------------------------------------------------------------------
  // Incoming emergencies (pending, no unit yet)
  // ---------------------------------------------------------------------------

  function incomingPopup(i) {
    var d = me && i.coordinates ? D.distanceKm(me, i.coordinates) : null;
    return '<div class="pc-popup pc-popup--sos"><span class="pc-popup__tag">🚨 Needs help · no unit yet</span><br><strong>' + esc(i.id) + "</strong> " + esc(i.title) +
      "<br>📍 " + esc(i.location) + "<br>" + esc(D.severityLabel(i.severity)) + " · " + esc(i.victimCount) + " victim(s) · " + esc(D.timeAgo(i.createdAt)) +
      (d !== null ? "<br>≈ " + esc(G.formatKm(d)) + " from you (straight line)" : "") +
      '<br><button type="button" class="pc-btn pc-btn--danger pc-btn--sm pc-popup__claim" data-claim="' + esc(i.id) + '">🚑 Respond / Claim</button></div>';
  }

  function setIncoming(list) {
    incoming = (list || []).filter(function (i) { return i.coordinates; });
    if (!map) return;
    var keep = {};
    incoming.forEach(function (i) {
      keep[i.id] = true;
      var ll = [i.coordinates.lat, i.coordinates.lng];
      var m = incomingMarkers[i.id];
      if (!m) {
        m = L.marker(ll, { icon: G.icons.resident(), title: i.id + " needs help", zIndexOffset: 2000 })
          .bindPopup("", { minWidth: 220 })
          .on("popupopen", function (e) {
            var btn = e.popup.getElement() && e.popup.getElement().querySelector("[data-claim]");
            if (btn) btn.addEventListener("click", function () { onClaim(btn.getAttribute("data-claim"), btn); });
          })
          .addTo(layers.incoming);
        incomingMarkers[i.id] = m;
      } else {
        m.setLatLng(ll);
      }
      m._pcIncident = i;
      if (!m.isPopupOpen()) m.setPopupContent(incomingPopup(i));
    });
    Object.keys(incomingMarkers).forEach(function (id) {
      if (!keep[id]) { layers.incoming.removeLayer(incomingMarkers[id]); delete incomingMarkers[id]; }
    });
    if (phase === "none") fitView();
  }

  function renderIncomingDistances() {
    Object.keys(incomingMarkers).forEach(function (id) {
      var m = incomingMarkers[id];
      if (m._pcIncident && !m.isPopupOpen()) m.setPopupContent(incomingPopup(m._pcIncident));
    });
  }

  function focusIncoming(id) {
    var m = incomingMarkers[id];
    if (!m || !map) return false;
    $("#nav-panel").scrollIntoView({ behavior: "smooth", block: "start" });
    map.setView(m.getLatLng(), Math.max(map.getZoom(), 15));
    m.setPopupContent(incomingPopup(m._pcIncident));
    m.openPopup();
    return true;
  }

  function getPosition() { return me ? { lat: me.lat, lng: me.lng, accuracy: me.accuracy, source: me.source } : null; }

  /** Reload evacuation centers (after dispatch changed something). */
  function reload() { if (map || tracker) loadCenters(true); }

  root.PCResponderNav = {
    init: init, update: update, reload: reload,
    setIncoming: setIncoming, focusIncoming: focusIncoming, getPosition: getPosition,
    useCurrentLocation: useCurrentLocation,
  };
})(window);
