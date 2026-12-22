/* Shatter animation for first-launch overlay dismiss (#3293a) */
(function () {
  'use strict';

  var PHASE_A_START = 0;
  var PHASE_A_END = 500;
  var PHASE_B_START = 300;
  var PHASE_B_END = 1500;
  var PHASE_C_START = 1300;
  var PHASE_C_END = 2500;
  var PHASE_D_START = 2300;
  var PHASE_D_END = 3100;
  var PHASE_E_START = 3000;
  var PHASE_E_END = 4000;
  var RAF_STALL_MS = 500;

  function _shatterFirstLaunchOverlay(overlay) {
    var forceShatter = window._orbitForceShatter === true;
    var reduceMotion = !forceShatter && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    var canvas = null;
    var ctx = null;
    var rafId = 0;
    var stallTimer = 0;
    var fadeTimer = 0;
    var completed = false;
    var unloadHandler = null;
    var escapeHandler = null;

    function dispatchComplete() {
      try {
        window.dispatchEvent(new CustomEvent('orbit:shatter-complete'));
      } catch {
        try {
          window.dispatchEvent(new Event('orbit:shatter-complete'));
        } catch {
          /* ignore */
        }
      }
    }

    function cleanup() {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (stallTimer) {
        clearTimeout(stallTimer);
        stallTimer = 0;
      }
      if (fadeTimer) {
        clearTimeout(fadeTimer);
        fadeTimer = 0;
      }
      if (escapeHandler) {
        document.removeEventListener('keydown', escapeHandler);
        escapeHandler = null;
      }
      if (unloadHandler) {
        window.removeEventListener('beforeunload', unloadHandler);
        unloadHandler = null;
      }
      if (canvas && canvas.isConnected) canvas.remove();
      if (overlay && overlay.isConnected) overlay.remove();
      document.body.style.pointerEvents = 'auto';
    }

    function complete() {
      if (completed) return;
      completed = true;
      cleanup();
      dispatchComplete();
    }

    function fadeOut(dispatchAfterFade) {
      if (!overlay || !overlay.isConnected) {
        document.body.style.pointerEvents = 'auto';
        if (dispatchAfterFade) complete();
        return;
      }
      overlay.style.pointerEvents = 'none';
      overlay.style.transition = 'opacity 400ms ease';
      overlay.style.opacity = '0';
      fadeTimer = setTimeout(function () {
        fadeTimer = 0;
        overlay.remove();
        document.body.style.pointerEvents = 'auto';
        if (dispatchAfterFade) complete();
      }, 410);
    }

    if (reduceMotion) {
      fadeOut(true);
      return;
    }

    (async function() {
    try {
    var dataUrl;
    try {
      dataUrl = await window.orbit?.capturePage?.();
    } catch {
      fadeOut(true);
      return;
    }

    if (!dataUrl) {
      fadeOut(true);
      return;
    }

    var img = new Image();
    try {
      await new Promise(function(resolve, reject) {
        img.onload = resolve;
        img.onerror = reject;
        img.src = dataUrl;
      });
    } catch {
      fadeOut(true);
      return;
    }

    var width = Math.max(1, window.innerWidth || document.documentElement.clientWidth || img.width);
    var height = Math.max(1, window.innerHeight || document.documentElement.clientHeight || img.height);
    var dpr = Math.max(1, window.devicePixelRatio || 1);
    var cx = width * 0.5;
    var cy = height * 0.52;
    var diag = Math.hypot(width, height);
    canvas = document.createElement('canvas');
    ctx = canvas.getContext('2d');

    if (!ctx || (typeof ctx.isContextLost === 'function' && ctx.isContextLost())) {
      fadeOut(true);
      return;
    }

    canvas.width = Math.ceil(width * dpr);
    canvas.height = Math.ceil(height * dpr);
    canvas.style.cssText = 'position:fixed;top:0;left:0;width:100vw;height:100vh;z-index:2147483647;pointer-events:none;';

    document.body.style.pointerEvents = 'none';
    overlay.style.pointerEvents = 'none';
    document.body.appendChild(canvas);

    function makePoint(angle, radius, jitter) {
      return {
        x: cx + Math.cos(angle) * (radius + (Math.random() - 0.5) * jitter),
        y: cy + Math.sin(angle) * (radius + (Math.random() - 0.5) * jitter)
      };
    }

    function makeShard(points) {
      var center = points.reduce(function(acc, point) {
        acc.x += point.x;
        acc.y += point.y;
        return acc;
      }, { x: 0, y: 0 });
      center.x /= points.length;
      center.y /= points.length;

      var dx = center.x - cx;
      var dy = center.y - cy;
      var len = Math.hypot(dx, dy) || 1;
      var speed = 520 + Math.random() * 440;
      return {
        points: points,
        center: center,
        distance: Math.hypot(dx, dy),
        vx: (dx / len) * speed + (Math.random() - 0.5) * 140,
        vy: (dy / len) * speed - 180 - Math.random() * 160,
        vr: (Math.random() - 0.5) * 5.6,
        opacitySpeed: 0.72 + Math.random() * 0.18,
        partialDrop: Math.hypot(dx, dy) < diag * 0.34 && Math.random() > 0.7
      };
    }

    function generateShards() {
      var sectors = 20;
      var inner = [];
      var outer = [];
      for (var i = 0; i <= sectors; i += 1) {
        var angle = (i / sectors) * Math.PI * 2 + (Math.random() - 0.5) * 0.05;
        inner.push(makePoint(angle, diag * (0.16 + Math.random() * 0.08), diag * 0.05));
        outer.push(makePoint(angle, diag * 0.82, diag * 0.16));
      }

      var shards = [];
      for (var j = 0; j < sectors; j += 1) {
        var impact = {
          x: cx + (Math.random() - 0.5) * 26,
          y: cy + (Math.random() - 0.5) * 26
        };
        shards.push(makeShard([impact, inner[j], inner[j + 1]]));
        shards.push(makeShard([inner[j], outer[j], outer[j + 1]]));
        shards.push(makeShard([inner[j], outer[j + 1], inner[j + 1]]));
      }
      return shards;
    }

    var shards = generateShards();
    shards
      .sort(function(a, b) { return a.distance - b.distance; })
      .forEach(function(shard, index) {
        shard.crackOrder = index / Math.max(1, shards.length - 1);
      });

    var dropShards = shards.filter(function(shard) { return shard.partialDrop; }).slice(0, 6);
    if (dropShards.length < 5) dropShards = shards.slice(0, 6);

    function drawImageCover() {
      var imgRatio = img.width / img.height;
      var canvasRatio = width / height;
      var drawW = width;
      var drawH = height;
      var drawX = 0;
      var drawY = 0;

      if (imgRatio > canvasRatio) {
        drawW = height * imgRatio;
        drawX = (width - drawW) / 2;
      } else {
        drawH = width / imgRatio;
        drawY = (height - drawH) / 2;
      }

      ctx.drawImage(img, drawX * dpr, drawY * dpr, drawW * dpr, drawH * dpr);
    }

    function clipShard(shard) {
      ctx.beginPath();
      shard.points.forEach(function(point, index) {
        var x = point.x * dpr;
        var y = point.y * dpr;
        if (index === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.closePath();
      ctx.clip();
    }

    function easeOutCubic(t) {
      t = Math.max(0, Math.min(1, t));
      return 1 - Math.pow(1 - t, 3);
    }

    function phaseProgress(elapsed, start, end) {
      return Math.max(0, Math.min(1, (elapsed - start) / (end - start)));
    }

    function dashboardGlowColor(alpha) {
      var source = getComputedStyle(document.body).backgroundColor || 'rgb(255,255,255)';
      var match = source.match(/\d+(\.\d+)?/g) || ['255', '255', '255'];
      var r = Math.min(255, Math.round(Number(match[0]) * 0.45 + 255 * 0.55));
      var g = Math.min(255, Math.round(Number(match[1] || match[0]) * 0.45 + 244 * 0.55));
      var b = Math.min(255, Math.round(Number(match[2] || match[0]) * 0.45 + 214 * 0.55));
      return 'rgba(' + r + ',' + g + ',' + b + ',' + alpha + ')';
    }

    function drawCracks(reveal, widthScale, glowAlpha, opacityMul) {
      if (opacityMul == null) opacityMul = 1;
      if (opacityMul <= 0) return; // cracks fully faded (collapse underway) — draw nothing
      ctx.save();
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      shards.forEach(function(shard) {
        var localReveal = Math.max(0, Math.min(1, (reveal - shard.crackOrder * 0.58) / 0.42));
        if (localReveal <= 0) return;
        var alpha = Math.min(1, localReveal * 1.3) * opacityMul;
        ctx.beginPath();
        shard.points.forEach(function(point, index) {
          var x = point.x * dpr;
          var y = point.y * dpr;
          if (index === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.closePath();
        ctx.globalAlpha = alpha;
        ctx.strokeStyle = 'rgba(255,255,255,0.9)';
        ctx.lineWidth = (0.8 + widthScale * 2.4) * dpr;
        ctx.shadowColor = dashboardGlowColor(0.45 + glowAlpha * 0.35);
        ctx.shadowBlur = (2 + glowAlpha * 16) * dpr;
        ctx.stroke();
      });
      ctx.restore();
    }

    function drawGlow(elapsed, crackOpacity) {
      if (crackOpacity == null) crackOpacity = 1;
      var glow = phaseProgress(elapsed, PHASE_C_START, PHASE_C_END);
      if (glow <= 0) return;
      var bloom = easeOutCubic(glow);
      var radius = diag * (0.08 + bloom * 0.36);
      var gradient = ctx.createRadialGradient(cx * dpr, cy * dpr, 0, cx * dpr, cy * dpr, radius * dpr);
      gradient.addColorStop(0, dashboardGlowColor(0.44 * (1 - glow * 0.25)));
      gradient.addColorStop(0.45, dashboardGlowColor(0.18 * (1 - glow * 0.2)));
      gradient.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.save();
      ctx.globalCompositeOperation = 'lighter';
      ctx.fillStyle = gradient;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      drawCracks(1, 0.35 + bloom * 0.5, 0.85, crackOpacity);
      ctx.restore();
    }

    function drawShard(shard, progress, partial) {
      var eased = easeOutCubic(progress);
      var gravity = partial ? 460 : 760;
      var speedScale = partial ? 0.22 : 1;
      var x = shard.vx * eased * speedScale;
      var y = shard.vy * eased * speedScale + gravity * progress * progress;
      var rotation = shard.vr * eased * (partial ? 0.35 : 1);

      ctx.save();
      ctx.translate((shard.center.x + x) * dpr, (shard.center.y + y) * dpr);
      ctx.rotate(rotation);
      ctx.translate(-shard.center.x * dpr, -shard.center.y * dpr);
      clipShard(shard);
      ctx.globalAlpha = Math.max(0, 1 - progress * shard.opacitySpeed * (partial ? 0.28 : 1));
      drawImageCover();
      ctx.restore();
    }

    function scheduleStallWatch() {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(function() {
        complete();
      }, RAF_STALL_MS + 20);
    }

    if (document.activeElement && overlay.contains(document.activeElement)) {
      document.activeElement.blur();
    }

    escapeHandler = function(event) {
      if (event.key === 'Escape') complete();
    };
    unloadHandler = function() {
      complete();
    };
    document.addEventListener('keydown', escapeHandler);
    window.addEventListener('beforeunload', unloadHandler, { once: true });

    drawImageCover();
    overlay.remove();

    var started = performance.now();

    function frame(now) {
      var frameFailed = false;
      try {
        if (completed) return;
        if (typeof ctx.isContextLost === 'function' && ctx.isContextLost()) {
          complete();
          return;
        }

        var elapsed = now - started;
        var shakeT = phaseProgress(elapsed, PHASE_A_START, PHASE_A_END);
        var shake = shakeT < 1
          ? Math.sin(elapsed * 0.09) * Math.exp(-shakeT * 3.4) * 10
          : 0;
        var crackReveal = phaseProgress(elapsed, PHASE_B_START, PHASE_B_END);
        var crackWidth = phaseProgress(elapsed, PHASE_D_START, PHASE_D_END);
        var partialDrop = phaseProgress(elapsed, PHASE_D_START, PHASE_D_END);
        var collapse = phaseProgress(elapsed, PHASE_E_START, PHASE_E_END);

        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.setTransform(1, 0, 0, 1, shake * dpr, -shake * 0.45 * dpr);

        if (collapse > 0) {
          shards.forEach(function(shard) {
            drawShard(shard, collapse, false);
          });
        } else {
          drawImageCover();
          if (partialDrop > 0) {
            dropShards.forEach(function(shard) {
              drawShard(shard, partialDrop, true);
            });
          }
        }

        // The crack/grid lines are drawn at their ORIGINAL static positions; if they linger
        // while the shards fall they read as a leftover grid that vanishes last (sloppy). Fade
        // them out fast the instant collapse begins so they're gone as the pieces split apart.
        var crackOpacity = collapse > 0 ? Math.max(0, 1 - collapse * 8) : 1;
        drawCracks(crackReveal, crackWidth, 0, crackOpacity);
        drawGlow(elapsed, crackOpacity);

        if (elapsed <= PHASE_A_END) {
          var flash = Math.max(0, 1 - Math.abs(elapsed - PHASE_A_END * 0.26) / 140);
          if (flash > 0) {
            ctx.save();
            ctx.globalCompositeOperation = 'lighter';
            ctx.fillStyle = 'rgba(255,255,255,' + (flash * 0.36).toFixed(3) + ')';
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            ctx.restore();
          }
        }

        if (elapsed >= PHASE_E_END) {
          complete();
          return;
        }

        scheduleStallWatch();
        rafId = requestAnimationFrame(frame);
      } catch {
        frameFailed = true;
      } finally {
        if (frameFailed) complete();
        if (completed) rafId = 0;
      }
    }

    scheduleStallWatch();
    rafId = requestAnimationFrame(frame);
    } catch {
      fadeOut(true);
    }
    }());
  }

  window._shatterFirstLaunchOverlay = _shatterFirstLaunchOverlay;
}());
