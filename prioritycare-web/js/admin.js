/* =============================================================================
 * PriorityCare · Admin dispatch dashboard (admin.html)
 * Needs js/api-client.js (PCData) and js/app.js (PCApp).
 *
 * Needs Leaflet + js/geo.js (PCGeo) + js/admin-map.js (PCAdminMap) for the maps;
 * everything else keeps working if the map library cannot load.
 *
 * Panels: KPI bar · live operations map · status tabs + severity chips + search ·
 * incident cards with inline unit / status controls · unit board · evacuation
 * centers · detail drawer (timeline, notes, evacuation destination) · create /
 * edit modal with click-to-pick map · delete with confirmation.
 * ===========================================================================*/
(function () {
  "use strict";

  var D = window.PCData;
  var A = window.PCApp;
  var $ = A.$;
  var esc = A.esc;
  var M = window.PCAdminMap;
  var G = window.PCGeo;
  var picker = null;   // click-to-pick map in the create / edit modal (created on first use)

  var state = {
    user: null,
    all: [],           // every incident (newest first)
    units: [],         // [{ name, available, activeIncidentIds, ... }]
    centers: [],       // evacuation centers
    stats: null,
    filters: { status: "all", severity: "all", search: "" },
    sort: "newest",
    selectedId: null,  // drawer
    editingId: null,   // modal (null = create)
    loaded: false,
    highlight: {},     // id -> true for a short flash after a change
  };

  var STATUS_RANK = {};
  D.STATUSES.forEach(function (s, i) { STATUS_RANK[s] = i; });

  // ---------------------------------------------------------------------------
  // Data
  // ---------------------------------------------------------------------------

  function findIncident(id) {
    return state.all.filter(function (i) { return i.id === id; })[0] || null;
  }

  function findUnit(name) {
    return state.units.filter(function (u) { return u.name === name; })[0] || null;
  }

  /** Busy elsewhere = holds an active incident other than `incidentId`. */
  function busyElsewhere(unitName, incidentId) {
    var u = findUnit(unitName);
    if (!u) return [];
    return u.activeIncidentIds.filter(function (id) { return id !== incidentId; });
  }

  function refresh(options) {
    var remote = options && options.remote;
    return Promise.all([D.getSnapshot(), M.refreshCenters()]).then(function (res) {
      var snap = res[0];
      state.centers = res[1] || state.centers;
      if (remote && state.loaded) announceRemoteChanges(state.all, snap.allIncidents);
      state.all = snap.allIncidents;
      state.units = snap.units;
      state.stats = snap.stats;
      state.loaded = true;
      if (state.selectedId && !findIncident(state.selectedId)) closeDrawer();
      render();
    }).catch(function (err) {
      A.toast("Could not load incidents: " + err.message, "error");
    });
  }

  /** Toasts for changes made by someone else (another tab, a responder's phone…). */
  function announceRemoteChanges(before, after) {
    var old = {};
    before.forEach(function (i) { old[i.id] = i; });
    after.forEach(function (i) {
      var prev = old[i.id];
      if (!prev) {
        A.toast("New incident " + i.id + ": " + i.title, "info");
        flash(i.id);
        return;
      }
      if (prev.status !== i.status) {
        var last = i.timeline[i.timeline.length - 1];
        A.toast(i.id + " → " + D.statusLabel(i.status) + (last ? " (" + last.changedBy + ")" : ""),
          i.status === "resolved" ? "success" : "info");
        flash(i.id);
      } else if (i.notes.length > prev.notes.length) {
        var note = i.notes[i.notes.length - 1];
        A.toast("Note on " + i.id + " from " + note.author + ": " + note.text, "info");
        flash(i.id);
      }
    });
  }

  function flash(id) {
    state.highlight[id] = true;
    setTimeout(function () { delete state.highlight[id]; }, 1800);
  }

  function visibleIncidents() {
    var list = D.filterIncidents(state.all, state.filters).slice();
    if (state.sort === "severity") {
      list.sort(function (a, b) {
        return (D.SEVERITY_RANK[b.severity] - D.SEVERITY_RANK[a.severity]) ||
          ((a.status === "resolved") - (b.status === "resolved"));
      });
    } else if (state.sort === "status") {
      list.sort(function (a, b) { return STATUS_RANK[a.status] - STATUS_RANK[b.status]; });
    }
    return list;
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  function render() {
    renderKpis();
    renderTabs();
    renderSeverityChips();
    if (!isEditingInside($("#incident-list"))) renderList();
    renderUnits();
    renderCenters();
    M.update(state.all, state.selectedId);
    renderDrawer();
  }

  /** Don't redraw a region while the user has a dropdown open in it. */
  function isEditingInside(region) {
    var el = document.activeElement;
    if (!el || !region || !region.contains(el)) return false;
    if (el.tagName === "SELECT") {
      pendingRender = true;
      return true;
    }
    return false;
  }
  var pendingRender = false;
  document.addEventListener("focusout", function () {
    if (!pendingRender) return;
    setTimeout(function () {
      if (isEditingInside($("#incident-list"))) return;
      pendingRender = false;
      renderList();
    }, 0);
  });

  var lastKpi = {};
  function renderKpis() {
    var s = state.stats;
    if (!s) return;
    var tiles = [
      { key: "total", label: "Total incidents", value: s.total, meta: s.victims + " victims in open incidents", tone: "info" },
      { key: "pending", label: "Pending", value: s.pending, meta: "waiting for a unit", tone: "warning" },
      { key: "active", label: "Active rescue", value: s.active, meta: s.critical + " critical open", tone: "danger" },
      { key: "resolved", label: "Resolved", value: s.resolved, meta: "closed incidents", tone: "success" },
      { key: "units", label: "Units available", value: s.unitsAvailable + " / " + (s.unitsAvailable + s.unitsBusy), meta: s.unitsBusy + " busy", tone: "" },
    ];
    $("#kpis").innerHTML = tiles.map(function (t) {
      var bumped = lastKpi[t.key] !== undefined && lastKpi[t.key] !== String(t.value);
      lastKpi[t.key] = String(t.value);
      return '<div class="pc-kpi' + (t.tone ? " pc-kpi--" + t.tone : "") + '" data-kpi="' + t.key + '">' +
        '<span class="pc-kpi__label">' + esc(t.label) + "</span>" +
        '<span class="pc-kpi__value' + (bumped ? " is-bumped" : "") + '">' + esc(t.value) + "</span>" +
        '<span class="pc-kpi__meta">' + esc(t.meta) + "</span></div>";
    }).join("");
  }

  function renderTabs() {
    var s = state.stats;
    var tabs = [{ value: "all", label: "All", count: s.total }].concat(D.STATUSES.map(function (st) {
      return { value: st, label: D.statusLabel(st), count: s.byStatus[st] || 0 };
    }));
    $("#status-tabs").innerHTML = tabs.map(function (t) {
      var sel = state.filters.status === t.value;
      return '<button type="button" class="pc-tab" role="tab" aria-selected="' + sel + '" data-status-tab="' + esc(t.value) + '">' +
        esc(t.label) + ' <span class="pc-tab__count">' + t.count + "</span></button>";
    }).join("");
  }

  function renderSeverityChips() {
    var counts = { all: state.all.length };
    D.SEVERITY_LEVELS.forEach(function (lv) { counts[lv] = 0; });
    state.all.forEach(function (i) { counts[i.severity] += 1; });
    var levels = ["all"].concat(D.SEVERITY_LEVELS.slice().reverse());
    $("#severity-chips").innerHTML = '<span class="pc-filter-group__label">Severity</span>' + levels.map(function (lv) {
      var on = state.filters.severity === lv;
      return '<button type="button" class="pc-chip' + (on ? " is-active" : "") + '" aria-pressed="' + on + '" data-severity-chip="' + lv + '">' +
        esc(lv === "all" ? "All" : D.severityLabel(lv)) + ' <span class="pc-chip__count">' + counts[lv] + "</span></button>";
    }).join("");
  }

  function unitOptions(selected, incidentId) {
    var html = '<option value=""' + (selected ? "" : " selected") + ">" + esc(D.UNASSIGNED_LABEL) + "</option>";
    state.units.forEach(function (u) {
      var others = busyElsewhere(u.name, incidentId);
      var label = u.name + (others.length ? " — Busy (" + others.join(", ") + ")"
        : u.name === selected ? " — assigned here" : " — Available");
      html += '<option value="' + esc(u.name) + '"' + (u.name === selected ? " selected" : "") + ">" + esc(label) + "</option>";
    });
    return html;
  }

  function statusOptions(selected) {
    return D.STATUSES.map(function (s) {
      return '<option value="' + s + '"' + (s === selected ? " selected" : "") + ">" + esc(D.statusLabel(s)) + "</option>";
    }).join("");
  }

  function incidentCard(i) {
    var cls = "pc-incident-card pc-sev-edge-" + esc(i.severity) +
      (i.id === state.selectedId ? " is-selected" : "") + (state.highlight[i.id] ? " is-new" : "");
    return '<article class="' + cls + '" data-id="' + esc(i.id) + '" tabindex="0" aria-label="' + esc(i.id + " " + i.title) + '">' +
      '<div class="pc-incident-card__top"><div class="pc-stack" style="gap:2px">' +
      '<span class="pc-incident-row__id">' + esc(i.id) + "</span>" +
      '<h3 class="pc-incident-card__title">' + esc(i.title) + "</h3></div>" +
      '<div class="pc-incident-row__badges">' + A.severityBadge(i.severity) + A.statusBadge(i.status) + "</div></div>" +
      '<div class="pc-incident-card__meta">' +
      "<span>" + A.typeBadge(i.type) + "</span>" +
      "<span>📍 " + esc(i.location) + "</span>" +
      "<span>👥 " + esc(i.victimCount) + " · " + esc(D.conditionLabel(i.victimCondition)) + "</span>" +
      "<span>🚑 " + esc(i.assignedUnit || D.UNASSIGNED_LABEL) + "</span>" +
      '<span title="' + esc(i.createdAt) + '">🕒 ' + esc(D.timeAgo(i.createdAt)) + "</span>" +
      "</div>" +
      (i.latestNote ? '<p class="pc-incident-card__note">💬 ' + esc(i.latestNote) + "</p>" : "") +
      '<div class="pc-incident-card__actions">' +
      '<label class="pc-inline-field">Unit <select class="pc-select pc-select--sm" data-action="assign" data-id="' + esc(i.id) + '" aria-label="Assign unit for ' + esc(i.id) + '">' +
      unitOptions(i.assignedUnit, i.id) + "</select></label>" +
      '<label class="pc-inline-field">Status <select class="pc-select pc-select--sm" data-action="status" data-id="' + esc(i.id) + '" aria-label="Status for ' + esc(i.id) + '">' +
      statusOptions(i.status) + "</select></label>" +
      '<span class="pc-spacer"></span>' +
      '<button type="button" class="pc-btn pc-btn--sm" data-action="edit" data-id="' + esc(i.id) + '">Edit</button>' +
      '<button type="button" class="pc-btn pc-btn--sm pc-btn--danger" data-action="delete" data-id="' + esc(i.id) + '">Delete</button>' +
      "</div></article>";
  }

  function renderList() {
    var list = visibleIncidents();
    $("#list-count").textContent = list.length + " of " + state.all.length + " shown";
    if (!list.length) {
      $("#incident-list").innerHTML = '<div class="pc-empty"><span class="pc-empty__icon">🗂️</span>' +
        (state.all.length ? "No incidents match these filters." : "No incidents yet. Create the first one.") + "</div>";
      return;
    }
    $("#incident-list").innerHTML = list.map(incidentCard).join("");
  }

  function renderUnits() {
    var free = state.units.filter(function (u) { return u.available; }).length;
    $("#units-summary").textContent = free + " of " + state.units.length + " available";
    $("#unit-board").innerHTML = state.units.map(function (u) {
      return '<div class="pc-unit' + (u.available ? "" : " is-busy") + '" data-unit="' + esc(u.name) + '">' +
        '<div><div class="pc-unit__name">' + esc(u.name) + "</div>" +
        '<div class="pc-unit__meta">' + esc(u.callsign) + " · " + esc(u.unitType) +
        (u.activeIncidentIds.length ? " · on " + esc(u.activeIncidentIds.join(", ")) : "") + "</div></div>" +
        A.availabilityBadge(u.available) + "</div>";
    }).join("");
  }

  function findCenter(id) {
    return state.centers.filter(function (c) { return c.id === id; })[0] || null;
  }

  function evacBadge(status) {
    return '<span class="pc-evac-status pc-evac-status--' + esc(String(status).toLowerCase().replace(/\s+/g, "-")) + '">' + esc(status) + "</span>";
  }

  function renderCenters() {
    var open = state.centers.filter(function (c) { return c.status !== "Full"; }).length;
    $("#evac-summary").textContent = open + " of " + state.centers.length + " accepting";
    $("#evac-board").innerHTML = state.centers.length ? state.centers.map(function (c) {
      return '<div class="pc-unit" data-center="' + esc(c.id) + '"><div style="flex:1;min-width:0">' +
        '<div class="pc-unit__name">' + esc(c.name) + "</div>" +
        '<div class="pc-unit__meta">' + esc(c.currentOccupancy) + " / " + esc(c.capacity) + " · " + esc(c.availableSlots) + " free" +
        (c.incomingIncidentIds.length ? " · incoming " + esc(c.incomingIncidentIds.join(", ")) : "") + "</div>" +
        '<div class="pc-capacity"><span style="width:' + Math.min(100, c.occupancyPercent) + "%;background:" +
        (c.status === "Full" ? "#dc2626" : c.status === "Near Full" ? "#d97706" : "#16a34a") + '"></span></div></div>' +
        evacBadge(c.status) + "</div>";
    }).join("") : '<div class="pc-muted pc-small">No evacuation centers loaded</div>';
  }

  function centerOptions(selectedId) {
    return '<option value="">— No destination —</option>' + state.centers.map(function (c) {
      return '<option value="' + esc(c.id) + '"' + (c.id === selectedId ? " selected" : "") + (c.status === "Full" && c.id !== selectedId ? " disabled" : "") + ">" +
        esc(c.name + " — " + c.status + " · " + c.availableSlots + " free") + "</option>";
    }).join("");
  }

  // ---------------------------------------------------------------------------
  // Drawer
  // ---------------------------------------------------------------------------

  function openDrawer(id) {
    state.selectedId = id;
    $("#drawer").classList.add("is-open");
    $("#drawer").setAttribute("aria-hidden", "false");
    $("#drawer-backdrop").classList.add("is-open");
    renderDrawer();
    renderList();
    M.update(state.all, id);
    M.focus(id);
    var close = $("#drawer [data-drawer-close]");
    if (close) close.focus();
  }

  function closeDrawer() {
    state.selectedId = null;
    $("#drawer").classList.remove("is-open");
    $("#drawer").setAttribute("aria-hidden", "true");
    $("#drawer-backdrop").classList.remove("is-open");
    renderList();
    M.update(state.all, null);
  }

  function fact(label, value) {
    return '<div class="pc-fact"><span class="pc-fact__label">' + esc(label) + '</span><span class="pc-fact__value">' + value + "</span></div>";
  }

  function renderDrawer() {
    var drawer = $("#drawer");
    var i = state.selectedId ? findIncident(state.selectedId) : null;
    if (!i) { drawer.innerHTML = ""; return; }

    // Keep a half-typed note and the focus across live refreshes.
    var noteBox = $("#drawer-note");
    var draft = noteBox ? noteBox.value : "";
    var hadFocus = noteBox && document.activeElement === noteBox;
    if (isEditingInside(drawer)) return;

    var steps = ["pending"].concat(D.RESPONDER_FLOW);
    drawer.innerHTML =
      '<header class="pc-drawer__header">' +
      '<div class="pc-drawer__title-row"><div class="pc-stack" style="gap:4px">' +
      '<span class="pc-incident-row__id">' + esc(i.id) + "</span>" +
      '<h2 id="drawer-title" class="pc-drawer__title">' + esc(i.title) + "</h2></div>" +
      '<button type="button" class="pc-btn pc-btn--ghost pc-btn--icon" data-drawer-close aria-label="Close details">×</button></div>' +
      '<div class="pc-row">' + A.severityBadge(i.severity) + A.statusBadge(i.status) + A.typeBadge(i.type) + "</div>" +
      "</header>" +
      '<div class="pc-drawer__body">' +
      '<section class="pc-drawer__section"><span class="pc-panel__title">Progress · click a step to override</span>' +
      A.stepper(i.status, { steps: steps, clickable: true }) + "</section>" +
      '<section class="pc-drawer__section"><div class="pc-facts">' +
      fact("Location", esc(i.location)) +
      fact("Victims", esc(i.victimCount) + " · " + esc(D.conditionLabel(i.victimCondition))) +
      fact("Assigned unit", esc(i.assignedUnit || D.UNASSIGNED_LABEL)) +
      fact("Evacuation center", i.targetEvacCenterId && findCenter(i.targetEvacCenterId)
        ? esc(findCenter(i.targetEvacCenterId).name) + " " + evacBadge(findCenter(i.targetEvacCenterId).status) : "—") +
      fact("Reported by", esc(i.reporter || "—")) +
      fact("Created", esc(D.formatDateTime(i.createdAt))) +
      fact("Last update", esc(D.formatDateTime(i.updatedAt)) + " · " + esc(D.timeAgo(i.updatedAt))) +
      "</div>" +
      (i.coordinates ? '<div class="pc-small">' + A.mapsLink(i.coordinates) + "</div>" : '<div class="pc-small pc-muted">No coordinates</div>') +
      "</section>" +
      '<section class="pc-drawer__section"><label class="pc-panel__title" for="drawer-unit">Assign unit</label>' +
      '<select id="drawer-unit" class="pc-select" data-action="assign" data-id="' + esc(i.id) + '">' + unitOptions(i.assignedUnit, i.id) + "</select></section>" +
      '<section class="pc-drawer__section"><label class="pc-panel__title" for="drawer-evac">Evacuation destination</label>' +
      '<div class="pc-evac-row"><select id="drawer-evac" class="pc-select" data-action="evac" data-id="' + esc(i.id) + '">' + centerOptions(i.targetEvacCenterId) + "</select>" +
      '<button type="button" class="pc-btn" data-action="evac-nearest" data-id="' + esc(i.id) + '"' + (i.coordinates ? "" : " disabled") +
      ' title="' + (i.coordinates ? "Pick the nearest center that is not full" : "Add coordinates first") + '">Nearest</button></div>' +
      '<span class="pc-hint">Full centers cannot be picked. The route shows on the map once the unit is on scene.</span></section>' +
      '<section class="pc-drawer__section"><span class="pc-panel__title">Field notes (' + i.notes.length + ")</span>" +
      '<form id="drawer-note-form" class="pc-note-composer">' +
      '<textarea id="drawer-note" class="pc-textarea" maxlength="5000" placeholder="Add a timestamped note…" aria-label="New note"></textarea>' +
      '<div class="pc-row pc-row--between"><span class="pc-hint">Notes are added to the history, never overwritten.</span>' +
      '<button id="drawer-note-submit" type="submit" class="pc-btn pc-btn--primary pc-btn--sm">Add note</button></div></form>' +
      A.notesList(i.notes) + "</section>" +
      '<section class="pc-drawer__section"><span class="pc-panel__title">Status timeline (' + i.timeline.length + ")</span>" +
      A.timelineList(i.timeline) + "</section>" +
      "</div>" +
      '<footer class="pc-drawer__footer">' +
      '<button type="button" class="pc-btn" data-action="edit" data-id="' + esc(i.id) + '">Edit details</button>' +
      '<span class="pc-topbar__spacer"></span>' +
      '<button type="button" class="pc-btn pc-btn--danger" data-action="delete" data-id="' + esc(i.id) + '">Delete</button>' +
      "</footer>";

    var box = $("#drawer-note");
    box.value = draft;
    if (hadFocus) { box.focus(); box.setSelectionRange(draft.length, draft.length); }
  }

  // ---------------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------------

  function handleAssign(id, value, sel) {
    var inc = findIncident(id);
    if (!inc) return Promise.resolve();
    var unit = value || null;
    var others = unit ? busyElsewhere(unit, id) : [];
    var ask = others.length
      ? A.confirm({
        title: unit + " is busy",
        message: unit + " is already working " + others.join(", ") + ". Assign it to " + id + " as well?",
        confirmText: "Assign anyway",
      })
      : Promise.resolve(true);
    return ask.then(function (ok) {
      if (!ok) {
        if (sel) { sel.value = inc.assignedUnit || ""; sel.blur(); }
        pendingRender = false;
        render();
        return;
      }
      return D.assignUnit(id, unit, { allowBusy: others.length > 0 }).then(function (updated) {
        flash(id);
        A.toast(unit ? id + " assigned to " + unit + " (" + D.statusLabel(updated.status) + ")" : id + " is now unassigned (back to Pending)",
          unit ? "success" : "warning");
        return refresh();
      });
    }).catch(function (err) { A.toast(err.message, "error"); return refresh(); });
  }

  function handleStatus(id, status) {
    var inc = findIncident(id);
    if (!inc || inc.status === status) return Promise.resolve();
    return D.updateStatus(id, status, { reason: "Status set by dispatcher" }).then(function () {
      flash(id);
      A.toast(id + ": " + D.statusLabel(inc.status) + " → " + D.statusLabel(status), status === "resolved" ? "success" : "info");
      return refresh();
    }).catch(function (err) { A.toast(err.message, "error"); return refresh(); });
  }

  function handleEvac(id, value, nearest) {
    var p = nearest
      ? D.assignEvacCenter(id, null, { nearest: true })
      : D.assignEvacCenter(id, value === "" ? null : Number(value));
    return p.then(function (res) {
      flash(id);
      A.toast(res.center ? id + " → " + res.center.name + " (" + res.center.availableSlots + " free)" : id + ": evacuation destination cleared",
        res.center ? "success" : "warning");
      return refresh();
    }).catch(function (err) { A.toast(err.message, "error"); return refresh(); });
  }

  function handleDelete(id) {
    var inc = findIncident(id);
    if (!inc) return;
    A.confirm({
      title: "Delete " + id + "?",
      message: "“" + inc.title + "” will be removed together with its " + inc.notes.length + " notes and " +
        inc.timeline.length + " timeline entries. This cannot be undone.",
      confirmText: "Delete incident",
      danger: true,
    }).then(function (ok) {
      if (!ok) return;
      return D.deleteIncident(id).then(function () {
        if (state.selectedId === id) closeDrawer();
        A.toast(id + " deleted", "success");
        return refresh();
      });
    }).catch(function (err) { A.toast(err.message, "error"); });
  }

  function handleNote(form) {
    var box = $("#drawer-note");
    var text = box.value.trim();
    if (!text) { A.toast("Type a note first.", "warning"); box.focus(); return; }
    var id = state.selectedId;
    A.withButton($("#drawer-note-submit"), function () {
      return D.addNote(id, text).then(function () {
        box.value = "";
        A.toast("Note added to " + id, "success");
        return refresh();
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Create / edit modal
  // ---------------------------------------------------------------------------

  function fillSelect(sel, values, labelFn) {
    sel.innerHTML = values.map(function (v) { return '<option value="' + esc(v) + '">' + esc(labelFn(v)) + "</option>"; }).join("");
  }

  function openForm(id) {
    var form = $("#incident-form");
    var inc = id ? findIncident(id) : null;
    state.editingId = inc ? inc.id : null;
    form.reset();
    fillSelect(form.type, D.INCIDENT_TYPES, D.typeLabel);
    fillSelect(form.severity, D.SEVERITY_LEVELS, D.severityLabel);
    fillSelect(form.victimCondition, D.VICTIM_CONDITIONS, D.conditionLabel);
    form.assignedUnit.innerHTML = unitOptions(null, null);
    A.$$("[data-create-only]", form).forEach(function (el) { el.hidden = !!inc; });
    $("#incident-modal-title").textContent = inc ? "Edit " + inc.id : "New incident";
    $("#incident-submit").textContent = inc ? "Save changes" : "Create incident";
    if (inc) {
      form.title.value = inc.title;
      form.type.value = inc.type;
      form.severity.value = inc.severity;
      form.location.value = inc.location;
      form.victimCount.value = inc.victimCount;
      form.victimCondition.value = inc.victimCondition;
      form.lat.value = inc.coordinates ? inc.coordinates.lat : "";
      form.lng.value = inc.coordinates ? inc.coordinates.lng : "";
      form.reporter.value = inc.reporter;
    } else {
      form.severity.value = "medium";
      form.type.value = "other";
      form.victimCondition.value = "unknown";
      form.victimCount.value = 0;
    }
    A.openModal($("#incident-modal"));
    if (!picker && G && G.available()) picker = G.createPicker($("#f-picker"), form.lat, form.lng);
    if (picker) picker.refresh();
    else $("#f-picker").innerHTML = '<div class="pc-map__fallback">Map unavailable offline: type the coordinates instead.</div>';
  }

  function readForm(form) {
    var hasCoords = form.lat.value !== "" || form.lng.value !== "";
    return {
      title: form.title.value,
      type: form.type.value,
      severity: form.severity.value,
      location: form.location.value,
      victimCount: form.victimCount.value,
      victimCondition: form.victimCondition.value,
      coordinates: hasCoords ? { lat: form.lat.value, lng: form.lng.value } : null,
      reporter: form.reporter.value,
    };
  }

  function submitForm(e) {
    e.preventDefault();
    var form = e.target;
    var data = readForm(form);
    var btn = $("#incident-submit");
    A.$$(".pc-field.is-invalid", form).forEach(function (f) { f.classList.remove("is-invalid"); });
    ["title", "location"].forEach(function (name) {
      if (!form[name].value.trim()) form[name].closest(".pc-field").classList.add("is-invalid");
    });

    if (state.editingId) {
      var id = state.editingId;
      A.withButton(btn, function () {
        return D.updateIncidentDetails(id, data).then(function () {
          A.closeModal($("#incident-modal"));
          flash(id);
          A.toast(id + " updated", "success");
          return refresh();
        });
      });
      return;
    }

    data.assignedUnit = form.assignedUnit.value || null;
    data.note = form.note.value;
    var others = data.assignedUnit ? busyElsewhere(data.assignedUnit, null) : [];
    var ask = others.length
      ? A.confirm({ title: data.assignedUnit + " is busy", message: data.assignedUnit + " is already working " + others.join(", ") +
        ". Assign the new incident to it anyway?", confirmText: "Assign anyway" })
      : Promise.resolve(true);
    ask.then(function (ok) {
      if (!ok) return;
      return A.withButton(btn, function () {
        return D.createIncident(data, { allowBusy: others.length > 0 }).then(function (inc) {
          A.closeModal($("#incident-modal"));
          flash(inc.id);
          A.toast("Created " + inc.id + (inc.assignedUnit ? " · assigned to " + inc.assignedUnit : " · waiting for a unit"), "success");
          state.filters.status = "all";
          return refresh();
        });
      });
    });
  }

  // ---------------------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------------------

  function bindEvents() {
    $("#search").addEventListener("input", D.debounce(function (e) {
      state.filters.search = e.target.value;
      renderList();
    }, 120));
    $("#sort").addEventListener("change", function (e) { state.sort = e.target.value; renderList(); });
    $("#status-tabs").addEventListener("click", function (e) {
      var tab = e.target.closest("[data-status-tab]");
      if (!tab) return;
      state.filters.status = tab.getAttribute("data-status-tab");
      renderTabs();
      renderList();
    });
    $("#severity-chips").addEventListener("click", function (e) {
      var chip = e.target.closest("[data-severity-chip]");
      if (!chip) return;
      state.filters.severity = chip.getAttribute("data-severity-chip");
      renderSeverityChips();
      renderList();
    });
    $("#new-incident-btn").addEventListener("click", function () { openForm(null); });

    // Incident list + drawer share the same delegated handlers.
    [$("#incident-list"), $("#drawer")].forEach(function (region) {
      region.addEventListener("change", function (e) {
        var sel = e.target.closest("select[data-action]");
        if (!sel) return;
        var id = sel.getAttribute("data-id");
        sel.blur(); // the choice is made: let live refreshes redraw this card again
        pendingRender = false;
        if (sel.getAttribute("data-action") === "assign") handleAssign(id, sel.value, sel);
        if (sel.getAttribute("data-action") === "status") handleStatus(id, sel.value);
        if (sel.getAttribute("data-action") === "evac") handleEvac(id, sel.value, false);
      });
      region.addEventListener("click", function (e) {
        var btn = e.target.closest("button[data-action]");
        if (btn) {
          var id = btn.getAttribute("data-id");
          if (btn.getAttribute("data-action") === "edit") openForm(id);
          if (btn.getAttribute("data-action") === "delete") handleDelete(id);
          if (btn.getAttribute("data-action") === "evac-nearest") A.withButton(btn, function () { return handleEvac(id, null, true); });
          return;
        }
        var step = e.target.closest("[data-set-status]");
        if (step && state.selectedId) { handleStatus(state.selectedId, step.getAttribute("data-set-status")); return; }
        if (e.target.closest("[data-drawer-close]")) { closeDrawer(); return; }
        if (e.target.closest("select, input, textarea, a, label")) return;
        var card = e.target.closest(".pc-incident-card");
        if (card) openDrawer(card.getAttribute("data-id"));
      });
    });
    $("#incident-list").addEventListener("keydown", function (e) {
      var card = e.target.closest && e.target.closest(".pc-incident-card");
      if (card && e.target === card && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openDrawer(card.getAttribute("data-id")); }
    });
    $("#drawer").addEventListener("submit", function (e) {
      if (e.target.id === "drawer-note-form") { e.preventDefault(); handleNote(e.target); }
    });
    $("#drawer-backdrop").addEventListener("click", closeDrawer);
    document.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && state.selectedId && !document.querySelector("dialog[open]")) closeDrawer();
    });
    $("#ops-map-fit").addEventListener("click", function () { M.fitAll(); });

    $("#incident-form").addEventListener("submit", submitForm);
    A.$$("[data-close-modal]").forEach(function (b) {
      b.addEventListener("click", function () { A.closeModal($("#incident-modal")); });
    });
  }

  // ---------------------------------------------------------------------------
  // Start
  // ---------------------------------------------------------------------------

  A.guardPage("admin").then(function (user) {
    state.user = user;
    A.renderUserChip($("#user-chip"), user);
    A.bindLogout($("#logout-btn"));
    A.modePill($("#mode-pill"));
    if (!M.init({ el: $("#ops-map"), legendEl: $("#ops-map-legend"), onOpenIncident: openDrawer })) {
      $("#ops-map-status").textContent = "map offline";
    }
    bindEvents();
    A.onLiveChange(function (e) { refresh({ remote: e.source !== "local-write" }); });
    setInterval(function () { if (!document.hidden && !isEditingInside($("#incident-list"))) renderList(); }, 60000); // keep "x min ago" fresh
    return refresh();
  }).catch(function (err) {
    if (err && err.message !== "redirect" && err.message !== "offline") A.toast(err.message, "error");
  });
})();
