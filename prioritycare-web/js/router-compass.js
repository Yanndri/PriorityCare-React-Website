/* =============================================================================
 * PriorityCare · Connected Router Compass & Distance Navigator (global `PCCompass`)
 * Plain JavaScript, no libraries. Reusable on any page (responder, resident,
 * field view): mount it into an element and feed it positions.
 *
 *   var c = PCCompass.mount(el, { onToast })     builds the dial + controls inside el
 *   c.update({ position: { lat, lng } | null, router: { name, lat, lng, maxRangeMeters } | null })
 *
 * Math helpers (pure, also usable on their own):
 *   PCCompass.distanceMeters(a, b)   great-circle distance (haversine)
 *   PCCompass.bearing(a, b)          initial bearing 0–359.9° (0 = North, 90 = East)
 *   PCCompass.cardinal(deg)          "N", "NE", "E", … (8 points)
 *   PCCompass.turn(heading, target)  signed difference −180…180 (+ = turn right)
 *   PCCompass.signalPercent(d, range) 0–100 %
 *
 * Heading comes from the phone's compass (DeviceOrientationEvent:
 * webkitCompassHeading on iPhone, deviceorientationabsolute on Android) after
 * the user taps "Enable Live Compass". Without a sensor (desktop) the manual
 * heading slider sets it.
 * ===========================================================================*/
