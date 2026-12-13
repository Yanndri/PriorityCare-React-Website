/* =============================================================================
 * PriorityCare shared UI helpers (global `PCApp`) + the login page.
 * Needs js/api-client.js loaded first. No libraries.
 *
 *   PCApp.toast(message, tone)            tone: "success" | "info" | "warning" | "error"
 *   PCApp.guardPage("admin")              → Promise<user>; redirects to login / the right page
 *   PCApp.confirm({ title, message, ... }) → Promise<boolean>
 *   PCApp.statusBadge / severityBadge / availabilityBadge / typeBadge / roleBadge → HTML strings
 *   PCApp.stepper(status, options) / timelineList(timeline) / notesList(notes) → HTML strings
 *   PCApp.onLiveChange(fn)                 debounced re-render on any data change
 * ===========================================================================*/
(function (root) {
  "use strict";

  var D = root.PCData;
  var doc = root.document;
  var esc = D.escapeHtml;

  // ---------------------------------------------------------------------------
  // DOM helpers
  // ---------------------------------------------------------------------------

  function $(sel, scope) { return (scope || doc).querySelector(sel); }
  function $$(sel, scope) { return Array.prototype.slice.call((scope || doc).querySelectorAll(sel)); }

  function setLoading(btn, loading) {
    if (!btn) return;
    btn.disabled = !!loading;
    btn.classList.toggle("is-loading", !!loading);
  }

  /** Run an async action with the button disabled; toasts the error and resolves to undefined on failure. */
  function withButton(btn, work) {
    setLoading(btn, true);
    return Promise.resolve()
      .then(work)
      .catch(function (err) { toast(err.message || String(err), "error"); return undefined; })
      .then(function (result) { setLoading(btn, false); return result; });
  }

  function initials(name) {
    return String(name || "?").split(/\s+/).filter(Boolean).slice(0, 2).map(function (w) { return w[0].toUpperCase(); }).join("");
  }

  // ---------------------------------------------------------------------------
  // Toasts
  // ---------------------------------------------------------------------------

  var TOAST_ICONS = { success: "✓", info: "ℹ", warning: "!", error: "✕" };

  function toastStack() {
    var stack = $(".pc-toast-stack");
    if (!stack) {
      stack = doc.createElement("div");
      stack.className = "pc-toast-stack";
      stack.setAttribute("aria-live", "polite");
      stack.setAttribute("role", "status");
      doc.body.appendChild(stack);
    }
    return stack;
  }

  function toast(message, tone, options) {
    tone = TOAST_ICONS[tone] ? tone : "info";
    var ms = (options && options.timeout) || (tone === "error" ? 6000 : 3500);
    var el = doc.createElement("div");
    el.className = "pc-toast pc-toast--" + tone + (options && options.className ? " " + options.className : "");
    el.innerHTML = '<span class="pc-toast__icon">' + TOAST_ICONS[tone] + '</span>' +
      '<span class="pc-toast__msg">' + esc(message) + '</span>' +
      '<button type="button" class="pc-toast__close" aria-label="Dismiss notification">×</button>';
    function close() {
      if (!el.parentNode) return;
      el.classList.add("is-leaving");
      setTimeout(function () { if (el.parentNode) el.parentNode.removeChild(el); }, 200);
    }
    el.querySelector("button").addEventListener("click", close);
    var stack = toastStack();
    stack.appendChild(el);
    while (stack.children.length > 4) stack.removeChild(stack.firstChild);
    setTimeout(close, ms);
    return el;
  }

  // ---------------------------------------------------------------------------
  // Alert sound (Web Audio siren; no sound files). Browsers only allow audio
  // after the user has tapped the page once, so the context is unlocked on the
  // first tap / key press. The on/off choice is remembered in localStorage.
  // ---------------------------------------------------------------------------

  var audioCtx = null;
  var SOUND_KEY = "prioritycare.sound";

  function soundEnabled() {
    try { return root.localStorage.getItem(SOUND_KEY) !== "off"; } catch (e) { return true; }
  }
  function setSoundEnabled(on) {
    try { root.localStorage.setItem(SOUND_KEY, on ? "on" : "off"); } catch (e) { /* private mode */ }
  }
  function audio() {
    var Ctx = root.AudioContext || root.webkitAudioContext;
    if (!Ctx) return null;
    if (!audioCtx) { try { audioCtx = new Ctx(); } catch (e) { return null; } }
    if (audioCtx.state === "suspended" && audioCtx.resume) audioCtx.resume().catch(function () {});
    return audioCtx;
  }
  function unlockAudio() {
    function once() {
      audio();
      doc.removeEventListener("pointerdown", once, true);
      doc.removeEventListener("keydown", once, true);
    }
    doc.addEventListener("pointerdown", once, true);
    doc.addEventListener("keydown", once, true);
  }
  /** Three rising two-tone beeps. Returns true if it could play. */
  function alarm() {
    if (!soundEnabled()) return false;
    var ctx = audio();
    if (!ctx || ctx.state !== "running") return false;
    var t = ctx.currentTime + 0.02;
    for (var i = 0; i < 3; i++) {
      [880, 1320].forEach(function (freq, j) {
        var osc = ctx.createOscillator();
        var gain = ctx.createGain();
        var start = t + i * 0.42 + j * 0.16;
        osc.type = "square";
        osc.frequency.setValueAtTime(freq, start);
        gain.gain.setValueAtTime(0.0001, start);
        gain.gain.exponentialRampToValueAtTime(0.18, start + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.15);
        osc.connect(gain).connect(ctx.destination);
        osc.start(start);
        osc.stop(start + 0.16);
      });
    }
    return true;
  }
  unlockAudio();

  // ---------------------------------------------------------------------------
  // Badges + building blocks (HTML strings)
  // ---------------------------------------------------------------------------

  function badge(cls, label) {
    return '<span class="pc-badge ' + cls + '"><span class="pc-dot"></span>' + esc(label) + "</span>";
  }
  function statusBadge(status) { return badge("pc-badge--status-" + esc(status), D.statusLabel(status)); }
  function severityBadge(sev) { return badge("pc-badge--sev-" + esc(sev), D.severityLabel(sev)); }
  function availabilityBadge(available) {
    return badge(available ? "pc-badge--available" : "pc-badge--busy", available ? "Available" : "Busy");
  }
  function typeBadge(type) { return '<span class="pc-badge pc-badge--type">' + esc(D.typeLabel(type)) + "</span>"; }
  function roleBadge(role) { return badge("pc-badge--role-" + esc(role), D.ROLE_LABELS[role] || role); }

  /**
   * Progress stepper. options: { steps, vertical, clickable }.
   * Clickable steps carry data-set-status="<status>".
   */
  function stepper(status, options) {
    var o = options || {};
    var steps = o.steps || D.RESPONDER_FLOW;
    var current = steps.indexOf(status);
    var items = steps.map(function (step, i) {
      var cls = "pc-step" + (current >= 0 && i < current ? " is-done" : "") + (i === current ? " is-current" : "");
      var attrs = ' data-status="' + esc(step) + '"' + (i === current ? ' aria-current="step"' : "");
      var inner = '<span class="pc-step__bar"></span><span class="pc-step__label">' + esc(D.statusLabel(step)) + "</span>";
      if (o.clickable && i !== current) {
        return '<li class="' + cls + ' pc-step--clickable"' + attrs + '><button type="button" class="pc-btn--ghost" ' +
          'style="all:unset;display:grid;gap:6px;cursor:pointer" data-set-status="' + esc(step) + '" title="Set status to ' +
          esc(D.statusLabel(step)) + '">' + inner + "</button></li>";
      }
      return '<li class="' + cls + '"' + attrs + ">" + inner + "</li>";
    });
    return '<ol class="pc-stepper' + (o.vertical ? " pc-stepper--vertical" : "") + '" aria-label="Incident progress">' +
      items.join("") + "</ol>";
  }

  /** Newest first. */
  function timelineList(timeline) {
    if (!timeline || !timeline.length) return '<p class="pc-muted pc-small">No status changes yet.</p>';
    return '<ol class="pc-timeline">' + timeline.slice().reverse().map(function (e) {
      var text = e.fromStatus
        ? esc(D.statusLabel(e.fromStatus)) + " → <strong>" + esc(D.statusLabel(e.toStatus)) + "</strong>"
        : "Created as <strong>" + esc(D.statusLabel(e.toStatus)) + "</strong>";
      return '<li class="pc-timeline__item" data-status="' + esc(e.toStatus) + '">' +
        '<span class="pc-timeline__time" title="' + esc(e.timestamp) + '">' + esc(D.formatDateTime(e.timestamp)) +
        " · " + esc(D.timeAgo(e.timestamp)) + "</span>" +
        '<div class="pc-timeline__text">' + text + ' <span class="pc-muted">by ' + esc(e.changedBy) + "</span></div>" +
        (e.reason ? '<div class="pc-timeline__reason">' + esc(e.reason) + "</div>" : "") +
        "</li>";
    }).join("") + "</ol>";
  }

  /** Newest first. */
  function notesList(notes) {
    if (!notes || !notes.length) return '<p class="pc-muted pc-small">No notes yet.</p>';
    return '<div class="pc-notes">' + notes.slice().reverse().map(function (n) {
      return '<article class="pc-note"><div class="pc-note__meta"><span class="pc-note__author">' + esc(n.author) +
        '</span><time datetime="' + esc(n.createdAt) + '" title="' + esc(n.createdAt) + '">' +
        esc(D.formatDateTime(n.createdAt)) + " · " + esc(D.timeAgo(n.createdAt)) + "</time></div>" +
        '<p class="pc-note__text">' + esc(n.text) + "</p></article>";
    }).join("") + "</div>";
  }

  function modePill(el) {
    if (!el) return;
    var mode = D.getMode();
    el.className = "pc-mode pc-mode--" + (mode === "server" ? "supabase" : "local");
    el.textContent = mode === "server" ? "Live · MySQL" : mode === "local" ? "Demo · this browser" : "Offline";
    el.title = D.getStatus().reason;
  }

  function mapsLink(coords) {
    if (!coords) return "";
    var q = coords.lat + "," + coords.lng;
    return '<a class="pc-map-link" target="_blank" rel="noopener noreferrer" href="https://www.openstreetmap.org/?mlat=' +
      encodeURIComponent(coords.lat) + "&mlon=" + encodeURIComponent(coords.lng) + "#map=16/" + encodeURIComponent(coords.lat) +
      "/" + encodeURIComponent(coords.lng) + '">Open map ↗</a> <span class="pc-coords">' + esc(q) + "</span>";
  }

  // ---------------------------------------------------------------------------
  // Dialogs
  // ---------------------------------------------------------------------------

  function openModal(dialog) {
    if (!dialog) return;
    if (typeof dialog.showModal === "function") { if (!dialog.open) dialog.showModal(); }
    else dialog.setAttribute("open", "");
    var first = dialog.querySelector("[autofocus], input, select, textarea, button");
    if (first) setTimeout(function () { first.focus(); }, 30);
  }

  function closeModal(dialog) {
    if (!dialog) return;
    if (typeof dialog.close === "function" && dialog.open) dialog.close();
    else dialog.removeAttribute("open");
  }

  /** Promise<boolean>. options: { title, message, confirmText, danger } */
  function confirmDialog(options) {
    var o = options || {};
    return new Promise(function (resolve) {
      var dlg = doc.createElement("dialog");
      dlg.className = "pc-modal pc-modal--sm";
      dlg.innerHTML =
        '<form method="dialog" class="pc-modal__form">' +
        '<header class="pc-modal__header"><h2 class="pc-modal__title">' + esc(o.title || "Are you sure?") + "</h2></header>" +
        '<div class="pc-modal__body"><p>' + esc(o.message || "") + "</p></div>" +
        '<footer class="pc-modal__footer">' +
        '<button type="submit" class="pc-btn" value="cancel" data-testid="confirm-cancel">Cancel</button>' +
        '<button type="submit" class="pc-btn ' + (o.danger ? "pc-btn--danger" : "pc-btn--primary") +
        '" value="ok" data-testid="confirm-ok">' + esc(o.confirmText || "Confirm") + "</button>" +
        "</footer></form>";
      doc.body.appendChild(dlg);
      dlg.addEventListener("close", function () {
        resolve(dlg.returnValue === "ok");
        dlg.parentNode.removeChild(dlg);
      });
      openModal(dlg);
      var ok = dlg.querySelector('[value="ok"]');
      if (ok) setTimeout(function () { ok.focus(); }, 40);
    });
  }

  // ---------------------------------------------------------------------------
  // Page guard + top bar
  // ---------------------------------------------------------------------------

  var PAGE_FOR_ROLE = { admin: "admin.html", responder: "responder.html", resident: "resident.html" };

  function showOffline(reason) {
    doc.body.className = "";
    doc.body.innerHTML =
      '<main class="pc-offline"><div class="pc-offline__box">' +
      '<div class="pc-offline__icon">🔌</div><h1>Can\'t reach the PriorityCare server</h1>' +
      '<p class="pc-muted">' + esc(reason) + "</p>" +
      '<button type="button" class="pc-btn pc-btn--primary" onclick="location.reload()">Try again</button>' +
      "</div></main>";
  }

  /**
   * Make sure someone with `role` is logged in. Resolves to the user.
   * Not logged in → login page. Wrong role → that role's own page.
   */
  function guardPage(role) {
    return D.init().then(function (s) {
      if (s.mode === "offline") { showOffline(s.reason); throw new Error("offline"); }
      return D.getCurrentUser();
    }).then(function (user) {
      if (!user) { root.location.replace("index.html"); throw new Error("redirect"); }
      if (role && user.role !== role) { root.location.replace(PAGE_FOR_ROLE[user.role] || "index.html"); throw new Error("redirect"); }
      D.subscribe(function (e) {
        if (e.source === "auth" && e.eventType === "LOGGED_OUT" && !leaving) root.location.replace("index.html?expired=1");
      });
      return user;
    });
  }

  function renderUserChip(el, user) {
    if (!el || !user) return;
    el.innerHTML = '<span class="pc-user-chip__avatar" aria-hidden="true">' + esc(initials(user.fullName)) + "</span>" +
      '<span><span class="pc-user-chip__name">' + esc(user.fullName) + '</span><br><span class="pc-user-chip__role">' +
      esc(user.unitName ? user.unitName : D.ROLE_LABELS[user.role]) + "</span></span>";
  }

  var leaving = false; // set while logging out, so late 401s from map polling don't redirect twice

  function bindLogout(btn) {
    if (!btn) return;
    btn.addEventListener("click", function () {
      leaving = true;
      withButton(btn, function () {
        return D.logout().then(function () { root.location.replace("index.html"); });
      });
    });
  }

  /** Re-run fn (debounced) after any data change from this tab, other tabs or other devices. */
  function onLiveChange(fn, ms) {
    var run = D.debounce(fn, ms === undefined ? 150 : ms);
    return D.subscribe(function (e) { if (e.source !== "auth" && e.source !== "location") run(e); });
  }

  function startClock(el) {
    if (!el) return;
    function tick() { el.textContent = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" }); }
    tick();
    setInterval(tick, 1000);
  }

  // ---------------------------------------------------------------------------
  // Login page (index.html)
  // ---------------------------------------------------------------------------

  function initLoginPage() {
    var form = $("#login-form");
    var user = $("#login-username");
    var pass = $("#login-password");
    var submit = $("#login-submit");
    var error = $("#login-error");
    var preview = $("#login-preview");

    function updatePreview() {
      var acc = D.DEMO_ACCOUNTS.filter(function (a) { return a.username === user.value.trim(); })[0];
      preview.innerHTML = acc
        ? "Signs in as " + roleBadge(acc.role) + (acc.unitName ? ' <span class="pc-badge pc-badge--outline">' + esc(acc.unitName) + "</span>" : "")
        : '<span class="pc-muted">Admins open the dispatch dashboard; responders open the field terminal.</span>';
    }

    function go(u) {
      toast("Welcome, " + u.fullName + "!", "success");
      root.location.replace(PAGE_FOR_ROLE[u.role] || "index.html");
    }

    function doLogin(username, password) {
      error.textContent = "";
      return withButton(submit, function () {
        return D.login(username, password).then(go, function (err) {
          error.textContent = err.message;
          pass.select();
          throw err;
        });
      });
    }

    form.addEventListener("submit", function (e) {
      e.preventDefault();
      doLogin(user.value, pass.value);
    });
    user.addEventListener("input", updatePreview);
    $$("[data-demo]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        var acc = D.DEMO_ACCOUNTS.filter(function (a) { return a.username === btn.getAttribute("data-demo"); })[0];
        if (!acc) return;
        user.value = acc.username;
        pass.value = acc.password;
        updatePreview();
        doLogin(acc.username, acc.password);
      });
    });
    updatePreview();

    if (/[?&]expired=1/.test(root.location.search)) toast("Your session ended. Please log in again.", "warning");

    D.init().then(function (s) {
      modePill($("#mode-pill"));
      if (s.mode === "offline") {
        error.textContent = s.reason;
        submit.disabled = true;
        return null;
      }
      return D.getCurrentUser();
    }).then(function (u) {
      if (u) root.location.replace(PAGE_FOR_ROLE[u.role]); // already logged in
    }).catch(function (err) { error.textContent = err.message; });
  }

  // ---------------------------------------------------------------------------
  // Export
  // ---------------------------------------------------------------------------

  root.PCApp = {
    $: $, $$: $$, esc: esc,
    toast: toast, setLoading: setLoading, withButton: withButton,
    alarm: alarm, soundEnabled: soundEnabled, setSoundEnabled: setSoundEnabled,
    statusBadge: statusBadge, severityBadge: severityBadge, availabilityBadge: availabilityBadge,
    typeBadge: typeBadge, roleBadge: roleBadge,
    stepper: stepper, timelineList: timelineList, notesList: notesList, mapsLink: mapsLink,
    modePill: modePill, openModal: openModal, closeModal: closeModal, confirm: confirmDialog,
    guardPage: guardPage, renderUserChip: renderUserChip, bindLogout: bindLogout,
    onLiveChange: onLiveChange, startClock: startClock, initials: initials,
  };

  if (doc && doc.body && doc.body.getAttribute("data-page") === "login") initLoginPage();
})(window);
