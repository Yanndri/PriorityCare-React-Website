/* =============================================================================
 * PriorityCare · Field responder terminal (responder.html)
 * Needs js/api-client.js (PCData), js/app.js (PCApp), js/geo.js and
 * js/responder-nav.js (map, GPS sharing, evacuation routing).
 *
 * Shows the logged-in responder's unit and its assignments, a step-by-step
 * status flow (Assigned → En Route → On Scene → Rescue in Progress → Resolved),
 * quick note chips, a note form and the incident's timeline. Live refresh.
 *
 * Incoming: resident SOS reports that no unit has yet ("Needs help"), with a
 * siren + toast + vibration when a new one arrives, map markers, and a
 * "Respond / Claim" button that self-assigns the unit and starts the route.
 * ===========================================================================*/
(function () {
  "use strict";

  var D = window.PCData;
  var A = window.PCApp;
  var $ = A.$;
  var esc = A.esc;

  var state = {
    user: null,
    mine: [],        // every incident assigned to this unit (incl. resolved)
    active: [],      // not resolved, most urgent first
    selectedId: null,
    loaded: false,
    incoming: [],    // pending, no unit (newest first)
    others: [],      // active, assigned to another unit
    claiming: null,
  };

  function current() {
    return state.active.filter(function (i) { return i.id === state.selectedId; })[0] || null;
  }

  // ---------------------------------------------------------------------------
  // Data
  // ---------------------------------------------------------------------------

  function refresh(options) {
    var remote = options && options.remote;
    return D.listIncidents().then(function (all) {
      var unit = state.user.unitName;
      var list = all.filter(function (i) { return i.assignedUnit === unit; });
      var incoming = all.filter(function (i) { return i.status === "pending" && !i.assignedUnit; })
        .sort(function (a, b) { return Date.parse(b.createdAt) - Date.parse(a.createdAt); });
      var others = all.filter(function (i) { return i.assignedUnit && i.assignedUnit !== unit && D.isActiveStatus(i.status); });
      if (state.loaded) announceIncoming(state.incoming, incoming, all);
      state.incoming = incoming;
      state.others = others;
      var active = list.filter(function (i) { return i.status !== "resolved"; }).sort(function (a, b) {
        return (D.SEVERITY_RANK[b.severity] - D.SEVERITY_RANK[a.severity]) || (Date.parse(a.createdAt) - Date.parse(b.createdAt));
      });
      if (remote && state.loaded) announce(state.active, active);
      state.mine = list;
      state.active = active;
      if (!current()) state.selectedId = active.length ? active[0].id : null;
      state.loaded = true;
      render();
    }).catch(function (err) { A.toast("Could not load assignments: " + err.message, "error"); });
  }

  /** Siren + toast + vibration for each new SOS; a note when one we saw is taken by someone else. */
  function announceIncoming(before, after, all) {
    var had = {};
    before.forEach(function (i) { had[i.id] = true; });
    var fresh = after.filter(function (i) { return !had[i.id]; });
    if (fresh.length) {
      var me = state.navReady ? window.PCResponderNav.getPosition() : null;
      fresh.forEach(function (i) {
        var far = me && i.coordinates ? " · " + window.PCGeo.formatKm(D.distanceKm(me, i.coordinates)) + " away" : "";
        A.toast("🚨 New SOS " + i.id + ": " + i.title + " (" + D.severityLabel(i.severity) + ")" + far + ". Tap Respond to claim it.",
          "error", { timeout: 12000, className: "pc-toast--sos" });
      });
      A.alarm();
      if (navigator.vibrate) navigator.vibrate([400, 150, 400, 150, 400]);
      var panel = $("#incoming-panel");
      panel.classList.remove("is-alerting");
      void panel.offsetWidth; // restart the flash animation
      panel.classList.add("is-alerting");
    }
    var now = {};
    after.forEach(function (i) { now[i.id] = true; });
    before.forEach(function (i) {
      if (now[i.id]) return;
      var nowInc = all.filter(function (x) { return x.id === i.id; })[0];
      if (nowInc && nowInc.assignedUnit && nowInc.assignedUnit !== state.user.unitName) {
        A.toast(i.id + " is now handled by " + nowInc.assignedUnit + ".", "info");
      }
    });
  }

  function announce(before, after) {
    var had = {};
    before.forEach(function (i) { had[i.id] = i; });
    var now = {};
    after.forEach(function (i) {
      now[i.id] = true;
      if (!had[i.id]) {
        A.toast("New assignment " + i.id + ": " + i.title + " (" + D.severityLabel(i.severity) + ")", "warning", { timeout: 8000 });
        if (navigator.vibrate) navigator.vibrate([200, 100, 200]);
      } else if (had[i.id].status !== i.status) {
        A.toast("Dispatch set " + i.id + " to " + D.statusLabel(i.status), "info");
      }
    });
    before.forEach(function (i) {
      if (!now[i.id]) A.toast(i.id + " is no longer assigned to your unit.", "warning");
    });
  }

  // ---------------------------------------------------------------------------
  // Rendering
  // ---------------------------------------------------------------------------

  function render() {
    var busy = state.active.length > 0;
    $("#unit-status").innerHTML = A.availabilityBadge(!busy);
    renderIncoming();
    renderTabs();
    renderMission();
    renderNotes();
    renderResolved();
    if (window.PCResponderNav && state.navReady) {
      window.PCResponderNav.update(current());
      window.PCResponderNav.setIncoming(state.incoming);
    }
  }

  function renderIncoming() {
    var list = state.incoming;
    var count = $("#incoming-count");
    count.textContent = list.length;
    count.classList.toggle("is-hot", list.length > 0);
    $("#incoming-panel").classList.toggle("has-items", list.length > 0);
    var me = state.navReady ? window.PCResponderNav.getPosition() : null;
    $("#incoming-list").innerHTML = list.length ? list.map(function (i) {
      var dist = me && i.coordinates ? window.PCGeo.formatKm(D.distanceKm(me, i.coordinates)) + " away" : i.coordinates ? "" : "no GPS pin";
      var taking = state.claiming === i.id;
      return '<article class="pc-incoming-card pc-incoming-card--' + esc(i.severity) + '" data-testid="incoming-' + esc(i.id) + '">' +
        '<div class="pc-row pc-row--between"><span class="pc-incident-row__id">' + esc(i.id) + "</span>" +
        '<span class="pc-row">' + A.severityBadge(i.severity) + '<span class="pc-small pc-muted">' + esc(D.timeAgo(i.createdAt)) + "</span></span></div>" +
        '<strong class="pc-incoming-card__title">' + esc(i.title) + "</strong>" +
        '<span class="pc-small">📍 ' + esc(i.location) + (dist ? ' · <b data-testid="incoming-distance">' + esc(dist) + "</b>" : "") + "</span>" +
        '<span class="pc-small pc-muted">' + esc(D.typeLabel(i.type)) + " · " + esc(i.victimCount) + " victim(s) · " + esc(D.conditionLabel(i.victimCondition)) +
        (i.reporter ? " · " + esc(i.reporter) : "") + "</span>" +
        '<span class="pc-small pc-incoming-card__dispatch">⏳ Waiting for a unit · dispatch may also assign it</span>' +
        '<div class="pc-row">' +
        '<button type="button" class="pc-btn pc-btn--danger pc-incoming-card__claim" data-claim="' + esc(i.id) + '"' + (taking ? " disabled" : "") + ">" +
        (taking ? "Claiming…" : "🚑 Respond / Claim Incident") + "</button>" +
        (i.coordinates ? '<button type="button" class="pc-btn pc-btn--sm" data-focus="' + esc(i.id) + '">Show on map</button>' : "") +
        "</div></article>";
    }).join("")
      : '<div class="pc-empty pc-empty--compact"><span>✅ No unclaimed emergencies right now. New SOS reports will sound an alert.</span></div>';

    var others = state.others;
    $("#others-panel").hidden = !others.length;
    $("#others-count").textContent = others.length;
    $("#others-list").innerHTML = others.map(function (i) {
      return '<div class="pc-row pc-row--between pc-small"><span><span class="pc-incident-row__id">' + esc(i.id) + "</span> " + esc(i.title) + "</span>" +
        '<span class="pc-row">' + A.statusBadge(i.status) + '<span class="pc-muted">' + esc(i.assignedUnit) + "</span></span></div>";
    }).join("");
  }

  function renderTabs() {
    var nav = $("#mission-tabs");
    nav.hidden = state.active.length < 2;
    nav.innerHTML = state.active.map(function (i) {
      return '<button type="button" class="pc-mission-tab" role="tab" aria-selected="' + (i.id === state.selectedId) +
        '" data-select="' + esc(i.id) + '"><span class="pc-mission-tab__id">' + esc(i.id) + " · " + esc(D.statusLabel(i.status)) +
        '</span><span class="pc-mission-tab__title">' + esc(i.title) + "</span></button>";
    }).join("");
  }

  function fact(label, value) {
    return '<div class="pc-fact"><span class="pc-fact__label">' + esc(label) + '</span><span class="pc-fact__value">' + value + "</span></div>";
  }

  function renderMission() {
    var box = $("#mission");
    var i = current();
    $("#notes-panel").hidden = !i;
    $("#feed-panel").hidden = !i;
    if (!i) {
      box.innerHTML = '<div class="pc-empty"><span class="pc-empty__icon">📡</span>' +
        '<strong>Standing by</strong><span>No active assignment for ' + esc(state.user.unitName) +

        ". Claim an incoming SOS above, or wait for dispatch. New assignments appear here automatically.</span></div>";
      return;
    }
    var next = D.nextStatus(i.status);
    var action = next
      ? '<button id="next-step" type="button" class="pc-btn ' + (next === "resolved" ? "pc-btn--success" : "pc-btn--primary") +
        ' pc-next-step" data-next="' + esc(next) + '">' + esc(D.STATUS_ACTIONS[next] || "Next: " + D.statusLabel(next)) + " →</button>"
      : '<div class="pc-banner">Dispatch set this incident to ' + esc(D.statusLabel(i.status)) +
        ". Wait for dispatch to assign it again.</div>";

    box.innerHTML =
      '<div class="pc-row pc-row--between"><span class="pc-incident-row__id">' + esc(i.id) + "</span>" +
      '<span class="pc-row">' + A.severityBadge(i.severity) + A.statusBadge(i.status) + "</span></div>" +
      '<h1 class="pc-mission__title">' + esc(i.title) + "</h1>" +
      '<p class="pc-mission__loc">📍 ' + esc(i.location) + "</p>" +
      '<div class="pc-facts">' +
      fact("Type", esc(D.typeLabel(i.type))) +
      fact("Victims", esc(i.victimCount) + " · " + esc(D.conditionLabel(i.victimCondition))) +
      fact("Reported by", esc(i.reporter || "—")) +
      fact("Logged", esc(D.formatDateTime(i.createdAt)) + " · " + esc(D.timeAgo(i.createdAt))) +
      "</div>" +
      (i.coordinates ? '<div class="pc-small">' + A.mapsLink(i.coordinates) + "</div>" : "") +
      '<hr class="pc-divider">' +
      A.stepper(i.status, { vertical: true }) +
      action;
  }

  function renderNotes() {
    var i = current();
    if (!i) return;
    $("#notes-count").textContent = i.notes.length + " notes";
    $("#note-history").innerHTML = A.notesList(i.notes);
    $("#timeline").innerHTML = A.timelineList(i.timeline);
  }

  function renderResolved() {
    var done = state.mine.filter(function (i) { return i.status === "resolved"; });
    $("#resolved-count").textContent = done.length;
    $("#resolved-list").innerHTML = done.length
      ? done.map(function (i) {
        var last = i.timeline[i.timeline.length - 1];
        return '<div class="pc-card pc-row pc-row--between" style="background:#020617;border-color:#1e293b">' +
          '<span><span class="pc-incident-row__id">' + esc(i.id) + "</span> " + esc(i.title) + "</span>" +
          '<span class="pc-small pc-muted">' + esc(last ? D.timeAgo(last.timestamp) : "") + "</span></div>";
      }).join("")
      : '<p class="pc-small pc-muted">Nothing resolved yet.</p>';
  }

  // ---------------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------------

  function advance(btn) {
    var i = current();
    if (!i) return;
    var next = btn.getAttribute("data-next");
    var ask = next === "resolved"
      ? A.confirm({ title: "Mark " + i.id + " resolved?", message: "Confirm the rescue is complete. Dispatch will see it as Resolved.", confirmText: "Mark resolved" })
      : Promise.resolve(true);
    ask.then(function (ok) {
      if (!ok) return;
      return A.withButton(btn, function () {
        return D.advanceStatus(i.id).then(function (updated) {
          A.toast(i.id + " → " + D.statusLabel(updated.status), updated.status === "resolved" ? "success" : "info");
          return refresh();
        });
      });
    });
  }

  /** Self-assign this unit to an incoming emergency, then open its route. */
  function claim(id, btn) {
    var inc = state.incoming.filter(function (i) { return i.id === id; })[0];
    if (!inc) { A.toast(id + " is no longer waiting for a unit.", "warning"); return refresh(); }
    var ask = state.active.length
      ? A.confirm({
        title: "Take " + id + " as well?",
        message: "Your unit is already on " + state.active.map(function (i) { return i.id; }).join(", ") +
          ". Claiming adds " + id + " (" + inc.title + ") to your assignments.",
        confirmText: "Claim " + id,
      })
      : Promise.resolve(true);
    return ask.then(function (ok) {
      if (!ok) return;
      state.claiming = id;
      renderIncoming();
      return D.claimIncident(id).then(function () {
        A.toast("You claimed " + id + ". Dispatch can see it. Route to the resident is on the map.", "success", { timeout: 6000 });
        state.selectedId = id;
        state.claiming = null;
        return refresh().then(function () {
          var nav = $("#nav-panel");
          if (nav && !nav.hidden) nav.scrollIntoView({ behavior: "smooth", block: "start" });
        });
      }).catch(function (err) {
        state.claiming = null;
        A.toast("Could not claim " + id + ": " + err.message, "error");
        return refresh();
      });
    });
  }

  function sendNote(text, btn) {
    var i = current();
    if (!i) return Promise.resolve();
    var clean = String(text || "").trim();
    if (!clean) { A.toast("Type a note first.", "warning"); return Promise.resolve(); }
    return A.withButton(btn, function () {
      return D.addNote(i.id, clean).then(function () {
        A.toast("Note sent: " + clean, "success");
        if (btn && btn.classList.contains("pc-quick-note")) {
          btn.classList.add("is-sent");
          setTimeout(function () { btn.classList.remove("is-sent"); }, 900);
        }
        return refresh().then(function () { return true; });
      });
    });
  }

  function bindEvents() {
    $("#quick-notes").innerHTML = D.QUICK_NOTES.map(function (q) {
      return '<button type="button" class="pc-quick-note" data-quick="' + esc(q) + '">' + esc(q) + "</button>";
    }).join("");
    $("#quick-notes").addEventListener("click", function (e) {
      var chip = e.target.closest("[data-quick]");
      if (chip) sendNote(chip.getAttribute("data-quick"), chip);
    });
    $("#note-form").addEventListener("submit", function (e) {
      e.preventDefault();
      var box = $("#note-text");
      sendNote(box.value, $("#note-submit")).then(function (ok) { if (ok) box.value = ""; });
    });
    $("#mission").addEventListener("click", function (e) {
      var btn = e.target.closest("#next-step");
      if (btn) advance(btn);
    });
    $("#incoming-list").addEventListener("click", function (e) {
      var c = e.target.closest("[data-claim]");
      if (c) { claim(c.getAttribute("data-claim"), c); return; }
      var f = e.target.closest("[data-focus]");
      if (f && state.navReady && !window.PCResponderNav.focusIncoming(f.getAttribute("data-focus"))) A.toast("The map is not available.", "warning");
    });
    var sound = $("#sound-btn");
    function paintSound() {
      var on = A.soundEnabled();
      sound.textContent = on ? "🔔 Sound on" : "🔕 Sound off";
      sound.setAttribute("aria-pressed", String(on));
    }
    sound.addEventListener("click", function () {
      A.setSoundEnabled(!A.soundEnabled());
      paintSound();
      if (A.soundEnabled()) A.alarm(); // test beep (also unlocks audio)
    });
    paintSound();
    $("#mission-tabs").addEventListener("click", function (e) {
      var tab = e.target.closest("[data-select]");
      if (!tab) return;
      state.selectedId = tab.getAttribute("data-select");
      render();
    });
  }

  // ---------------------------------------------------------------------------
  // Start
  // ---------------------------------------------------------------------------

  A.guardPage("responder").then(function (user) {
    state.user = user;
    $("#unit-name").textContent = user.unitName || "No unit";
    $("#responder-name").textContent = user.fullName + " · @" + user.username;
    A.bindLogout($("#logout-btn"));
    A.modePill($("#mode-pill"));
    A.startClock($("#clock"));
    if (!user.unitName) {
      $("#mission").innerHTML = '<div class="pc-empty">Your account has no unit. Ask an admin to set unit_name in the users table.</div>';
      return;
    }
    bindEvents();
    try {
      window.PCResponderNav.init({
        onChanged: function () { return refresh(); },
        onClaim: function (id, btn) { return claim(id, btn); },
      });
      state.navReady = true;
    } catch (e) { A.toast("Navigation unavailable: " + e.message, "warning"); }
    A.onLiveChange(function (e) {
      if (state.navReady) window.PCResponderNav.reload();
      refresh({ remote: e.source !== "local-write" });
    });
    return refresh();
  }).catch(function (err) {
    if (err && err.message !== "redirect" && err.message !== "offline") A.toast(err.message, "error");
  });
})();
