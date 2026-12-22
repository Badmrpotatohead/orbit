// Orbit demo mode — Sweep workspace fixtures + scenes. Owner: features workstream.
//
// What the real dashboard does (src/dashboard.html renderSweepView, ~line 82133):
//   * enterSweepMode() shows #sweep-mode-panel and calls renderSweepView().
//   * renderSweepView() polls  fetch('http://127.0.0.1:7357/viewer/index.html', { mode: 'no-cors' })  until it
//     answers, then sets  #sweep-mode-frame.src = http://127.0.0.1:7357/viewer/index.html?orbit_embedded=1&...
// Sweep's viewer is a separate project (not in this repo) that the shim cannot reach. Two implementations sit behind that iframe:
//
//   REAL (preferred): scripts/serve-demo.mjs / build-demo.mjs serve Sweep's own viewer (viewer/index.html), vendored in
//   demo/vendor/sweep/ or read-only from a checkout, at /sweep-app/ with a runtime of its own injected (features/sweep-app.js:
//   the viewer's /api/* and /out/* answered with synthetic data about the fictional Acme Web storefront, a timed run).
//   The server sets window.__demoSweepApp when it is mounted. This file then (a) answers the Orbit-side routes below,
//   (b) rewrites the iframe's src from port 7357 to the mount and (c) drives the viewer through
//   iframe.contentWindow.__sweepApp for the scenes.
//
//   STAND-IN (fallback, `--sweep off`): a srcdoc Sweep viewer written from what this repo documents about Sweep
//   (context/core/sweep-agent-reference.md: surfaces, match/diff/needs-setup statuses, mask -> pixel -> structural -> VLM gates,
//   findings with dispatchEligible, grounded fix dispatch, convergence modes), registered with demo.page() (see
//   fixtures/index.js + demo-chrome.js) so the iframe that points at port 7357 gets it as srcdoc. It is NOT a copy of the real
//   viewer's markup; it is a faithful-in-spirit rendition.
//
// Either way: the reachability probe is answered with a Sweep-marked document, the Orbit-side convergence routes
// (src/routes/sweep-convergence.js) are answered, and the scenes `sweep` and `sweep-run` are registered (the real viewer adds more).
// The mockup/build images are stylised renders of a fictional Acme Web storefront (demo/runtime/media/sweep/).
(() => {
  'use strict';
  const demo = window.__demo;
  if (!demo) return;
  const S = demo.state;
  const U = S.util || { sleep: (ms) => new Promise((r) => setTimeout(r, ms)), iso: (m = 0) => new Date(Date.now() - m * 60000).toISOString() };
  const fx = demo.fixtures;
  const MEDIA = '/demo-runtime/media/sweep/';

  // ── data ────────────────────────────────────────────────────────────────
  // Boxes are in the 1440x900 capture's pixel space (measured from the rendered pages).
  const F = (o) => ({ dispatch: false, ...o });
  const SURFACES = [
    { id: 'home', name: 'Home', route: '/', state: 'default · signed out', status: 'match', mock: 'home.webp', build: 'home.webp', nodes: 64, masks: ['Cart badge count'], smoke: 'pass', ms: 1840, findings: [],
      vlm: { skipped: true } },
    { id: 'product', name: 'Product detail', route: '/p/stoneware-mug-dusk', state: 'default · colour Dusk', status: 'diff', mock: 'product-mock.webp', build: 'product-build.webp', nodes: 88, masks: ['Cart badge count', 'Review count'], smoke: 'pass', ms: 2210,
      vlm: { tier: 2, tokIn: 2840, tokOut: 410, cost: 0.014, verdict: 'Rating stars render grey instead of amber; the add-to-cart radius and swatch size are slightly smaller than the design.' },
      findings: [
        F({ id: 'product-1', sev: 'medium', kind: 'color', layer: 'structural + vlm', title: 'Rating stars render grey, not amber', where: '.rating .stars', expected: 'color #F59E0B (--star)', actual: 'color #CBD5E1', box: { x: 736, y: 136, w: 77, h: 21 }, dispatch: true, fp: '7a40c1e9' }),
        F({ id: 'product-2', sev: 'low', kind: 'size', layer: 'structural', title: 'Colour swatches are 4px smaller', where: '.swatch', expected: '32px circle', actual: '28px circle', box: { x: 736, y: 384, w: 28, h: 28 }, bucket: 'info', note: 'Below dispatch threshold (low severity)', fp: 'c94e03b7' }),
        F({ id: 'product-3', sev: 'low', kind: 'spacing', layer: 'structural', title: 'Add-to-cart radius is 8px, design says 12px', where: '.btn-add', expected: 'border-radius 12px', actual: 'border-radius 8px', box: { x: 882, y: 442, w: 438, h: 52 }, bucket: 'info', note: 'Below dispatch threshold (low severity)', fp: '18d2f6a0' }),
      ] },
    { id: 'cart', name: 'Cart', route: '/cart', state: '3 items · no promo', status: 'diff', mock: 'cart-mock.webp', build: 'cart-build.webp', nodes: 91, masks: ['Cart badge count', 'Delivery estimate'], smoke: 'pass', ms: 2460,
      vlm: { tier: 2, tokIn: 3412, tokOut: 612, cost: 0.019, verdict: 'The free-shipping banner is missing, which shifts the line items up by 78px. The summary card and checkout button also drift from the design tokens.' },
      findings: [
        F({ id: 'cart-1', sev: 'high', kind: 'missing-element', layer: 'structural + vlm', title: 'Free-shipping progress banner is missing', where: '[data-testid="free-shipping-bar"]', expected: 'Banner above the line items with a progress bar ("$8.00 away from free shipping")', actual: 'Element not rendered; line items start 78px higher', box: { x: 120, y: 223, w: 780, h: 71 }, absent: true, dispatch: true, fp: '3f9a1c02' }),
        F({ id: 'cart-2', sev: 'medium', kind: 'color', layer: 'structural', title: 'Primary CTA uses an off-token blue', where: '.cart-summary .btn-primary', expected: 'background #0EA5E9 (--accent)', actual: 'background #0B8FC7', box: { x: 957, y: 506, w: 346, h: 52 }, dispatch: true, fp: 'a81d77be' }),
        F({ id: 'cart-3', sev: 'medium', kind: 'content', layer: 'vlm', title: 'CTA label differs from the mockup', where: '.cart-summary .btn-primary', expected: '"Checkout" at 16px', actual: '"Proceed to checkout" at 15px', box: { x: 957, y: 506, w: 346, h: 52 }, dispatch: true, fp: '0c52e9d4' }),
        F({ id: 'cart-4', sev: 'medium', kind: 'spacing', layer: 'structural', title: 'Order summary card padding and radius too small', where: '.cart-summary', expected: 'padding 24px · radius 16px', actual: 'padding 16px · radius 8px', box: { x: 940, y: 222, w: 380, h: 385 }, dispatch: true, fp: 'd2f40b19' }),
        F({ id: 'cart-5', sev: 'medium', kind: 'typography', layer: 'structural', title: 'Page heading is smaller and lighter', where: 'h1.cart-title', expected: '36px / weight 700', actual: '30px / weight 600', box: { x: 120, y: 136, w: 156, h: 33 }, dispatch: true, fp: '5be0c6a3' }),
        F({ id: 'cart-6', sev: 'medium', kind: 'contrast', layer: 'pixel + vlm', title: 'Line-item prices lost contrast', where: '.line-item .price', expected: '#0F172A on #FFFFFF (17.8:1)', actual: '#94A3B8 on #FFFFFF (2.6:1)', box: { x: 816, y: 280, w: 84, h: 20 }, dispatch: true, fp: '91a37e55' }),
        F({ id: 'cart-7', sev: 'low', kind: 'size', layer: 'structural', title: 'Quantity stepper is 8px shorter', where: '.qty-stepper', expected: 'height 40px', actual: 'height 32px, offset 6px', box: { x: 684, y: 281, w: 112, h: 32 }, bucket: 'info', note: 'Below dispatch threshold (low severity)', fp: '6e12d0ac' }),
        F({ id: 'cart-8', sev: 'low', kind: 'size', layer: 'structural', title: 'Promo code field is 4px shorter', where: '.promo-input', expected: 'height 44px', actual: 'height 40px', box: { x: 957, y: 448, w: 260, h: 40 }, bucket: 'info', note: 'Below dispatch threshold (low severity)', fp: 'b03c58f1' }),
      ] },
    { id: 'checkout', name: 'Checkout', route: '/checkout', state: 'address filled · card entry', status: 'diff', mock: 'checkout-mock.webp', build: 'checkout-build.webp', nodes: 112, masks: ['Cart badge count', 'Saved card digits'], smoke: 'pass', ms: 3120,
      vlm: { tier: 2, tokIn: 3902, tokOut: 520, cost: 0.021, verdict: 'The Place order button looks disabled (60% opacity). Section spacing and input borders are a step off the design.' },
      findings: [
        F({ id: 'checkout-1', sev: 'medium', kind: 'state', layer: 'pixel + vlm', title: 'Place order button renders at 60% opacity', where: '.order-summary .btn-primary', expected: 'opacity 1 while the form is valid', actual: 'opacity 0.6 (reads as disabled)', box: { x: 945, y: 617, w: 350, h: 52 }, dispatch: true, fp: 'e7b9024d' }),
        F({ id: 'checkout-2', sev: 'low', kind: 'spacing', layer: 'structural', title: 'Section headings sit 10px closer together', where: '.checkout-section h2', expected: 'margin 34px 0 18px', actual: 'margin 24px 0 16px', box: { x: 120, y: 335, w: 744, h: 28 }, bucket: 'info', note: 'Below dispatch threshold (low severity)', fp: '40f7a1c8' }),
        F({ id: 'checkout-3', sev: 'low', kind: 'color', layer: 'structural', title: 'Input borders are a shade darker', where: '.field input', expected: 'border #CBD5E1', actual: 'border #94A3B8', box: { x: 421, y: 579, w: 214, h: 48 }, bucket: 'info', note: 'Below dispatch threshold (low severity)', fp: '2d8e5b66' }),
      ] },
    { id: 'sign-in', name: 'Sign in', route: '/account/login', state: 'default', status: 'match', mock: 'signin.webp', build: 'signin.webp', nodes: 52, masks: [], smoke: 'pass', ms: 1530, findings: [], vlm: { skipped: true } },
    { id: 'orders', name: 'Order history', route: '/account/orders', state: 'signed in', status: 'needs-setup', nodes: 0, masks: [], smoke: 'pass', ms: 1980, findings: [],
      setup: { code: 'unmapped', title: 'No design reference is mapped for this surface', body: 'Sweep captured the screen and the smoke checks pass, but there is no mockup to compare against. A diff is never fabricated for a surface that cannot be compared.', next: 'Add references/acme-web/orders.html and a mapping record for /account/orders.' } },
    { id: 'order-confirmation', name: 'Order confirmation', route: '/order/:id/thanks', state: 'completed order', status: 'needs-setup', nodes: 0, masks: [], smoke: 'pass', ms: 0, findings: [],
      setup: { code: 'needs-fixture', title: 'This state needs a fixture to be reachable', body: 'Reaching the confirmation page requires a completed order. The surface is registered, but its driver has no fixture that places one.', next: 'Add a completed-order fixture to .sweep/surfaces.cjs for acme-web.' } },
  ];
  const RUNS = [
    { no: 21, diff: 6, match: 1 }, { no: 22, diff: 5, match: 2 }, { no: 23, diff: 5, match: 2 }, { no: 24, diff: 4, match: 2 }, { no: 25, diff: 4, match: 2 }, { no: 26, diff: 3, match: 2 },
  ];
  const META = {
    project: 'acme-web', projectName: 'Acme Web', target: 'acme-web', build: '2.4.0', commit: U.hex ? U.hex('sweep-acme-web', 7) : '7c1e9a4', runNo: 26, ranMinsAgo: 4, durationSec: 112,
    trigger: 'after #142 shipped', viewport: { w: 1440, h: 900, dpr: 1 }, mode: 'A',
  };

  // ── Orbit-side routes (src/routes/sweep-convergence.js) ──────────────────
  fx['GET http://127.0.0.1:7357/viewer/index.html'] = '<!doctype html><title>Sweep</title><body data-screen-label="Sweep verification organ">Sweep</body>';
  fx['GET http://127.0.0.1:7357/'] = fx['GET http://127.0.0.1:7357/viewer/index.html'];
  fx['GET http://127.0.0.1:7357/api/health'] = { ok: true, service: 'sweep', port: 7357 };
  demo.route('POST', /^\/api\/sweep-convergence\/run$/, (ctx) => {
    const b = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    S.sweep = S.sweep || {};
    S.sweep.lastDispatch = { project: b.project || 'acme-web', target: b.target || 'cart', at: Date.now() };
    return { __status: 202, __body: { ok: true, flowId: `sweep-convergence:${b.project || 'acme-web'}:${b.target || 'default'}:${Date.now()}`, project: b.project || 'acme-web', target: b.target || null } };
  });
  demo.route('GET', /^\/api\/sweep-convergence\/result$/, (ctx) => {
    const target = ctx.url && ctx.url.searchParams.get('target');
    return { ok: true, result: {
      project: 'acme-web', target: target || 'cart', mode: 'A', status: 'pending_human_fix_approval', reason: 'one grounded fix queued', iterations: 1, pendingHumanMerge: false,
      finalVerdictReference: `sweep/out/acme-web/diff/${target || 'cart'}.json`, updated_at: U.iso(4),
    } };
  });

  // ── the iframe document ─────────────────────────────────────────────────
  const isSweepFrame = (u) => ((u.hostname === '127.0.0.1' || u.hostname === 'localhost') && u.port === '7357') || /^\/sweep-viewer(\/|$)/.test(u.pathname);
  const REAL = typeof window.__demoSweepApp === 'string' ? window.__demoSweepApp : null;
  if (REAL) {
    // The iframe keeps a real, same-origin URL; only the address changes: http://127.0.0.1:7357/viewer/index.html?orbit_embedded=1&...
    // -> /sweep-app/?orbit_embedded=1&...&target=acme-web. `target` is the viewer's own parameter (viewer/sweep-v2/app.js boot): it opens
    // the visual review of that target instead of Home, and Acme Web is the only target the demo has results for.
    // demo-chrome.js wraps setAttribute/src on top of these (it loads later) and falls through to them for a URL it has no page for.
    const toMount = (v) => {
      try {
        const u = new URL(v, location.href);
        // (not in first-check mode, where Acme Web is not set up yet and the viewer opens on Home)
        if (isSweepFrame(u)) { const q = new URLSearchParams(u.search); if (!q.has('target') && !(S.sweep && S.sweep.firstCheck)) q.set('target', 'acme-web'); return REAL + '?' + q.toString(); }
      } catch { /* not a URL */ }
      return v;
    };
    const setAttr = HTMLIFrameElement.prototype.setAttribute;
    HTMLIFrameElement.prototype.setAttribute = function (name, value) {
      if (this.id === 'sweep-mode-frame' && String(name).toLowerCase() === 'src') value = toMount(value);
      return setAttr.call(this, name, value);
    };
    const srcDesc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src');
    if (srcDesc && srcDesc.set) {
      Object.defineProperty(HTMLIFrameElement.prototype, 'src', {
        configurable: true, enumerable: srcDesc.enumerable, get: srcDesc.get,
        set(v) { srcDesc.set.call(this, this.id === 'sweep-mode-frame' ? toMount(v) : v); },
      });
    }
  } else {
    demo.page(isSweepFrame, () => viewerDocument());
  }

  function viewerDocument() {
    const data = { surfaces: SURFACES, runs: RUNS, meta: META, media: MEDIA, now: Date.now() };
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Sweep</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/vendor/fonts/fonts.css"><style>${VIEWER_CSS}</style></head>
<body data-screen-label="Sweep verification organ"><div id="app"></div>
<script>(${sweepViewer.toString()})(${JSON.stringify(data).replace(/</g, '\\u003c')});</script></body></html>`;
  }

  // ── scenes ──────────────────────────────────────────────────────────────
  const sleep = U.sleep;
  async function waitFor(fn, ms = 20000, step = 80) {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { try { const v = fn(); if (v) return v; } catch { /* not ready */ } await sleep(step); }
    return null;
  }
  async function openSweep() {
    if (typeof enterSweepMode !== 'function') return null;
    if (!window._sweepModeActive) {
      const btn = document.getElementById('coord-mode-btn-sweep');
      if (btn) btn.click(); else enterSweepMode();
    }
    const frame = await waitFor(() => {
      const f = document.getElementById('sweep-mode-frame');
      const w = f && f.contentWindow;
      try { if (w && ((w.__sweepApp && w.__sweepApp.ready) || (w.__sweep && w.__sweep.ready))) return f; } catch { /* cross-origin while loading */ }
      return null;
    }, 30000);
    if (!frame) return null;
    const w = frame.contentWindow;
    return w.__sweepApp && w.__sweepApp.ready ? { app: w.__sweepApp } : { standin: w.__sweep };
  }
  // Opens the Sweep workspace and waits for whichever implementation is mounted. Resolves to { app } (the real viewer: window.__sweepApp
  // of the iframe) or { standin } (the srcdoc stand-in: window.__sweep).
  demo.sweep = { open: openSweep };

  demo.scenes['sweep'] = {
    title: 'Sweep: Acme Web cart checked against its mockup',
    run: async () => {
      const st = await openSweep();
      if (!st) return;
      if (st.app) { await st.app.review('cart', { view: 'side', zoom: -1, finding: 0 }); return; }
      const sw = st.standin;
      sw.reset();
      await sw.select('cart', { mode: 'split', split: 0.84, finding: 'cart-1' });
      await sleep(400);
      sw.sweepSlider(0.38, 1500);
    },
  };
  demo.scenes['sweep-run'] = {
    title: 'Sweep: a full run in progress across seven Acme Web surfaces',
    run: async () => {
      const st = await openSweep();
      if (!st) return;
      if (st.app) { st.app.reset(); await sleep(500); await st.app.startRun('visual'); return; }
      const sw = st.standin;
      sw.reset();
      await sleep(500);
      sw.startRun();
    },
  };

  // More views of the real viewer (only when it is mounted): its other screens, each on the Acme Web results.
  if (REAL) {
    const view = (name, title, run) => {
      demo.scenes[name] = { title, run: async () => { const st = await openSweep(); if (st && st.app) await run(st.app); } };
    };
    view('sweep-overlay', 'Sweep: the cart as an overlay of the design and the build, with the findings pinned on it', async (app) => {
      await app.review('cart', { view: 'overlay', finding: 1 });
    });
    view('sweep-home', 'Sweep: Home, resume the last check or pick an app', async (app) => { app.show('home'); });
    view('sweep-coverage', 'Sweep: coverage of Acme Web, every screen reached, with what drifted and what threw', async (app) => { await app.show('coverage'); });
    view('sweep-smoke', 'Sweep: the smoke check, a throw on the cart that explains the missing banner', async (app) => { await app.show('smoke'); });
    view('sweep-reference', 'Sweep: the reference comparison report, design handoff against the live app', async (app) => { await app.show('reference'); });
    view('sweep-dispatch', 'Sweep: findings ruled on, then the grounded fix prompt Sweep would queue in Orbit', async (app) => {
      await app.review('cart', { view: 'side' });
      await app.rule('cart', [0, 1, 2, 3, 4, 5], [6, 7]);
      await sleep(500);
      app.prepareBatch();
    });
    // Sweep's guided "First check": Acme Web is not set up yet. The wizard picks it from the Orbit projects, connects to the running
    // app, discovers its screens, takes an HTML design for each of four (Home, Product, Cart, Checkout), tests the setup (app and design
    // previews), saves it, then launches its first visual check from the wizard and opens the review. features/sweep-app.js (firstCheckTour) drives the wizard's own controls; the moments each step
    // appeared (seconds since the scene started) are kept in demo.state.sweep.firstCheckMarks. `sweep-first-check` starts on Home
    // ("Set up another app", Pocket Notes and Acme Admin registered); `sweep-first-check-empty` on a Sweep with no targets at all.
    const firstCheckScene = (mode) => async () => {
      S.sweep = S.sweep || {};
      S.sweep.firstCheck = mode;
      S.sweep.firstCheckMarks = [];
      S.sweep.sceneStartedAt = Date.now();
      // A viewer loaded before in another mode is reloaded in this one.
      const f = document.getElementById('sweep-mode-frame');
      try {
        const w = f && f.contentWindow;
        if (w && w.__sweepApp && w.__sweepApp.fresh !== mode) {
          const u = new URL(w.location.href);
          u.searchParams.delete('target');
          w.location.replace(u.href);
          await waitFor(() => { try { return f.contentWindow.__sweepApp && f.contentWindow.__sweepApp.fresh === mode && f.contentWindow.__sweepApp.ready; } catch { return false; } }, 30000);
        }
      } catch { /* not loaded yet */ }
      const st = await openSweep();
      if (!st || !st.app || st.app.fresh !== mode) return;
      await st.app.firstCheck();
    };
    demo.scenes['sweep-first-check'] = {
      title: 'Sweep: First check, Acme Web set up from its Orbit project with a design for four screens, tested, saved, then checked',
      run: firstCheckScene(true),
    };
    demo.scenes['sweep-first-check-empty'] = {
      title: 'Sweep: First check on a Sweep with no apps yet, Acme Web set up, tested, saved, then checked',
      run: firstCheckScene('empty'),
    };
    // The loop closed: the approved fix prompt lands on Orbit's Launchpad, is approved, runs and ships; then Sweep runs again and the
    // confirmed findings are gone (the two ruled Intended stay accepted, so the cart no longer shows drift).
    demo.scenes['sweep-fix-ships'] = {
      title: 'Sweep: the approved fix prompt lands in the Orbit pipeline, runs and ships, then a clean re-run',
      run: async () => {
        S.sweep = S.sweep || {};
        S.sweep.fixShipped = false;
        S.sweep.fixShipsMarks = {};
        const t0 = Date.now(), mark = (k) => { S.sweep.fixShipsMarks[k] = Math.round((Date.now() - t0) / 100) / 10; };
        const st = await openSweep();
        if (!st || !st.app) return;
        const app = st.app;
        await app.review('cart', { view: 'side' });
        mark('review');
        await app.rule('cart', [0, 1, 2, 3, 4, 5], []);
        await app.intend('cart', [6, 7]);
        mark('ruled');
        await sleep(500);
        app.prepareBatch();
        mark('fix-prompt');
        const doc = document.getElementById('sweep-mode-frame').contentDocument;
        const go = await waitFor(() => { const b = doc.getElementById('dpGo'); return b && !b.disabled && /dispatch/i.test(b.textContent) ? b : null; });
        await sleep(1800);
        if (go) go.click();
        const sent = await waitFor(() => demo.state.sweep && demo.state.sweep.lastDispatch && demo.state.sweep.lastDispatch.queuedId);
        await sleep(2200);
        const api = demo.state.scn && demo.state.scn.api;
        const row = sent && demo.state.queue.items.find((r) => 'q' + r.queueRowId === sent);
        if (!api || !row) return;
        await demo.ui.openPipeline();
        await demo.ui.openProject('acme-web', 'Status', { rect: demo.ui.freeRect() });
        // Keep the fix's card in view as it moves Launchpad -> Queued -> Running -> History.
        const follow = async () => {
          await sleep(700);
          const list = document.getElementById('rp-pipeline-list');
          const card = list && list.querySelector(`[data-queue-row-id="${row.queueRowId}"]`);
          if (card) list.scrollTop += card.getBoundingClientRect().top - list.getBoundingClientRect().top - 60;
        };
        await follow();
        await sleep(2500);
        api.approve(row); await follow();
        await sleep(2500);
        api.start(row); await follow();
        await sleep(7000);
        mark('pipeline');
        api.finish(row, 'shipped', { reportSummary: 'Fixed the 6 confirmed cart findings: the free-shipping banner is back, and the checkout button color and label, summary card padding, page heading and price contrast now match the design. A new Sweep visual check reports none of them.' });
        await follow();
        mark('shipped');
        S.sweep.fixShipped = true;
        await sleep(3500);
        // Re-run Sweep: the viewer's own setup sheet and running screen, then the cart again.
        if (demo.ui.closePipeline) demo.ui.closePipeline();
        await sleep(300);
        const again = await openSweep();
        if (!again || !again.app) return;
        again.app.reset();
        await sleep(600);
        mark('rerun');
        await again.app.startRun('visual');
        await sleep(1500);
        await waitFor(() => !again.app.running, 60000);
        await sleep(1200);
        await again.app.review('cart', { view: 'side' });
        mark('clean');
      },
    };
  }

  // ────────────────────────────────────────────────────────────────────
  // Everything below runs INSIDE the srcdoc iframe (it is serialised with toString()), so it must not
// reference anything from the closure above. Data arrives as the single argument.
// ──────────────────────────────────────────────────────────────────────────
const VIEWER_CSS = `
:root{--surface:#fbf9f4;--card:#fff;--cont:#f0eee9;--cont-hi:#e8e5de;--ink:#1b1c19;--ink2:#554336;--mut:#85766a;--line:rgba(136,115,100,.26);
--primary:#8d4b00;--primary-soft:rgba(141,75,0,.1);--ok:#2f7d4f;--ok-bg:rgba(47,125,79,.12);--diff:#b4440e;--diff-bg:rgba(180,68,14,.11);
--setup:#58698b;--setup-bg:rgba(88,105,139,.13);--high:#c2321f;--med:#c77700;--low:#7b8494;}
*{box-sizing:border-box;margin:0;padding:0}
html,body{height:100%;overflow:hidden;background:var(--surface);color:var(--ink);font-family:'Plus Jakarta Sans',system-ui,sans-serif;font-size:13px;-webkit-font-smoothing:antialiased}
button{font:inherit;color:inherit;background:none;border:0;cursor:pointer}
.ms{font-family:'Material Symbols Outlined';font-weight:400;font-style:normal;font-size:18px;line-height:1;letter-spacing:normal;text-transform:none;display:inline-block;white-space:nowrap;-webkit-font-feature-settings:'liga';font-feature-settings:'liga';vertical-align:middle;user-select:none}
.mono{font-family:'Geist Mono',ui-monospace,Consolas,monospace}
#app{height:100%;display:flex;flex-direction:column}
.top{height:54px;flex:none;display:flex;align-items:center;gap:12px;padding:0 18px;background:var(--cont);border-bottom:1px solid var(--line)}
.brand{display:flex;align-items:center;gap:10px}
.brand .logo{width:30px;height:30px;border-radius:9px;background:var(--primary);color:#fff;display:grid;place-items:center}
.brand b{font-size:16px;letter-spacing:-.01em}.brand small{display:block;font-size:10px;color:var(--mut);letter-spacing:.14em;text-transform:uppercase;margin-top:1px}
.chip{display:inline-flex;align-items:center;gap:6px;height:24px;padding:0 10px;border-radius:999px;background:var(--card);border:1px solid var(--line);font-size:11px;font-weight:600;color:var(--ink2);white-space:nowrap}
.chip .ms{font-size:14px;color:var(--mut)}
.chip.ok{background:var(--ok-bg);border-color:transparent;color:var(--ok)}.chip.ok .ms{color:var(--ok)}
.chip.diff{background:var(--diff-bg);border-color:transparent;color:var(--diff)}.chip.diff .ms{color:var(--diff)}
.chip.setup{background:var(--setup-bg);border-color:transparent;color:var(--setup)}.chip.setup .ms{color:var(--setup)}
.sp{flex:1}
.btn{display:inline-flex;align-items:center;justify-content:center;gap:7px;height:34px;padding:0 16px;border-radius:999px;font-weight:700;font-size:12.5px;border:1px solid var(--line);background:var(--card);color:var(--ink)}
.btn:hover{background:var(--cont)}.btn.primary{background:var(--primary);border-color:var(--primary);color:#fff}.btn.primary:hover{filter:brightness(1.08)}
.btn[disabled]{opacity:.7;cursor:default}.btn .ms{font-size:17px}
.body{flex:1;min-height:0;display:flex}
.nav{width:214px;flex:none;border-right:1px solid var(--line);background:var(--cont);display:flex;flex-direction:column;min-height:0}
.h{font-size:10px;font-weight:800;letter-spacing:.14em;text-transform:uppercase;color:var(--mut);padding:14px 16px 8px;display:flex;justify-content:space-between}
.srfs{overflow:auto;padding:0 8px;flex:1;min-height:0}
.srf{width:100%;display:flex;align-items:center;gap:10px;padding:9px 10px;border-radius:12px;text-align:left;margin-bottom:2px;border:1px solid transparent}
.srf:hover{background:rgba(255,255,255,.55)}.srf.sel{background:var(--card);border-color:var(--line);box-shadow:0 1px 3px rgba(60,35,10,.07)}
.srf .dot{width:9px;height:9px;border-radius:50%;flex:none;background:var(--ok)}.srf .dot.diff{background:var(--diff)}.srf .dot.setup{background:var(--setup)}.srf .dot.queued{background:#c9c2b8}
.srf .dot.run{background:var(--primary);animation:pulse 1s ease-in-out infinite}
@keyframes pulse{0%,100%{box-shadow:0 0 0 0 rgba(141,75,0,.45)}60%{box-shadow:0 0 0 6px rgba(141,75,0,0)}}
.srf .t{flex:1;min-width:0}.srf .t b{display:block;font-size:12.5px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.srf .t small{display:block;color:var(--mut);font-size:10.5px;margin-top:1px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tag{font-size:10px;font-weight:800;letter-spacing:.06em;padding:3px 7px;border-radius:6px;text-transform:uppercase;white-space:nowrap}
.tag.ok{background:var(--ok-bg);color:var(--ok)}.tag.diff{background:var(--diff-bg);color:var(--diff)}.tag.setup{background:var(--setup-bg);color:var(--setup)}.tag.queued{background:rgba(0,0,0,.06);color:var(--mut)}.tag.run{background:var(--primary-soft);color:var(--primary)}
.trend{margin:6px 12px 12px;padding:12px;border-radius:14px;background:var(--card);border:1px solid var(--line)}
.trend .bars{display:flex;align-items:flex-end;gap:6px;height:44px;margin-top:10px}
.trend .bars i{flex:1;border-radius:4px 4px 2px 2px;background:var(--diff);opacity:.35;display:block;position:relative}.trend .bars i:last-child{opacity:1}
.trend .bars i span{position:absolute;bottom:-14px;left:0;right:0;text-align:center;font-style:normal;font-size:9px;color:var(--mut)}
.trend p{font-size:10.5px;color:var(--mut);margin-top:20px;line-height:1.4}
.main{flex:1;min-width:0;display:flex;flex-direction:column;padding:14px 16px 12px;gap:10px}
.sh{display:flex;align-items:center;gap:10px;flex-wrap:wrap}.sh h2{font-size:18px;letter-spacing:-.015em}
.seg{display:inline-flex;background:var(--cont);border:1px solid var(--line);border-radius:999px;padding:2px}
.seg button{padding:5px 12px;border-radius:999px;font-size:11.5px;font-weight:700;color:var(--mut)}.seg button.on{background:var(--card);color:var(--ink);box-shadow:0 1px 2px rgba(60,35,10,.12)}
.tb{display:flex;align-items:center;gap:10px}.tb .meta{font-size:11px;color:var(--mut)}
.stagewrap{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;container-type:size}
.stage{position:relative;aspect-ratio:1440/900;width:min(100cqw,calc(100cqh * 1.6));height:auto;background:#fff;border-radius:12px;overflow:hidden;border:1px solid var(--line);box-shadow:0 6px 24px rgba(60,35,10,.1);user-select:none}
.stage img,.stage canvas{position:absolute;inset:0;width:100%;height:100%;display:block;pointer-events:none}
.stage .mockwrap{position:absolute;inset:0;clip-path:inset(0 calc(100% - var(--split)) 0 0)}
.handle{position:absolute;top:0;bottom:0;width:2px;margin-left:-1px;background:var(--primary);cursor:ew-resize;z-index:5;left:var(--split)}
.handle:before{content:'';position:absolute;top:0;bottom:0;left:-12px;right:-12px}
.knob{position:absolute;top:50%;left:50%;transform:translate(-50%,-50%);width:34px;height:34px;border-radius:50%;background:var(--primary);color:#fff;display:grid;place-items:center;box-shadow:0 2px 10px rgba(60,35,10,.35);border:2px solid #fff}
.lab{position:absolute;top:10px;z-index:6;font-size:10.5px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;padding:4px 9px;border-radius:7px;background:rgba(27,28,25,.78);color:#fff}
.lab.l{left:10px}.lab.r{right:10px;background:var(--primary)}
.pin{position:absolute;z-index:4;border:2px solid var(--c);background:color-mix(in srgb,var(--c) 10%,transparent);border-radius:6px;cursor:pointer;transition:background .15s}
.pin.absent{border-style:dashed;background:color-mix(in srgb,var(--c) 7%,transparent)}
.pin:hover,.pin.on{background:color-mix(in srgb,var(--c) 22%,transparent)}.pin.on{box-shadow:0 0 0 3px color-mix(in srgb,var(--c) 30%,transparent)}
.pin .n{position:absolute;left:-2px;top:-2px;transform:translate(-40%,-60%);min-width:18px;height:18px;padding:0 4px;border-radius:9px;background:var(--c);color:#fff;font-size:10px;font-weight:800;display:grid;place-items:center;border:1.5px solid #fff}
.pin.s-high{--c:var(--high)}.pin.s-medium{--c:var(--med)}.pin.s-low{--c:var(--low)}
.side{display:flex;gap:10px;width:100%;height:100%;align-items:center}
.side .pane{flex:1;min-width:0;display:flex;flex-direction:column;gap:6px}.side .pane .stage{height:auto;width:100%;aspect-ratio:1440/900}
.pane>b{font-size:10.5px;font-weight:800;letter-spacing:.06em;text-transform:uppercase;color:var(--mut)}
.layers{flex:none;display:grid;grid-template-columns:repeat(4,1fr);gap:8px}
.lay{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:9px 11px;min-width:0}
.lay .lh{display:flex;align-items:center;gap:6px;font-size:10px;font-weight:800;letter-spacing:.1em;text-transform:uppercase;color:var(--mut)}
.lay .lh .ms{font-size:15px}.lay .lh .ok{color:var(--ok)}.lay .lh .bad{color:var(--diff)}.lay .lh .skip{color:var(--setup)}
.lay .v{font-size:15px;font-weight:800;margin-top:4px;letter-spacing:-.01em}.lay .d{font-size:10.5px;color:var(--mut);margin-top:2px;line-height:1.35}
.vlm{margin:0 0 0;font-size:11.5px;line-height:1.45;color:var(--ink2);background:var(--card);border:1px solid var(--line);border-radius:12px;padding:8px 12px;display:flex;gap:9px;align-items:flex-start;flex:none}
.vlm .ms{font-size:17px;color:var(--primary);margin-top:1px}
.side-r{width:322px;flex:none;border-left:1px solid var(--line);background:var(--surface);display:flex;flex-direction:column;min-height:0}
.fh{padding:14px 16px 8px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}.fh b{font-size:14px;letter-spacing:-.01em}
.flist{flex:1;min-height:0;overflow:auto;padding:2px 10px 8px}
.fi{width:100%;text-align:left;border-radius:12px;padding:9px 10px;border:1px solid transparent;display:block;margin-bottom:3px}
.fi:hover{background:var(--cont)}.fi.on{background:var(--card);border-color:var(--line);box-shadow:0 1px 4px rgba(60,35,10,.08)}
.fi .row{display:flex;gap:9px;align-items:flex-start}
.num{flex:none;width:20px;height:20px;border-radius:50%;background:var(--c);color:#fff;font-size:10.5px;font-weight:800;display:grid;place-items:center;margin-top:1px}
.s-high{--c:var(--high)}.s-medium{--c:var(--med)}.s-low{--c:var(--low)}
.fi .tt{font-size:12.5px;font-weight:700;line-height:1.3}.fi .sub{display:flex;gap:5px;margin-top:5px;flex-wrap:wrap}
.mini{font-size:9.5px;font-weight:800;letter-spacing:.05em;text-transform:uppercase;padding:2px 6px;border-radius:5px;background:var(--cont-hi);color:var(--ink2)}
.mini.elig{background:var(--primary-soft);color:var(--primary)}
.det{margin:9px 0 2px 29px;border-top:1px dashed var(--line);padding-top:8px;font-size:11.5px;line-height:1.45}
.det dl{display:grid;grid-template-columns:62px 1fr;gap:5px 8px}.det dt{color:var(--mut);font-weight:700}.det dd{color:var(--ink2);word-break:break-word}
.ctxh{font-size:10px;font-weight:800;letter-spacing:.12em;text-transform:uppercase;color:var(--mut);padding:10px 8px 5px}
.foot{flex:none;padding:12px 14px 14px;border-top:1px solid var(--line);background:var(--cont);display:flex;flex-direction:column;gap:8px}
.foot .btns{display:flex;gap:8px}.foot .btns .btn{flex:1;padding:0 10px}.foot small{font-size:10.5px;color:var(--mut);line-height:1.4}
.empty{margin:auto;max-width:420px;text-align:center;padding:30px 20px}
.empty .big{width:58px;height:58px;border-radius:50%;display:grid;place-items:center;margin:0 auto 16px}.empty .big .ms{font-size:30px}
.empty h3{font-size:17px;letter-spacing:-.01em;margin-bottom:8px}.empty p{color:var(--ink2);line-height:1.55;font-size:12.5px}.empty .next{margin-top:14px;padding:10px 12px;border-radius:10px;background:var(--card);border:1px solid var(--line);text-align:left;font-size:11.5px;color:var(--ink2)}
.run{flex:1;min-height:0;display:flex;flex-direction:column;gap:10px}
.prog{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:12px 14px}
.prog .ph{display:flex;align-items:baseline;justify-content:space-between;gap:10px}.prog .ph b{font-size:15px}.prog .ph span{color:var(--mut);font-size:11.5px}
.bar{height:8px;border-radius:99px;background:var(--cont-hi);margin-top:10px;overflow:hidden}.bar i{display:block;height:100%;background:linear-gradient(90deg,var(--primary),#c77700);border-radius:99px;transition:width .35s ease}
.gates{display:flex;gap:6px;margin-top:11px}
.gate{flex:1;display:flex;align-items:center;gap:7px;padding:6px 9px;border-radius:9px;background:var(--cont);font-size:11px;font-weight:700;color:var(--mut)}
.gate.done{color:var(--ok);background:var(--ok-bg)}.gate.act{color:var(--primary);background:var(--primary-soft)}.gate .ms{font-size:15px}
.cards{display:grid;grid-template-columns:repeat(4,1fr);gap:8px}
.sc{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px 12px;min-width:0}
.sc .a{display:flex;justify-content:space-between;align-items:center;gap:6px}.sc b{font-size:12.5px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.sc .m{margin-top:6px;font-size:11px;color:var(--mut);line-height:1.4;min-height:30px}
.runrow{flex:1;min-height:0;display:flex;gap:10px}
.live{flex:0 0 57%;min-width:0;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:10px 12px;display:flex;flex-direction:column;gap:8px}
.live .lh{display:flex;align-items:center;gap:8px;font-size:10px;font-weight:800;letter-spacing:.1em;text-transform:uppercase;color:var(--mut)}
.lv{position:relative;flex:1;min-height:0;container-type:size;display:flex;align-items:center;justify-content:center}
.lvs{position:relative;width:min(100cqw,calc(100cqh * 1.6));aspect-ratio:1440/900;border-radius:8px;overflow:hidden;border:1px solid var(--line);background:#fff}
.lvs img,.lvs canvas{position:absolute;inset:0;width:100%;height:100%;display:block}
.lvs .rv{animation:reveal .85s linear forwards}
.scan{position:absolute;left:0;right:0;height:3px;background:var(--primary);box-shadow:0 0 14px 4px rgba(141,75,0,.45);animation:scan .85s linear forwards;z-index:3}
@keyframes scan{from{top:0}to{top:100%}}
@keyframes reveal{from{clip-path:inset(0 0 100% 0)}to{clip-path:inset(0)}}
.mk{position:absolute;background:rgba(88,105,139,.55);border:1.5px dashed #fff;border-radius:4px;z-index:2}
.phold{display:grid;place-items:center;height:100%;color:var(--mut);text-align:center;font-size:11.5px;line-height:1.5;padding:14px}
.log{flex:1;min-width:0;overflow:hidden;background:#241d16;color:#e9dfd0;border-radius:12px;padding:10px 12px;font-size:10.5px;line-height:1.55;display:flex;flex-direction:column;justify-content:flex-end}
.log div{white-space:normal;overflow:hidden;word-break:break-word}.log .t{color:#9c8b78}.log .g{color:#7fd4a0}.log .y{color:#f0c36a}.log .b{color:#8fc3ff}
.toast{position:fixed;left:50%;bottom:22px;transform:translateX(-50%);background:#2b2118;color:#fff7ea;padding:9px 16px;border-radius:999px;font-weight:700;font-size:12px;box-shadow:0 8px 28px rgba(0,0,0,.28);z-index:50;display:flex;gap:8px;align-items:center}
.modal{position:fixed;inset:0;background:rgba(27,28,25,.42);display:grid;place-items:center;z-index:40}
.mc{width:620px;max-width:92vw;max-height:84vh;background:var(--card);border-radius:18px;box-shadow:0 20px 70px rgba(0,0,0,.35);display:flex;flex-direction:column;overflow:hidden}
.mc header{padding:16px 20px;display:flex;align-items:center;gap:10px;border-bottom:1px solid var(--line)}.mc header b{font-size:15px}
.mc pre{margin:0;padding:16px 20px;overflow:auto;font-size:11.5px;line-height:1.6;background:#241d16;color:#e9dfd0;white-space:pre-wrap;flex:1}
.mc footer{padding:12px 20px;display:flex;justify-content:flex-end;gap:8px;border-top:1px solid var(--line);align-items:center}.mc footer small{margin-right:auto;color:var(--mut);font-size:11px}
`;

function sweepViewer(D) {
  try { const L = parent.__demo && parent.__demo.log && parent.__demo.log.errors; if (L) { window.addEventListener('error', (e) => L.push({ kind: 'iframe-error', msg: String(e.message), at: 'sweep-viewer:' + e.lineno })); window.addEventListener('unhandledrejection', (e) => L.push({ kind: 'iframe-rejection', msg: String((e.reason && (e.reason.stack || e.reason.message)) || e.reason).split('\n')[0] })); } } catch (e) { /* standalone */ }
  const $ = (s, r) => (r || document).querySelector(s);
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const VP = D.meta.viewport;
  const by = (id) => D.surfaces.find((s) => s.id === id);
  const STATUS = { match: ['MATCH', 'ok'], diff: ['DIFF', 'diff'], 'needs-setup': ['SETUP', 'setup'] };
  const ago = (mins) => (mins < 1 ? 'just now' : mins < 60 ? mins + ' min ago' : Math.round(mins / 60) + ' h ago');
  const nowClock = () => { const d = new Date(); return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':'); };

  const st = { sel: 'cart', mode: 'split', split: 0.55, finding: null, ratios: {}, runNo: D.meta.runNo, ranMinsAgo: D.meta.ranMinsAgo, view: 'compare', run: null, toast: null, modal: null };
  const ratioOf = (s) => (st.ratios[s.id] === undefined ? null : st.ratios[s.id]);

  // Real pixel diff of the two captures (same-origin images, so the canvas is never tainted).
  const imgCache = {};
  const loadImg = (src) => imgCache[src] || (imgCache[src] = new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = D.media + src; }));
  const diffCache = {};
  function computeDiff(s) {
    if (!s.mock) return Promise.resolve(null);
    if (diffCache[s.id]) return diffCache[s.id];
    diffCache[s.id] = (async () => {
      try {
        const [a, b] = await Promise.all([loadImg(s.mock), loadImg(s.build)]);
        const w = a.naturalWidth, h = a.naturalHeight;
        const ca = document.createElement('canvas'); ca.width = w; ca.height = h;
        const cb = document.createElement('canvas'); cb.width = w; cb.height = h;
        const xa = ca.getContext('2d', { willReadFrequently: true }), xb = cb.getContext('2d', { willReadFrequently: true });
        xa.drawImage(a, 0, 0); xb.drawImage(b, 0, 0);
        const da = xa.getImageData(0, 0, w, h).data, db = xb.getImageData(0, 0, w, h).data;
        const out = xa.createImageData(w, h), o = out.data;
        let n = 0;
        for (let i = 0; i < da.length; i += 4) {
          const d = Math.max(Math.abs(da[i] - db[i]), Math.abs(da[i + 1] - db[i + 1]), Math.abs(da[i + 2] - db[i + 2]));
          const lum = (db[i] * 0.3 + db[i + 1] * 0.59 + db[i + 2] * 0.11) * 0.28 + 184;
          if (d > 24) { n++; o[i] = 232; o[i + 1] = 60 + (d < 90 ? 70 : 0); o[i + 2] = 40; o[i + 3] = 255; } else { o[i] = o[i + 1] = o[i + 2] = lum; o[i + 3] = 255; }
        }
        const heat = document.createElement('canvas'); heat.width = w; heat.height = h; heat.getContext('2d').putImageData(out, 0, 0);
        return { ratio: n / (w * h), heat };
      } catch (e) { return { ratio: s.fallbackRatio === undefined ? 0 : s.fallbackRatio, heat: null }; }
    })();
    return diffCache[s.id];
  }

  // ── rendering ──────────────────────────────────────────────────────────
  const actionable = (s) => s.findings.filter((f) => f.dispatch);
  const ctxOf = (s) => s.findings.filter((f) => !f.dispatch);
  const counts = () => {
    const c = { match: 0, diff: 0, setup: 0, find: 0, act: 0 };
    D.surfaces.forEach((s) => { if (s.status === 'match') c.match++; else if (s.status === 'diff') c.diff++; else c.setup++; c.find += s.findings.length; c.act += actionable(s).length; });
    return c;
  };
  const spend = () => D.surfaces.reduce((a, s) => a + (s.vlm && s.vlm.cost ? s.vlm.cost : 0), 0);

  function renderTop() {
    const c = counts(), run = st.run && st.run.active;
    $('.top').innerHTML = '<div class="brand"><div class="logo"><span class="ms">cleaning_services</span></div><div><b>Sweep</b><small>Verification organ</small></div></div>'
      + '<span class="chip"><span class="ms">deployed_code</span>' + esc(D.meta.projectName) + ' &middot; <span class="mono">' + esc(D.meta.target) + '</span></span>'
      + '<span class="chip"><span class="ms">commit</span><span class="mono">' + esc(D.meta.build) + ' &middot; ' + esc(D.meta.commit) + '</span></span>'
      + '<span class="chip"><span class="ms">history</span>Run #' + st.runNo + ' &middot; ' + (run ? 'running now' : ago(st.ranMinsAgo)) + '</span><span class="sp"></span>'
      + '<span class="chip ok"><span class="ms">check_circle</span>' + c.match + ' match</span><span class="chip diff"><span class="ms">difference</span>' + c.diff + ' diff</span><span class="chip setup"><span class="ms">construction</span>' + c.setup + ' need setup</span>'
      + '<button class="btn primary" id="run-btn" ' + (run ? 'disabled' : '') + '><span class="ms">' + (run ? 'progress_activity' : 'play_arrow') + '</span>' + (run ? 'Running ' + st.run.done + '/' + D.surfaces.length : 'Run sweep') + '</button>';
    $('#run-btn').onclick = () => api.startRun();
  }

  function renderNav() {
    const run = st.run && st.run.active;
    const rows = D.surfaces.map((s) => {
      let tag, dot;
      const rs = st.run && st.run.state[s.id];
      if (st.run && st.run.active && rs !== 'done') { tag = rs === 'active' ? ['RUNNING', 'run'] : ['QUEUED', 'queued']; dot = rs === 'active' ? 'run' : 'queued'; }
      else { const t = STATUS[s.status]; const r = ratioOf(s); tag = [s.status === 'diff' && r !== null ? (r * 100).toFixed(1) + '%' : t[0], t[1]]; dot = t[1] === 'ok' ? '' : t[1]; }
      const sel = st.run && st.run.active ? false : st.sel === s.id;
      return '<button class="srf' + (sel ? ' sel' : '') + '" data-id="' + s.id + '"><span class="dot ' + dot + '"></span><span class="t"><b>' + esc(s.name) + '</b><small class="mono">' + esc(s.route) + '</small></span><span class="tag ' + tag[1] + '">' + tag[0] + '</span></button>';
    }).join('');
    const hist = D.runs.slice(); if (st.runNo > D.meta.runNo) hist.push({ no: st.runNo, diff: counts().diff });
    const bars = hist.slice(-6);
    $('.nav').innerHTML = '<div class="h"><span>Surfaces</span><span>' + D.surfaces.length + '</span></div><div class="srfs">' + rows + '</div>'
      + '<div class="trend" style="margin-bottom:0"><div class="h" style="padding:0">Last run &middot; #' + st.runNo + '</div><div style="margin-top:9px;display:grid;grid-template-columns:auto 1fr;gap:5px 12px;font-size:11.5px"><span style="color:var(--mut)">Trigger</span><b>' + (st.run && st.run.active || st.runNo === D.meta.runNo ? esc(D.meta.trigger) : 'manual run') + '</b><span style="color:var(--mut)">Smoke</span><b>' + D.surfaces.filter((s) => s.smoke === 'pass').length + ' / ' + D.surfaces.length + ' pass</b><span style="color:var(--mut)">Duration</span><b>' + (st.runNo > D.meta.runNo ? 'just now' : Math.floor(D.meta.durationSec / 60) + 'm ' + (D.meta.durationSec % 60) + 's') + '</b><span style="color:var(--mut)">VLM spend</span><b>$' + spend().toFixed(3) + '</b></div></div>'
      + '<div class="trend"><div class="h" style="padding:0">Diffs per run</div><div class="bars">' + bars.map((r) => '<i style="height:' + Math.max(8, r.diff * 6.5) + 'px" title="Run #' + r.no + '"><span>#' + r.no + '</span></i>').join('') + '</div><p>Convergence gate &middot; Mode ' + D.meta.mode + '. A person approves each queued fix in Pipeline.</p></div>';
    $('.nav').querySelectorAll('.srf').forEach((b) => { b.onclick = () => api.select(b.dataset.id); });
  }

  function pinsHtml(s) {
    return s.findings.map((f, i) => {
      const b = f.box; const on = st.finding === f.id;
      return '<button class="pin s-' + f.sev + (f.absent ? ' absent' : '') + (on ? ' on' : '') + '" data-f="' + f.id + '" style="left:' + (b.x / VP.w * 100) + '%;top:' + (b.y / VP.h * 100) + '%;width:' + (b.w / VP.w * 100) + '%;height:' + (b.h / VP.h * 100) + '%" title="' + esc(f.title) + '"><span class="n">' + (i + 1) + '</span></button>';
    }).join('');
  }

  function stageHtml(s) {
    const pins = pinsHtml(s);
    if (st.mode === 'side') {
      return '<div class="side"><div class="pane"><b>Mockup &middot; design reference</b><div class="stage"><img src="' + D.media + s.mock + '" alt=""></div></div>'
        + '<div class="pane"><b>Build &middot; captured at ' + VP.w + '&times;' + VP.h + '</b><div class="stage"><img src="' + D.media + s.build + '" alt="">' + pins + '</div></div></div>';
    }
    if (st.mode === 'diff') {
      return '<div class="stage" id="stage"><img src="' + D.media + s.build + '" alt="" style="opacity:.25"><canvas id="heat" width="' + VP.w + '" height="' + VP.h + '"></canvas><span class="lab r">Pixel diff &middot; &Delta; &gt; 24/255</span>' + pins + '</div>';
    }
    return '<div class="stage" id="stage" style="--split:' + (st.split * 100) + '%"><img src="' + D.media + s.build + '" alt=""><div class="mockwrap"><img src="' + D.media + s.mock + '" alt=""></div>'
      + '<span class="lab l">Mockup</span><span class="lab r">Build</span><div class="handle" id="handle"><span class="knob"><span class="ms">code</span></span></div>' + pins + '</div>';
  }

  function layersHtml(s) {
    const r = ratioOf(s); const pct = r === null ? '…' : (r * 100).toFixed(2) + '%'; const clean = r !== null && r < 0.0005;
    const structMis = s.findings.filter((f) => /structural/.test(f.layer)).length;
    const v = s.vlm || {};
    const icon = (ok) => '<span class="ms ' + (ok ? 'ok' : 'bad') + '">' + (ok ? 'check_circle' : 'error') + '</span>';
    const cards = [
      '<div class="lay"><div class="lh"><span class="ms ok">check_circle</span>Mask</div><div class="v">' + s.masks.length + ' region' + (s.masks.length === 1 ? '' : 's') + '</div><div class="d">' + (s.masks.length ? esc(s.masks.join(' · ')) : 'Nothing dynamic to mask') + '</div></div>',
      '<div class="lay"><div class="lh">' + icon(clean) + 'Pixel gate</div><div class="v">' + pct + '</div><div class="d">' + (clean ? 'Identical to the reference' : 'of pixels differ &middot; threshold 0.05%') + '</div></div>',
      '<div class="lay"><div class="lh">' + icon(structMis === 0) + 'Structural</div><div class="v">' + (structMis === 0 ? 'Clean' : structMis + ' mismatch' + (structMis === 1 ? '' : 'es')) + '</div><div class="d">' + s.nodes + ' nodes compared &middot; layout, tokens, text</div></div>',
      v.skipped ? '<div class="lay"><div class="lh"><span class="ms skip">fast_forward</span>VLM judge</div><div class="v">Skipped</div><div class="d">Pixel-clean pair, no model call &middot; $0.000</div></div>'
        : '<div class="lay"><div class="lh"><span class="ms ok">check_circle</span>VLM judge</div><div class="v">Tier ' + v.tier + ' &middot; $' + v.cost.toFixed(3) + '</div><div class="d">' + (v.tokIn / 1000).toFixed(1) + 'k in &middot; ' + v.tokOut + ' out &middot; ' + s.findings.filter((f) => /vlm/.test(f.layer)).length + ' findings merged</div></div>',
    ];
    return '<div class="layers">' + cards.join('') + '</div>' + (v.verdict ? '<div class="vlm"><span class="ms">auto_awesome</span><span>' + esc(v.verdict) + '</span></div>' : '');
  }

  function renderMain() {
    const s = by(st.sel); const main = $('.main');
    if (st.view === 'run') { main.innerHTML = runHtml(); const cur = D.surfaces.find((x) => st.run.state[x.id] === 'active'); if (cur && cur.mock && st.run.stage === 2) computeDiff(cur).then((d) => { const cv = $('#livecv'); if (cv && d && d.heat) cv.getContext('2d').drawImage(d.heat, 0, 0); }); return; }
    const [lab, cls] = STATUS[s.status];
    let html = '<div class="sh"><h2>' + esc(s.name) + '</h2><span class="chip mono">' + esc(s.route) + '</span><span class="chip">' + esc(s.state) + '</span><span class="tag ' + cls + '">' + lab + '</span>'
      + '<span class="chip ' + (s.smoke === 'pass' ? 'ok' : 'diff') + '"><span class="ms">' + (s.smoke === 'pass' ? 'check' : 'close') + '</span>Smoke ' + s.smoke + '</span><span class="sp"></span>';
    if (s.status !== 'needs-setup') {
      html += '<div class="seg" id="seg"><button data-m="split" class="' + (st.mode === 'split' ? 'on' : '') + '">Split</button><button data-m="side" class="' + (st.mode === 'side' ? 'on' : '') + '">Side by side</button><button data-m="diff" class="' + (st.mode === 'diff' ? 'on' : '') + '">Pixel diff</button></div>';
    }
    html += '</div>';
    if (s.status === 'needs-setup') {
      html += '<div class="empty"><div class="big" style="background:var(--setup-bg);color:var(--setup)"><span class="ms">construction</span></div><h3>' + esc(s.setup.title) + '</h3><p>' + esc(s.setup.body) + '</p>'
        + '<div class="next"><b class="mono" style="font-size:10px;letter-spacing:.08em;text-transform:uppercase;color:var(--setup)">' + esc(s.setup.code) + '</b><br>' + esc(s.setup.next) + '</div></div>';
    } else {
      html += '<div class="stagewrap">' + stageHtml(s) + '</div>' + layersHtml(s);
    }
    main.innerHTML = html;
    const seg = $('#seg'); if (seg) seg.querySelectorAll('button').forEach((b) => { b.onclick = () => api.setMode(b.dataset.m); });
    main.querySelectorAll('.pin').forEach((p) => { p.onclick = () => api.selectFinding(p.dataset.f); });
    wireHandle();
    if (st.mode === 'diff') computeDiff(s).then((d) => { const cv = $('#heat'); if (cv && d && d.heat) cv.getContext('2d').drawImage(d.heat, 0, 0); });
    if (s.mock) computeDiff(s).then((d) => { if (d && st.ratios[s.id] !== d.ratio) { st.ratios[s.id] = d.ratio; renderNav(); renderLayersOnly(); } });
  }
  function renderLayersOnly() { const s = by(st.sel); const l = $('.layers'); if (!l || !s || st.view === 'run') return; const tmp = document.createElement('div'); tmp.innerHTML = layersHtml(s); l.replaceWith(tmp.firstChild); }

  function wireHandle() {
    const h = $('#handle'), stage = $('#stage'); if (!h || !stage) return;
    const move = (e) => { const r = stage.getBoundingClientRect(); st.split = Math.max(0.04, Math.min(0.96, (e.clientX - r.left) / r.width)); stage.style.setProperty('--split', st.split * 100 + '%'); };
    h.onpointerdown = (e) => { h.setPointerCapture(e.pointerId); h.onpointermove = move; e.preventDefault(); };
    h.onpointerup = () => { h.onpointermove = null; };
    stage.onclick = (e) => { if (e.target.closest('.pin') || e.target === h) return; move(e); };
  }

  function renderFindings() {
    const el = $('.side-r'); const s = by(st.sel);
    if (st.view === 'run') {
      const r = st.run; const done = D.surfaces.filter((x) => r.state[x.id] === 'done');
      el.innerHTML = '<div class="fh"><b>Live verdicts</b><span class="chip">' + done.length + ' / ' + D.surfaces.length + '</span></div><div class="flist">' + (done.length ? done.slice().reverse().map((x) => {
        const t = STATUS[x.status];
        return '<div class="fi"><div class="row"><span class="tag ' + t[1] + '" style="margin-top:1px">' + t[0] + '</span><div style="flex:1"><div class="tt">' + esc(x.name) + '</div><div class="sub"><span class="mini">' + (x.status === 'needs-setup' ? 'no reference' : x.findings.length + ' finding' + (x.findings.length === 1 ? '' : 's')) + '</span>'
          + (actionable(x).length ? '<span class="mini elig">' + actionable(x).length + ' actionable</span>' : '') + (x.vlm && x.vlm.cost ? '<span class="mini">$' + x.vlm.cost.toFixed(3) + '</span>' : '') + '</div></div></div></div>';
      }).join('') : '<div style="color:var(--mut);padding:14px 10px;line-height:1.5">Verdicts appear here as each surface clears the gates. Nothing is dispatched during a run.</div>') + '</div>'
        + '<div class="foot"><small>Grounded verdicts only: a fix is only proposed from persisted findings, and never during a diff pass.</small></div>';
      return;
    }
    const act = actionable(s), ctx = ctxOf(s);
    const item = (f) => {
      const i = s.findings.indexOf(f); const on = st.finding === f.id;
      return '<button class="fi s-' + f.sev + (on ? ' on' : '') + '" data-f="' + f.id + '"><div class="row"><span class="num">' + (i + 1) + '</span><div style="flex:1;min-width:0"><div class="tt">' + esc(f.title) + '</div><div class="sub"><span class="mini">' + esc(f.kind) + '</span><span class="mini">' + esc(f.layer) + '</span>' + (f.dispatch ? '<span class="mini elig">dispatch eligible</span>' : '') + '</div></div></div>'
        + (on ? '<div class="det"><dl><dt>Where</dt><dd class="mono">' + esc(f.where) + '</dd><dt>Expected</dt><dd>' + esc(f.expected) + '</dd><dt>Actual</dt><dd>' + esc(f.actual) + '</dd><dt>Severity</dt><dd>' + f.sev + (f.note ? ' &middot; ' + esc(f.note) : '') + '</dd><dt>Finding</dt><dd class="mono">' + esc(f.fp) + '</dd></dl></div>' : '') + '</button>';
    };
    let h = '<div class="fh"><b>Findings</b>' + (s.findings.length ? '<span class="chip diff">' + act.length + ' actionable</span><span class="chip">' + ctx.length + ' context</span>' : (s.status === 'match' ? '<span class="chip ok">clean</span>' : '<span class="chip setup">not compared</span>')) + '</div><div class="flist">';
    if (!s.findings.length) h += '<div style="padding:18px 12px;color:var(--ink2);line-height:1.55">' + (s.status === 'match' ? 'No findings. The pixel gate is clean, so the VLM judge was skipped and nothing was spent.' : 'No comparison was possible for this surface, so there are no findings to show.') + '</div>';
    if (act.length) { h += '<div class="ctxh">Actionable &middot; can become a fix</div>' + act.map(item).join(''); }
    if (ctx.length) { h += '<div class="ctxh">Context &middot; never a fix trigger</div>' + ctx.map(item).join(''); }
    h += '</div><div class="foot"><div class="btns"><button class="btn" id="prev-btn"' + (act.length ? '' : ' disabled') + '><span class="ms">visibility</span>Preview fix</button><button class="btn primary" id="q-btn"' + (act.length ? '' : ' disabled') + '><span class="ms">send</span>Queue fix</button></div>'
      + '<small>' + (act.length ? 'Dry run first. Mode ' + D.meta.mode + ' queues one fix for ' + esc(D.meta.projectName) + ' and waits for your approval.' : 'Nothing is dispatchable on this surface.') + '</small></div>';
    el.innerHTML = h;
    el.querySelectorAll('.fi').forEach((b) => { b.onclick = () => api.selectFinding(st.finding === b.dataset.f ? null : b.dataset.f); });
    const pv = $('#prev-btn'), qb = $('#q-btn'); if (pv) pv.onclick = () => api.preview(); if (qb) qb.onclick = () => api.queue();
  }

  // ── run console ──────────────────────────────────────────────────────
  const STAGES = [['capture', 'photo_camera', 'Capture'], ['mask', 'blur_on', 'Mask'], ['pixel', 'grid_on', 'Pixel'], ['struct', 'account_tree', 'Structural'], ['judge', 'auto_awesome', 'VLM judge']];
  function liveHtml(cur, r) {
    const head = '<div class="lh"><span class="ms" style="color:var(--primary);font-size:16px">photo_camera</span>Live capture' + (cur ? ' &middot; <span class="mono" style="text-transform:none;letter-spacing:0">' + esc(cur.route) + '</span>' : '') + '<span class="sp"></span>' + (cur ? '<span class="tag run">' + STAGES[r.stage][2] + '</span>' : '') + '</div>';
    if (!cur) return head + '<div class="phold">' + (r.finished ? 'Run complete. Opening the Cart report&hellip;' : 'Launching the browser&hellip;') + '</div>';
    if (!cur.build) return head + '<div class="lv"><div class="phold"><div><span class="ms" style="font-size:30px;color:var(--setup)">construction</span><br>No mockup mapped for ' + esc(cur.name) + '.<br>Capturing for smoke checks only.</div></div></div>';
    const src = D.media + cur.build; let inner = '';
    if (r.stage === 0) inner = '<img class="rv" src="' + src + '" alt=""><div class="scan"></div>';
    else if (r.stage === 1) inner = '<img src="' + src + '" alt="">' + (cur.masks.length ? '<div class="mk" style="left:' + (1338 / VP.w * 100) + '%;top:' + (14 / VP.h * 100) + '%;width:' + (46 / VP.w * 100) + '%;height:' + (46 / VP.h * 100) + '%"></div>' : '') + (cur.masks.length > 1 ? '<div class="mk" style="left:' + (120 / VP.w * 100) + '%;top:' + (176 / VP.h * 100) + '%;width:' + (320 / VP.w * 100) + '%;height:' + (22 / VP.h * 100) + '%"></div>' : '');
    else if (r.stage === 2) inner = '<img src="' + src + '" alt="" style="opacity:.25"><canvas id="livecv" width="' + VP.w + '" height="' + VP.h + '"></canvas>';
    else inner = '<img src="' + src + '" alt="">' + (r.stage >= 3 ? pinsHtml(cur).replace(/<button/g, '<span').replace(/<\/button>/g, '</span>') : '');
    return head + '<div class="lv"><div class="lvs">' + inner + '</div></div>';
  }
  function runHtml() {
    const r = st.run; const n = D.surfaces.length; const pct = Math.round(((r.done + r.stageFrac) / n) * 100);
    const cur = D.surfaces.find((x) => r.state[x.id] === 'active');
    const gates = STAGES.map((g, i) => '<div class="gate ' + (!cur ? (r.finished ? 'done' : '') : i < r.stage ? 'done' : i === r.stage ? 'act' : '') + '"><span class="ms">' + (cur && i < r.stage || r.finished ? 'check_circle' : g[1]) + '</span>' + g[2] + '</div>').join('');
    const cards = D.surfaces.map((x) => {
      const rs = r.state[x.id]; let tag = ['QUEUED', 'queued'], m = 'Waiting for the browser';
      if (rs === 'active') { tag = ['RUNNING', 'run']; m = STAGES[r.stage][2] + '…'; }
      if (rs === 'done') { const t = STATUS[x.status]; tag = [t[0], t[1]]; m = x.status === 'match' ? 'Pixel-clean · VLM skipped' : x.status === 'diff' ? x.findings.length + ' findings · ' + ((ratioOf(x) || 0) * 100).toFixed(2) + '% pixels' : 'No reference mapped'; }
      return '<div class="sc"><div class="a"><b>' + esc(x.name) + '</b><span class="tag ' + tag[1] + '">' + tag[0] + '</span></div><div class="m">' + m + '</div></div>';
    }).join('');
    return '<div class="run"><div class="prog"><div class="ph"><b>' + (r.finished ? 'Run #' + st.runNo + ' complete' : 'Run #' + st.runNo + ' &middot; ' + (cur ? 'checking ' + esc(cur.name) : 'starting the browser')) + '</b><span>' + (r.finished ? 'took ' + r.elapsed + 's' : (r.done + (cur ? 1 : 0)) + ' of ' + n + ' surfaces') + ' &middot; $' + r.cost.toFixed(3) + ' VLM spend</span></div>'
      + '<div class="bar"><i style="width:' + (r.finished ? 100 : pct) + '%"></i></div><div class="gates">' + gates + '</div></div><div class="cards">' + cards + '</div>'
      + '<div class="runrow"><div class="live">' + liveHtml(cur, r) + '</div><div class="log mono">' + r.log.slice(-14).map((l) => '<div><span class="t">' + l[0] + '</span> <span class="' + l[1] + '">' + esc(l[2]) + '</span></div>').join('') + '</div></div></div>';
  }
  function logLine(color, text) { st.run.log.push([nowClock(), color, text]); }

  // ── public API (also used by the demo scenes) ────────────────────────
  function paint() { renderTop(); renderNav(); renderMain(); renderFindings(); }
  const api = {
    ready: false,
    state: st,
    reset() { if (st.run && st.run.active) return; st.view = 'compare'; st.run = null; st.finding = null; st.modal = null; paint(); },
    async select(id, o) {
      if (st.run && st.run.active) return;
      o = o || {}; st.sel = id; st.view = 'compare'; if (o.mode) st.mode = o.mode; if (o.split !== undefined) st.split = o.split; st.finding = o.finding || null;
      paint(); await Promise.all([computeDiff(by(id)), sleep(60)]); return true;
    },
    setMode(m) { st.mode = m; renderMain(); },
    selectFinding(id) { st.finding = id; renderMain(); renderFindings(); const el = $('.fi.on'); if (el) el.scrollIntoView({ block: 'nearest' }); },
    sweepSlider(to, ms) {
      const stage = $('#stage'); if (!stage || st.mode !== 'split') return; const from = st.split, t0 = performance.now();
      const step = (t) => { const k = Math.min(1, (t - t0) / ms), e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2; st.split = from + (to - from) * e; const s2 = $('#stage'); if (s2) s2.style.setProperty('--split', st.split * 100 + '%'); if (k < 1) requestAnimationFrame(step); };
      requestAnimationFrame(step);
    },
    preview() {
      const s = by(st.sel), act = actionable(s);
      const body = ['Target: ' + D.meta.projectName + ' (' + D.meta.project + ')  |  surface: ' + s.id + '  |  reference: references/' + D.meta.target + '/' + s.id + '.html', '',
        'orbit_queue_prompt   DRY RUN, nothing is queued', '  project:     ' + D.meta.project, '  title:       [' + D.meta.projectName + '] Sweep fix: ' + s.name + ' (' + act.length + ' grounded finding' + (act.length === 1 ? '' : 's') + ')', '  complexity:  medium', '  grounded in: ' + act.map((f) => f.fp).join(', '), '',
        '## Context', 'Sweep compared the built ' + s.name + ' screen (' + s.route + ') with its mockup at ' + VP.w + 'x' + VP.h + '. Pixel gate failed; the findings below are persisted in out/' + D.meta.target + '/diff/' + s.id + '.json.', '',
        '## Task'].concat(act.map((f, i) => (i + 1) + '. ' + f.title + '\n   ' + f.where + '  expected: ' + f.expected + '  |  actual: ' + f.actual)).concat(['', '## Verification', 'Re-run Sweep for ' + s.id + '. The fix is done when the actionable finding set is empty.', '', '## FAILURE CONDITIONS', '- Any change outside the files that own the listed selectors.', '- Touching findings marked context (info / accepted / quarantined).']).join('\n');
      st.modal = '<div class="modal" id="modal"><div class="mc"><header><span class="ms" style="color:var(--primary)">visibility</span><b>Fix prompt preview</b><span class="sp"></span><span class="chip">Mode ' + D.meta.mode + '</span></header><pre>' + esc(body) + '</pre><footer><small>Dispatch never happens during a diff pass. Orbit assigns the prompt number.</small><button class="btn" id="m-close">Close</button><button class="btn primary" id="m-queue"><span class="ms">send</span>Queue fix</button></footer></div></div>';
      document.body.insertAdjacentHTML('beforeend', st.modal);
      $('#m-close').onclick = () => $('#modal').remove(); $('#m-queue').onclick = () => { $('#modal').remove(); api.queue(); };
    },
    async queue() {
      const s = by(st.sel);
      try { await parent.fetch('/api/sweep-convergence/run', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ project: D.meta.project, target: s.id }) }); } catch (e) { /* demo only */ }
      api.toast('Fix queued for ' + D.meta.projectName + ' · waiting for your approval in Pipeline');
    },
    toast(t) { const old = $('.toast'); if (old) old.remove(); document.body.insertAdjacentHTML('beforeend', '<div class="toast"><span class="ms" style="color:#7fd4a0">check_circle</span>' + esc(t) + '</div>'); setTimeout(() => { const x = $('.toast'); if (x) x.remove(); }, 3600); },
    async startRun(opts) {
      if (st.run && st.run.active) return; opts = opts || {}; const k = opts.speed || 1;
      st.view = 'run'; st.finding = null; const t0 = Date.now();
      st.run = { active: true, finished: false, done: 0, stage: 0, stageFrac: 0, state: {}, log: [], cost: 0, elapsed: 0 };
      D.surfaces.forEach((s) => { st.run.state[s.id] = 'queued'; });
      st.runNo += 1; paint();
      logLine('b', 'run #' + st.runNo + ' started · target ' + D.meta.target + ' · ' + D.surfaces.length + ' surfaces · ' + VP.w + 'x' + VP.h + ' @' + VP.dpr + 'x');
      logLine('t', 'launching chromium (headless) · build ' + D.meta.build + ' ' + D.meta.commit);
      await sleep(900 * k);
      const dur = [850, 520, 620, 760, 1500];
      for (const s of D.surfaces) {
        const r = st.run; r.state[s.id] = 'active'; r.stage = 0; r.stageFrac = 0; logLine('b', 'surface ' + s.id + ' · ' + s.route + ' · ' + s.state);
        for (let i = 0; i < STAGES.length; i++) {
          r.stage = i; r.stageFrac = i / STAGES.length; paint();
          if (i === 1 && s.status === 'needs-setup') { logLine('y', s.id + ': ' + s.setup.code + ' · no reference, smoke only'); await sleep(dur[1] * k); break; }
          if (i === 4 && s.vlm && s.vlm.skipped) { logLine('g', s.id + ': pixel-clean, VLM skipped · $0.000'); await sleep(260 * k); break; }
          const d = await computeDiff(s); const pct = d ? (d.ratio * 100).toFixed(2) : '0.00';
          if (i === 0) logLine('t', s.id + ': captured ' + VP.w + 'x' + VP.h + ' in ' + (s.ms / 1000).toFixed(1) + 's · smoke ' + s.smoke);
          if (i === 1) logLine('t', s.id + ': ' + s.masks.length + ' region' + (s.masks.length === 1 ? '' : 's') + ' masked');
          if (i === 2) logLine(d && d.ratio > 0.0005 ? 'y' : 'g', s.id + ': pixel gate ' + pct + '% differ (threshold 0.05%)');
          if (i === 3) logLine(s.findings.length ? 'y' : 'g', s.id + ': structural ' + s.nodes + ' nodes, ' + s.findings.filter((f) => /structural/.test(f.layer)).length + ' mismatches');
          if (i === 4) { r.cost += s.vlm.cost; logLine('g', s.id + ': VLM judge tier ' + s.vlm.tier + ' · ' + s.vlm.tokIn + ' in / ' + s.vlm.tokOut + ' out · $' + s.vlm.cost.toFixed(3)); }
          await sleep(dur[i] * k);
        }
        r.state[s.id] = 'done'; r.done += 1; r.stageFrac = 0; logLine(s.status === 'match' ? 'g' : s.status === 'diff' ? 'y' : 'b', s.id + ' → ' + STATUS[s.status][0].toLowerCase() + (s.findings.length ? ' · ' + s.findings.length + ' findings' : ''));
        paint();
      }
      const r = st.run; r.finished = true; r.elapsed = Math.round((Date.now() - t0) / 1000); st.ranMinsAgo = 0;
      const c = counts(); logLine('g', 'run #' + st.runNo + ' complete · ' + c.match + ' match · ' + c.diff + ' diff · ' + c.setup + ' setup · ' + c.act + ' actionable · $' + r.cost.toFixed(3));
      r.active = false; paint(); await sleep(2200 * k);
      if (st.run === r) { st.view = 'compare'; st.sel = 'cart'; st.finding = 'cart-1'; st.mode = 'split'; st.split = 0.55; paint(); api.toast('Run #' + st.runNo + ' complete · ' + c.act + ' actionable findings'); }
    },
  };
  window.__sweep = api;
  document.getElementById('app').innerHTML = '<div class="top"></div><div class="body"><div class="nav"></div><div class="main"></div><div class="side-r"></div></div>';
  // images first, then the first paint, so the stage never shows a half-loaded frame
  Promise.all(D.surfaces.filter((s) => s.mock).flatMap((s) => [loadImg(s.mock), loadImg(s.build)]).map((p) => p.catch(() => null))).then(async () => {
    st.finding = 'cart-1'; paint(); api.ready = true;
    for (const s of D.surfaces) { if (s.mock) { const d = await computeDiff(s); st.ratios[s.id] = d.ratio; } }
    if (!(st.run && st.run.active)) { renderNav(); renderLayersOnly(); }
  });
}
})();
