/* =============================================================================
 * PriorityCare · Admin "Live Operations Map" (global `PCAdminMap`)
 * Needs Leaflet, js/api-client.js (PCData), js/geo.js (PCGeo).
 *
 * Layers: active incidents / residents (colored by severity) · responder units
 * (positions polled every 3 s) · road routes from each assigned unit to its
 * resident (OSRM, dashed straight line while offline) · evacuation centers and
 * routes of on-scene rescues to their evacuation center.
 *
 *   PCAdminMap.init({ el, legendEl, onOpenIncident })  → false if Leaflet is missing
 *   PCAdminMap.update(incidents, selectedId)            after every dashboard render
 *   PCAdminMap.focus(id)                                pan to an incident
 *   PCAdminMap.getCenters()                             last loaded evacuation centers
 *   PCAdminMap.refreshCenters()                         reload centers (after a change)
 * ===========================================================================*/
(function (root) {
  "use strict";

  var D = root.PCData;
  var G = root.PCGeo;
  var esc = D.escapeHtml;
  var L = null;

  var map = null;
  var layers = {};
  var markers = { incidents: {}, units: {}, centers: {} };
  var routeLines = {};      // incidentId -> { key, line }
  var approachLines = {};   // incidentId -> { line, casing, from, at, key } (unit → resident)
  var incidents = [];
  var units = [];
  var centers = [];
  var selectedId = null;
  var onOpen = function () {};
  var fitted = false;

  var ROUTE_COLORS = { low: "#64748b", medium: "#ca8a04", high: "#ea580c", critical: "#dc2626" };

  function init(options) {
    var o = options || {};
    onOpen = o.onOpenIncident || onOpen;
    if (!G.available()) {
      o.el.innerHTML = '<div class="pc-map__fallback">The map could not load (Leaflet comes from the internet). ' +
        "Everything else on this page still works.</div>";
      return false;
    }
    L = root.L;
    map = G.createMap(o.el, { zoom: 12 });
    ["routes", "approach", "centers", "incidents", "units"].forEach(function (k) { layers[k] = L.layerGroup().addTo(map); });
    L.control.layers(null, {
      "Incidents": layers.incidents,
      "Responder units": layers.units,
      "Evacuation centers": layers.centers,
      "Evacuation routes": layers.routes,
      "Unit → resident routes": layers.approach,
    }, { collapsed: true }).addTo(map);

    // Buttons inside popups ("Open details")
    o.el.addEventListener("click", function (e) {
      var btn = e.target.closest("[data-open-incident]");
      if (btn) onOpen(btn.getAttribute("data-open-incident"));
    });

    if (o.legendEl) {
      o.legendEl.innerHTML = [
        ["#ef4444", "Critical"], ["#f97316", "High"], ["#eab308", "Medium"], ["#94a3b8", "Low"],
      ].map(function (x) {
        return '<span class="pc-map-legend__item"><span class="pc-map-legend__swatch" style="background:' + x[0] + '"></span>' + x[1] + "</span>";
      }).join("") +
        '<span class="pc-map-legend__item">🚑 <b style="color:#16a34a">Available</b> / <b style="color:#d97706">Busy</b> / <b style="color:#64748b">no recent GPS</b></span>' +
        '<span class="pc-map-legend__item">🏥 Evacuation center (green Open · amber Near Full · red Full)</span>' +
        '<span class="pc-map-legend__item"><span class="pc-map-legend__line pc-map-legend__line--resident"></span>Unit → resident route (dashed = estimate)</span>' +
        '<span class="pc-map-legend__item"><span class="pc-map-legend__line"></span>Route to evacuation center</span>';
    }

    refreshCenters();
    pollUnits();
    setInterval(function () { if (!document.hidden) pollUnits(); }, 3000);
    setInterval(function () { if (!document.hidden) refreshCenters(); }, 30000);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Incidents
  // ---------------------------------------------------------------------------

  function incidentPopup(i) {
    var center = i.targetEvacCenterId ? centerById(i.targetEvacCenterId) : null;
    return '<div class="pc-popup"><span class="pc-mono pc-small">' + esc(i.id) + "</span><br><strong>" + esc(i.title) + "</strong><br>" +
      esc(D.severityLabel(i.severity)) + " · " + esc(D.statusLabel(i.status)) + "<br>" +
      "🚑 " + esc(i.assignedUnit || D.UNASSIGNED_LABEL) +
      (approachLines[i.id] && approachLines[i.id].info ? " · " + G.formatKm(approachLines[i.id].info.distanceKm) + " away, ETA " +
        G.formatMin(approachLines[i.id].info.durationMin) : "") + "<br>" +
      (center ? "🏥 → " + esc(center.name) + "<br>" : "") +
      '<button type="button" class="pc-btn pc-btn--primary pc-btn--sm" data-open-incident="' + esc(i.id) + '">Open details</button></div>';
  }

  function update(list, selected) {
    incidents = list || [];
    selectedId = selected || null;
    if (!map) return;
    var keep = {};
    incidents.forEach(function (i) {
      if (!i.coordinates || i.status === "resolved") return;
      keep[i.id] = true;
      var ll = [i.coordinates.lat, i.coordinates.lng];
      var m = markers.incidents[i.id];
      var icon = G.icons.incident(i.severity, i.id === selectedId);
      if (!m) {
        m = L.marker(ll, { icon: icon, title: i.id + " " + i.title, riseOnHover: true }).addTo(layers.incidents);
        markers.incidents[i.id] = m;
      } else {
        m.setLatLng(ll);
        m.setIcon(icon);
      }
      m.bindPopup(incidentPopup(i));
      m.setZIndexOffset(i.id === selectedId ? 1000 : D.SEVERITY_RANK[i.severity] * 10);
    });
    Object.keys(markers.incidents).forEach(function (id) {
      if (!keep[id]) { layers.incidents.removeLayer(markers.incidents[id]); delete markers.incidents[id]; }
    });
    drawRoutes();
    drawApproach();
    if (!fitted) fitAll();
  }

  function fitAll() {
    var pts = [];
    Object.keys(markers.incidents).forEach(function (id) { pts.push(markers.incidents[id].getLatLng()); });
    centers.forEach(function (c) { pts.push(L.latLng(c.lat, c.lng)); });
    if (pts.length) { map.fitBounds(L.latLngBounds(pts).pad(0.15), { maxZoom: 14 }); fitted = true; }
  }

  function focus(id) {
    var m = markers.incidents[id];
    if (!map || !m) return;
    map.setView(m.getLatLng(), Math.max(map.getZoom(), 15), { animate: true });
    m.openPopup();
  }

  // ---------------------------------------------------------------------------
  // Evacuation routes (incident → center) for active rescues
  // ---------------------------------------------------------------------------

  function centerById(id) { return centers.filter(function (c) { return c.id === id; })[0] || null; }

  function drawRoutes() {
    var keep = {};
    incidents.forEach(function (i) {
      if (!i.coordinates || !i.targetEvacCenterId) return;
      if (["on_scene", "rescue_in_progress"].indexOf(i.status) === -1) return;
      var c = centerById(i.targetEvacCenterId);
      if (!c) return;
      keep[i.id] = true;
      var key = i.coordinates.lat + "," + i.coordinates.lng + ">" + c.id;
      if (routeLines[i.id] && routeLines[i.id].key === key) return;
      if (routeLines[i.id]) layers.routes.removeLayer(routeLines[i.id].line);
      routeLines[i.id] = { key: key, line: null };
      G.route(i.coordinates, c).then(function (r) {
        if (!routeLines[i.id] || routeLines[i.id].key !== key) return;
        var line = L.polyline(r.coords, {
          color: ROUTE_COLORS[i.severity] || "#16a34a", weight: 5, opacity: 0.85,
          dashArray: r.source === "osrm" ? "10 8" : "2 10",
        }).bindTooltip(esc(i.id) + " → " + esc(c.name) + " · " + G.formatKm(r.distanceKm) + " · " + G.formatMin(r.durationMin) +
          (r.source === "osrm" ? "" : " (straight-line estimate)"), { sticky: true });
        routeLines[i.id].line = line.addTo(layers.routes);
      });
    });
    Object.keys(routeLines).forEach(function (id) {
      if (!keep[id]) { if (routeLines[id].line) layers.routes.removeLayer(routeLines[id].line); delete routeLines[id]; }
    });
  }

  var REROUTE_METERS = 150;
  var REROUTE_MS = 60000;

  /**
   * Route from each assigned / en-route unit's live position to its resident.
   * A dashed straight line shows at once; the OSRM road route replaces it, and is
   * recalculated after the unit moves 150 m (or every minute).
   */
  function drawApproach() {
    var keep = {};
    incidents.forEach(function (i) {
      if (!i.coordinates || !i.assignedUnit || ["assigned", "en_route"].indexOf(i.status) === -1) return;
      var u = units.filter(function (x) { return x.name === i.assignedUnit; })[0];
      if (!u || !u.location || G.isStale(u.location)) return;
      keep[i.id] = true;
      var from = { lat: u.location.lat, lng: u.location.lng };
      var key = u.name + ">" + i.coordinates.lat + "," + i.coordinates.lng;
      var cur = approachLines[i.id];
      var moved = cur ? D.distanceKm(cur.from, from) * 1000 : Infinity;
      if (cur && cur.key === key && moved < REROUTE_METERS && Date.now() - cur.at < REROUTE_MS) return;
      var straight = G.straightLine(from, i.coordinates);
      if (!cur || cur.key !== key) setApproach(i, u, straight);       // instant fallback
      approachLines[i.id] = Object.assign(approachLines[i.id] || {}, { key: key, from: from, at: Date.now() });
      G.route(from, i.coordinates).then(function (r) {
        var now = approachLines[i.id];
        if (!now || now.key !== key || now.from !== from) return;
        setApproach(i, u, r);
      });
    });
    Object.keys(approachLines).forEach(function (id) {
      if (!keep[id]) { removeApproach(id); delete approachLines[id]; }
    });
  }

  function setApproach(i, u, r) {
    var entry = approachLines[i.id] || {};
    var road = r.source === "osrm";
    var tip = esc(u.name) + " → resident " + esc(i.id) + " · " + G.formatKm(r.distanceKm) + " · ETA " + G.formatMin(r.durationMin) +
      (road ? "" : " (straight-line estimate)");
    if (entry.line) { layers.approach.removeLayer(entry.line); layers.approach.removeLayer(entry.casing); }
    entry.casing = L.polyline(r.coords, { color: "#ffffff", weight: 9, opacity: 0.85, interactive: false }).addTo(layers.approach);
    entry.line = L.polyline(r.coords, {
      color: "#2563eb", weight: 5, opacity: 0.95, dashArray: road ? null : "8 10", lineCap: "round",
      className: road ? "pc-route-line pc-route-line--resident" : "pc-route-line pc-route-line--resident is-estimate",
    }).bindTooltip(tip, { sticky: true }).addTo(layers.approach);
    entry.info = { distanceKm: r.distanceKm, durationMin: r.durationMin, source: r.source, unit: u.name };
    approachLines[i.id] = entry;
    var m = markers.incidents[i.id];
    if (m) m.setPopupContent(incidentPopup(i)); // keep "x km away, ETA" in the popup current
  }

  function removeApproach(id) {
    var e = approachLines[id];
    if (e && e.line) { layers.approach.removeLayer(e.line); layers.approach.removeLayer(e.casing); }
  }

  // ---------------------------------------------------------------------------
  // Units (polled every 3 s) + centers
  // ---------------------------------------------------------------------------

  function unitPopup(u) {
    var loc = u.location;
    return '<div class="pc-popup"><strong>' + esc(u.name) + "</strong> (" + esc(u.callsign) + ")<br>" +
      (u.available ? "Available" : "Busy on " + esc(u.activeIncidentIds.join(", "))) + "<br>" +
      '<span class="pc-muted">Last fix ' + esc(D.timeAgo(loc.updatedAt)) +
      (loc.source === "simulated" ? " · simulated" : loc.accuracy ? " · ±" + Math.round(loc.accuracy) + " m" : "") + "</span></div>";
  }

  function pollUnits() {
    return D.getUnitPositions().then(function (list) {
      units = list;
      if (!map) return;
      var keep = {};
      list.forEach(function (u) {
        if (!u.location) return;
        keep[u.name] = true;
        var stale = G.isStale(u.location);
        var m = markers.units[u.name];
        var ll = [u.location.lat, u.location.lng];
        if (!m) {
          m = L.marker(ll, { icon: G.icons.unit(u, stale), zIndexOffset: 2000, title: u.name }).addTo(layers.units);
          markers.units[u.name] = m;
        } else {
          m.setLatLng(ll);
          m.setIcon(G.icons.unit(u, stale));
        }
        m.bindPopup(unitPopup(u));
      });
      Object.keys(markers.units).forEach(function (n) {
        if (!keep[n]) { layers.units.removeLayer(markers.units[n]); delete markers.units[n]; }
      });
      drawApproach();
    }).catch(function () { /* next poll will retry */ });
  }

  function refreshCenters() {
    return D.listEvacuationCenters().then(function (list) {
      centers = list;
      if (!map) return centers;
      layers.centers.clearLayers();
      markers.centers = {};
      list.forEach(function (c) {
        markers.centers[c.id] = L.marker([c.lat, c.lng], { icon: G.icons.center(c), title: c.name })
          .bindPopup(G.centerPopup(c)).addTo(layers.centers);
      });
      drawRoutes();
      if (!fitted) fitAll();
      return centers;
    }).catch(function () { return centers; });
  }

  root.PCAdminMap = {
    init: init,
    update: update,
    focus: focus,
    fitAll: function () { if (map) { fitted = false; fitAll(); } },
    getCenters: function () { return centers; },
    /** { distanceKm, durationMin, source, unit } of the unit → resident route, or null. */
    getApproach: function (id) { return approachLines[id] && approachLines[id].info ? approachLines[id].info : null; },
    refreshCenters: refreshCenters,
  };
})(window);