(function (root) {
  "use strict";

  var ON_BEARING_DEG = 10;
  var ARRIVED_M = 10;
  var POINTS = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];

  function rad(d) { return d * Math.PI / 180; }
  function deg(r) { return r * 180 / Math.PI; }
  function norm(d) { d = d % 360; return d < 0 ? d + 360 : d; }

  function distanceMeters(a, b) {
    var R = 6371000;
    var dLat = rad(b.lat - a.lat);
    var dLng = rad(b.lng - a.lng);
    var h = Math.pow(Math.sin(dLat / 2), 2) + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.pow(Math.sin(dLng / 2), 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
  }

  function bearing(a, b) {
    var y = Math.sin(rad(b.lng - a.lng)) * Math.cos(rad(b.lat));
    var x = Math.cos(rad(a.lat)) * Math.sin(rad(b.lat)) - Math.sin(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.cos(rad(b.lng - a.lng));
    return norm(deg(Math.atan2(y, x)));
  }

  function cardinal(d) { return POINTS[Math.round(norm(d) / 45) % 8]; }

  function turn(heading, target) {
    var t = norm(target - heading);
    return t > 180 ? t - 360 : t;
  }

  function signalPercent(distanceM, rangeM) {
    if (!(rangeM > 0)) return 0;
    if (distanceM <= ARRIVED_M) return 100;
    return Math.max(0, Math.min(100, Math.round((1 - distanceM / rangeM) * 100)));
  }

  function label(d) { return cardinal(d) + " " + Math.round(norm(d)) % 360 + "°"; }

  function esc(s) {
    return String(s === null || s === undefined ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  // ---------------------------------------------------------------------------
  // Dial (SVG): the card rotates so N points to real north; the needle points to the router.
  // ---------------------------------------------------------------------------

  function dialSvg() {
    var ticks = "";
    for (var i = 0; i < 360; i += 10) {
      var major = i % 90 === 0, mid = i % 30 === 0;
      ticks += '<line x1="100" y1="' + (major ? 14 : 16) + '" x2="100" y2="' + (major ? 28 : mid ? 24 : 21) +
        '" transform="rotate(' + i + ' 100 100)" class="pc-compass__tick' + (major ? " is-major" : "") + '"/>';
      if (mid && !major) ticks += '<text x="100" y="38" transform="rotate(' + i + ' 100 100)" class="pc-compass__deg">' + i + "</text>";
    }
    var letters = [["N", 0], ["E", 90], ["S", 180], ["W", 270]].map(function (l) {
      return '<text x="100" y="46" transform="rotate(' + l[1] + ' 100 100)" class="pc-compass__letter' + (l[0] === "N" ? " is-north" : "") + '">' + l[0] + "</text>";
    }).join("");
    return '<svg viewBox="0 0 200 200" class="pc-compass__svg" aria-hidden="true">' +
      '<circle cx="100" cy="100" r="96" class="pc-compass__ring"/>' +
      '<g class="pc-compass__card" data-part="card">' + ticks + letters + "</g>" +
      '<g class="pc-compass__needle" data-part="needle">' +
      '<polygon points="100,22 111,104 100,96 89,104" class="pc-compass__arrow"/>' +
      '<circle cx="100" cy="100" r="7" class="pc-compass__hub"/></g>' +
      '<polygon points="100,2 106,13 94,13" class="pc-compass__lubber"/>' +
      "</svg>";
  }

  // ---------------------------------------------------------------------------
  // Widget
  // ---------------------------------------------------------------------------

  function mount(el, options) {
    var o = options || {};
    var toast = o.onToast || function () {};
    var heading = 0;
    var live = false;
    var lastSensorAt = 0;
    var data = { position: null, router: null };

    el.classList.add("pc-compass");
    el.innerHTML =
      '<div class="pc-compass__head"><span class="pc-panel__title">Router compass</span>' +
      '<span class="pc-compass__router" data-part="router">No connected router</span></div>' +
      '<div class="pc-compass__body">' +
      '<div class="pc-compass__dial">' + dialSvg() + "</div>" +
      '<div class="pc-compass__readouts">' +
      '<div class="pc-compass__stat"><span>Distance</span><b data-part="distance" data-testid="compass-distance">—</b></div>' +
      '<div class="pc-compass__stat"><span>Router bearing</span><b data-part="target" data-testid="compass-target">—</b></div>' +
      '<div class="pc-compass__stat"><span>Your heading</span><b data-part="heading" data-testid="compass-heading">N 0°</b></div>' +
      '<div class="pc-compass__stat"><span>Signal</span><b data-part="pct" data-testid="compass-signal">—</b>' +
      '<div class="pc-compass__meter"><span data-part="meter"></span></div></div>' +
      "</div></div>" +
      '<div class="pc-compass__status" data-part="status" data-testid="compass-status" role="status">Waiting for your position…</div>' +
      '<div class="pc-compass__controls">' +
      '<button type="button" class="pc-btn pc-btn--block" data-part="live" data-testid="compass-live">🧭 Enable Live Compass</button>' +
      '<label class="pc-compass__slider"><span>Manual heading <b data-part="slider-value">0°</b></span>' +
      '<input type="range" min="0" max="359" step="1" value="0" data-part="slider" data-testid="compass-slider" aria-label="Manual heading in degrees"></label>' +
      '<span class="pc-compass__hint" data-part="hint">No compass sensor (desktop)? Drag the slider to turn.</span>' +
      "</div>";

    function part(name) { return el.querySelector('[data-part="' + name + '"]'); }
    var slider = part("slider");

    slider.addEventListener("input", function () {
      if (live) stopLive("Manual heading");
      setHeading(Number(slider.value));
    });
    part("live").addEventListener("click", function () { if (live) stopLive("Live compass off"); else startLive(); });

    // --- sensor ------------------------------------------------------------
    function onOrientation(e) {
      var h = null;
      if (typeof e.webkitCompassHeading === "number" && !isNaN(e.webkitCompassHeading)) h = e.webkitCompassHeading; // iPhone
      else if ((e.absolute || e.type === "deviceorientationabsolute") && typeof e.alpha === "number") h = 360 - e.alpha; // Android
      if (h === null) return;
      lastSensorAt = Date.now();
      var screenAngle = (root.screen && root.screen.orientation && root.screen.orientation.angle) || 0;
      setHeading(norm(h + screenAngle));
    }

    function startLive() {
      if (root.isSecureContext === false) {
        toast("The phone compass needs HTTPS or localhost. Use the manual heading slider.", "warning");
        part("hint").textContent = "Live compass needs HTTPS or localhost. Use the slider.";
        return;
      }
      if (typeof root.DeviceOrientationEvent === "undefined") {
        toast("This browser has no compass support. Use the manual heading slider.", "warning");
        return;
      }
      part("live").textContent = "🧭 Waiting for permission…";
      var ask = typeof root.DeviceOrientationEvent.requestPermission === "function"
        ? root.DeviceOrientationEvent.requestPermission() // iPhone: must come from a tap
        : Promise.resolve("granted");
      var waited = setTimeout(function () {
        if (!live) { part("live").textContent = "🧭 Enable Live Compass"; toast("No answer to the compass permission. Use the manual heading slider.", "warning"); }
      }, 10000);
      ask.then(function (state) {
        clearTimeout(waited);
        if (state !== "granted") throw new Error("denied");
        live = true;
        lastSensorAt = 0;
        root.addEventListener("deviceorientationabsolute", onOrientation);
        root.addEventListener("deviceorientation", onOrientation);
        var b = part("live");
        b.classList.add("is-on");
        b.textContent = "🧭 Live compass on";
        part("hint").textContent = "Hold the phone flat and turn around.";
        setTimeout(function () {
          if (live && !lastSensorAt) {
            stopLive("No compass sensor found");
            toast("No compass sensor answered. Use the manual heading slider.", "warning");
          }
        }, 3000);
      }).catch(function () {
        clearTimeout(waited);
        part("live").textContent = "🧭 Enable Live Compass";
        toast("Compass permission was denied. Use the manual heading slider.", "warning");
      });
    }

    function stopLive(hint) {
      live = false;
      root.removeEventListener("deviceorientationabsolute", onOrientation);
      root.removeEventListener("deviceorientation", onOrientation);
      var b = part("live");
      b.classList.remove("is-on");
      b.textContent = "🧭 Enable Live Compass";
      part("hint").textContent = hint + ". Drag the slider to turn.";
    }

    function setHeading(h) {
      heading = norm(h);
      if (!live || document.activeElement !== slider) { slider.value = Math.round(heading) % 360; }
      part("slider-value").textContent = Math.round(heading) % 360 + "°";
      render();
    }

    // --- render -------------------------------------------------------------
    function render() {
      var p = data.position, r = data.router;
      part("card").setAttribute("transform", "rotate(" + (-heading).toFixed(1) + " 100 100)");
      part("heading").textContent = label(heading);
      el.classList.remove("is-on-bearing", "is-arrived", "is-idle");
      if (!p || !r) {
        el.classList.add("is-idle");
        part("router").textContent = r ? "📡 " + r.name : "No connected router";
        part("needle").setAttribute("transform", "rotate(0 100 100)");
        part("distance").textContent = "—";
        part("target").textContent = "—";
        part("pct").textContent = "—";
        part("meter").style.width = "0%";
        part("status").textContent = !p ? "Waiting for your position…" : "No Strong router online to navigate to.";
        return;
      }
      var d = distanceMeters(p, r);
      var b = bearing(p, r);
      var diff = turn(heading, b);
      var pct = signalPercent(d, r.maxRangeMeters);
      var arrived = d <= ARRIVED_M;
      var onBearing = !arrived && Math.abs(diff) <= ON_BEARING_DEG;

      part("router").textContent = "📡 " + r.name;
      part("needle").setAttribute("transform", "rotate(" + diff.toFixed(1) + " 100 100)");
      part("distance").textContent = (arrived ? 0 : Math.round(d)) + "m";
      part("target").textContent = label(b);
      part("pct").textContent = pct + "%";
      part("meter").style.width = pct + "%";
      part("meter").className = pct >= 70 ? "is-good" : pct >= 35 ? "is-fair" : "is-weak";

      if (arrived) {
        el.classList.add("is-arrived");
        part("status").textContent = "ARRIVED AT ROUTER — MAX SIGNAL";
      } else if (onBearing) {
        el.classList.add("is-on-bearing");
        part("status").textContent = "ON BEARING — WALK STRAIGHT · " + Math.round(d) + "m to go";
      } else {
        part("status").textContent = "TURN " + (diff > 0 ? "RIGHT" : "LEFT") + " " + Math.round(Math.abs(diff)) + "° to " + label(b);
      }
    }

    return {
      update: function (next) {
        data.position = next && next.position ? { lat: next.position.lat, lng: next.position.lng } : null;
        data.router = next && next.router ? next.router : null;
        render();
      },
      setHeading: setHeading,
      getHeading: function () { return heading; },
      isLive: function () { return live; },
    };
  }

  root.PCCompass = {
    mount: mount,
    distanceMeters: distanceMeters,
    bearing: bearing,
    cardinal: cardinal,
    turn: turn,
    signalPercent: signalPercent,
    label: label,
    ON_BEARING_DEG: ON_BEARING_DEG,
    ARRIVED_M: ARRIVED_M,
  };
})(window);
