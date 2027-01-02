/**
 * FPLSaWaDiKa — Christmas Continuous Cross-Tab Snowfall & Toggle
 * Activates only when <html data-season="christmas"> is stamped at build time.
 * Safe under strict CSP (no inline handlers, no external scripts).
 */
(function () {
  'use strict';

  var root = document.documentElement;
  if (!root || root.getAttribute('data-season') !== 'christmas') return;
  // A page built before the last day (Thailand time) may still be open or cached after it.
  var endsOn = root.getAttribute('data-season-ends');
  if (endsOn && new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10) > endsOn) {
    root.removeAttribute('data-season');
    return;
  }
  if (window.__fplSeasonalChristmasInit) return;
  window.__fplSeasonalChristmasInit = true;

  var STORAGE_KEY = 'fpl_snow_paused';
  var snowfallEnabled = root.getAttribute('data-snowfall') !== 'false';
  var toggleEnabled = root.getAttribute('data-snow-toggle') !== 'false';

  var canvas = null;
  var ctx = null;
  var toggleBtn = null;
  var rafId = 0;
  var running = false;
  var userPaused = false;
  var userOverrideMotion = false;
  var flakes = [];
  var width = 0;
  var height = 0;
  var dpr = 1;
  var lastTs = 0;
  var observer = null;

  try {
    userPaused = localStorage.getItem(STORAGE_KEY) === '1';
  } catch (_) {}

  var motionQuery = (typeof window.matchMedia === 'function')
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null;

  function isDarkMode() {
    return root.classList.contains('dark') || root.getAttribute('data-theme') === 'dark';
  }

  function isEnLang() {
    return String(root.lang || 'th').toLowerCase().indexOf('en') === 0;
  }

  function isReducedMotion() {
    return Boolean(motionQuery && motionQuery.matches);
  }

  function targetFlakeCount(w) {
    if (w >= 1024) return 58;
    if (w >= 768) return 38;
    return 28;
  }

  function createFlake(startTop) {
    var depth = 0.35 + Math.random() * 0.65;
    var kindRoll = Math.random();
    return {
      x: Math.random() * Math.max(width, 320),
      y: startTop ? (Math.random() * Math.max(height, 480)) : (-12 - Math.random() * 48),
      r: 1.15 + depth * 2.35,
      vy: 18 + depth * 36,
      vx: -6 + Math.random() * 12,
      phase: Math.random() * Math.PI * 2,
      swayAmp: 6 + depth * 12,
      swaySpeed: 0.6 + Math.random() * 0.9,
      alpha: 0.38 + depth * 0.50,
      crystal: depth > 0.80 && kindRoll < 0.28,
      tone: kindRoll > 0.86 ? 'gold' : (kindRoll > 0.45 ? 'ice' : 'white'),
    };
  }

  function syncFlakePool() {
    var want = targetFlakeCount(width);
    while (flakes.length < want) {
      flakes.push(createFlake(true));
    }
    if (flakes.length > want) {
      flakes.length = want;
    }
  }

  function resizeCanvas() {
    if (!canvas) return;
    width = Math.max(1, window.innerWidth || root.clientWidth || 390);
    height = Math.max(1, window.innerHeight || root.clientHeight || 844);
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    if (ctx) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    }
    syncFlakePool();
  }

  function drawCrystal(c, x, y, r, alpha, dark) {
    c.save();
    c.translate(x, y);
    c.strokeStyle = dark
      ? 'rgba(240, 249, 255, ' + Math.min(1, alpha + 0.1) + ')'
      : 'rgba(51, 102, 168, ' + Math.min(0.85, alpha * 0.78) + ')';
    c.lineWidth = 1;
    c.lineCap = 'round';
    var arm = r * 1.45;
    for (var i = 0; i < 3; i += 1) {
      var ang = (Math.PI / 3) * i;
      var dx = Math.cos(ang) * arm;
      var dy = Math.sin(ang) * arm;
      c.beginPath();
      c.moveTo(-dx, -dy);
      c.lineTo(dx, dy);
      c.stroke();
    }
    c.restore();
  }

  function renderFrame(dtSec) {
    if (!ctx || !canvas) return;
    ctx.clearRect(0, 0, width, height);
    if (userPaused) return;

    var dark = isDarkMode();
    for (var i = 0; i < flakes.length; i += 1) {
      var f = flakes[i];
      if (dtSec > 0) {
        f.phase += f.swaySpeed * dtSec;
        f.y += f.vy * dtSec;
        f.x += (f.vx + Math.sin(f.phase) * f.swayAmp) * dtSec;
        if (f.y - f.r > height + 10) {
          flakes[i] = createFlake(false);
          f = flakes[i];
        }
        if (f.x < -20) f.x = width + 18;
        else if (f.x > width + 20) f.x = -18;
      }

      if (f.crystal) {
        drawCrystal(ctx, f.x, f.y, f.r, f.alpha, dark);
        continue;
      }

      ctx.beginPath();
      ctx.arc(f.x, f.y, f.r, 0, Math.PI * 2);
      if (dark) {
        if (f.tone === 'gold') {
          ctx.fillStyle = 'rgba(253, 230, 138, ' + (f.alpha * 0.65).toFixed(3) + ')';
        } else if (f.tone === 'ice') {
          ctx.fillStyle = 'rgba(219, 234, 254, ' + (f.alpha * 0.88).toFixed(3) + ')';
        } else {
          ctx.fillStyle = 'rgba(255, 255, 255, ' + f.alpha.toFixed(3) + ')';
        }
        ctx.fill();
      } else {
        if (f.tone === 'gold') {
          ctx.fillStyle = 'rgba(217, 119, 6, ' + (f.alpha * 0.42).toFixed(3) + ')';
        } else {
          ctx.fillStyle = 'rgba(59, 112, 184, ' + (f.alpha * 0.60).toFixed(3) + ')';
        }
        ctx.fill();
        if (f.r >= 2.0) {
          ctx.beginPath();
          ctx.arc(f.x, f.y, f.r * 0.52, 0, Math.PI * 2);
          ctx.fillStyle = 'rgba(255, 255, 255, ' + Math.min(0.95, f.alpha + 0.15).toFixed(3) + ')';
          ctx.fill();
        }
      }
    }
  }

  function tick(ts) {
    if (!running) return;
    if (!lastTs) lastTs = ts;
    var dt = Math.min(0.05, Math.max(0.001, (ts - lastTs) / 1000));
    lastTs = ts;
    renderFrame(dt);
    rafId = window.requestAnimationFrame(tick);
  }

  function stopLoop() {
    running = false;
    lastTs = 0;
    if (rafId) {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
    }
  }

  function syncAnimationState() {
    if (!snowfallEnabled || !canvas || !ctx) return;
    if (userPaused || document.hidden) {
      stopLoop();
      if (userPaused) {
        ctx.clearRect(0, 0, width, height);
      }
      return;
    }
    if (isReducedMotion() && !userOverrideMotion) {
      stopLoop();
      renderFrame(0);
      return;
    }
    if (!running) {
      running = true;
      lastTs = 0;
      rafId = window.requestAnimationFrame(tick);
    }
  }

  function syncToggleLabels() {
    if (!toggleBtn) return;
    var active = !userPaused;
    var en = isEnLang();
    var label = active
      ? (en ? 'Pause snow (Christmas theme)' : 'พักหิมะ (ธีมคริสต์มาส)')
      : (en ? 'Resume snow (Christmas theme)' : 'เปิดหิมะตก (ธีมคริสต์มาส)');
    toggleBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
    toggleBtn.setAttribute('aria-label', label);
    toggleBtn.setAttribute('title', label);
  }

  function createToggleButton() {
    if (!toggleEnabled || !snowfallEnabled) return;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.id = 'fpl-snow-toggle';

    var svgNs = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('width', '18');
    svg.setAttribute('height', '18');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.85');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');

    var p = document.createElementNS(svgNs, 'path');
    p.setAttribute('d', 'M12 2v20M4.93 7l14.14 10M19.07 7 4.93 17M9.5 4.5 12 7l2.5-2.5M9.5 19.5 12 17l2.5 2.5');
    svg.appendChild(p);

    var slash = document.createElementNS(svgNs, 'line');
    slash.setAttribute('x1', '4');
    slash.setAttribute('y1', '20');
    slash.setAttribute('x2', '20');
    slash.setAttribute('y2', '4');
    slash.setAttribute('class', 'xmas-snow-slash');
    svg.appendChild(slash);

    btn.appendChild(svg);
    btn.addEventListener('click', function () {
      userPaused = !userPaused;
      if (!userPaused) {
        userOverrideMotion = true;
      }
      try {
        localStorage.setItem(STORAGE_KEY, userPaused ? '1' : '0');
      } catch (_) {}
      syncToggleLabels();
      syncAnimationState();
    });

    document.body.appendChild(btn);
    toggleBtn = btn;
    syncToggleLabels();
  }

  function mount() {
    if (!document.body) return;
    if (snowfallEnabled && !document.getElementById('fpl-snow-canvas')) {
      canvas = document.createElement('canvas');
      canvas.id = 'fpl-snow-canvas';
      canvas.setAttribute('aria-hidden', 'true');
      document.body.appendChild(canvas);
      ctx = canvas.getContext ? canvas.getContext('2d') : null;
      resizeCanvas();
      createToggleButton();
      syncAnimationState();

      var resizeTimer = 0;
      window.addEventListener('resize', function () {
        if (resizeTimer) window.clearTimeout(resizeTimer);
        resizeTimer = window.setTimeout(function () {
          resizeCanvas();
          if (userPaused) return;
          if (!running) renderFrame(0);
        }, 90);
      });

      document.addEventListener('visibilitychange', syncAnimationState);

      if (motionQuery) {
        var onMotionChange = function () { syncAnimationState(); };
        if (typeof motionQuery.addEventListener === 'function') {
          motionQuery.addEventListener('change', onMotionChange);
        } else if (typeof motionQuery.addListener === 'function') {
          motionQuery.addListener(onMotionChange);
        }
      }

      if (typeof MutationObserver === 'function') {
        observer = new MutationObserver(function () {
          syncToggleLabels();
          if (!running && !userPaused) {
            renderFrame(0);
          }
        });
        observer.observe(root, { attributes: true, attributeFilter: ['class', 'data-theme', 'lang'] });
      }
    }

    window.__fplSnow = {
      isRunning: function () { return Boolean(running); },
      isPaused: function () { return Boolean(userPaused); },
      flakeCount: function () { return flakes.length; },
      toggle: function () {
        if (toggleBtn) toggleBtn.click();
      },
    };
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', mount);
  } else {
    mount();
  }
})();
