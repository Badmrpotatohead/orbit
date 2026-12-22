// Orbit demo mode — Sweep's REAL viewer, on synthetic data. Owner: features workstream.
//
// This file runs INSIDE the iframe at /sweep-app/ (the dashboard's Sweep workspace). That document is Sweep's own viewer/index.html,
// served from the copy vendored in demo/vendor/sweep/ (or a read-only live checkout) by scripts/serve-demo.mjs / build-demo.mjs, with
// demo/runtime/shim.js and THIS file injected before any of its scripts. The parent's shim does not reach into an iframe document,
// so this document carries its own: the shim replaces fetch / EventSource / WebSocket, and this file answers what Sweep's server
// (viewer/serve.js, :7357) would.
//
// What the real viewer asks its server for (viewer/sweep-v2/real-data.js, surfaces.js, review.js; the server side is
// viewer/serve.js handleVerdict:362, handleAccept:604, handleDispatchPreview:1450, handleDispatchFinding:1478,
// handleDispatchStatus:1609, handleRunCheck:1798, handleAutomationConfig:1836, handleVlmProviders:1878, handleRunTargets:1891,
// handleOnboardTarget(s):1904/1923, handleReviewRuling(s):1940/1999, and the static /out/ and /viewer/ roots, :63):
//   /out/portfolio.json                            the list of targets that have results
//   /out/<target>/{diff,smoke,determinism,heuristics}/_summary.json and <surface>.json     the harness output records
//   /out/<target>/reference/{comparison,judgment}-manifest.json                            the reference lane
//   /out/<target>/{mockup,impl}/<surface>.png      the two captures of every surface (<img src>: real files, see below)
//   /api/verdict, /api/dispatch-*, /api/review-ruling(s), /api/accept, /api/run-*, /api/automation-config, /api/vlm-providers ...
// Everything is answered from the cast below: the fictional Acme Web storefront, seven screens, whose mockup-vs-build renders are
// the original art in demo/runtime/media/sweep/ (served by serve-demo.mjs / build-demo.mjs as /out/acme-web/{mockup,impl}/*.png,
// because an <img src> cannot be intercepted by a script). No harness, browser, model or Orbit queue is ever called: a "run" is a
// timed replay through the viewer's own progress UI, and a dispatched fix only lands in the in-page ledger.
//
// The viewer has no seeded targets (Sweep #132): it lists what /out/portfolio.json reports results for, plus local registrations
// (/api/onboard-targets). So Acme Web is discovered from the portfolio, Pocket Notes and Acme Admin are registered local targets, and
// their names and icons are the identities the viewer itself keeps in its preferences. The guided "First check" wizard
// (viewer/sweep-v2/first-check.js, server harness/first-check.js) is answered too: /api/first-check/{projects,connect,test,save}, against
// a pretend Acme Web storefront at http://localhost:3000 whose pages are the demo's captures. Nothing is crawled, launched or written.
//
// First-check mode (the scene `sweep-first-check` sets parent.__demo.state.sweep.firstCheck before the iframe loads; standalone:
// ?first-check=1): Acme Web is not set up yet. It has no results and no registration until the wizard saves it, and its first check
// then covers only the screens the wizard saved.
//
// It exposes window.__sweepApp for the dashboard-side scenes (features/sweep.js). Nothing in the vendored files is edited.
(() => {
  'use strict';
  const demo = window.__demo;
  if (!demo) return;
  const fx = demo.fixtures;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const SLUG = 'acme-web';
  const VP = { w: 1440, h: 900 };
  const T0 = Date.now();
  const iso = (minAgo = 0) => new Date(T0 - minAgo * 60000).toISOString();
  // first-check mode: true (the cast's other apps are registered) or 'empty' (nothing is: the viewer opens on "No targets yet")
  let FRESH = false;
  try {
    const q = new URLSearchParams(location.search).get('first-check');
    FRESH = q != null ? (q === 'empty' ? 'empty' : true) : ((parent !== window && parent.__demo && parent.__demo.state && parent.__demo.state.sweep && parent.__demo.state.sweep.firstCheck) || false);
  } catch { /* standalone */ }

  // Errors of this document count for the parent's probe (--strict), as the srcdoc stand-in did.
  try {
    const L = parent.__demo && parent.__demo.log && parent.__demo.log.errors;
    if (L) {
      window.addEventListener('error', (e) => L.push({ kind: 'iframe-error', msg: String(e.message), at: 'sweep-app:' + e.lineno }));
      window.addEventListener('unhandledrejection', (e) => L.push({ kind: 'iframe-rejection', msg: String((e.reason && (e.reason.stack || e.reason.message)) || e.reason).split('\n')[0] }));
    }
  } catch { /* standalone */ }

  // The viewer keeps preferences, rulings and a dismissed-nudge flag in localStorage (same origin as the dashboard). A demo starts
  // from a known state every time, so its own keys are cleared, then seeded with the review the workspace opens on.
  // The identities (name, icon, tint) are what the viewer saves there when an app is set up; in first-check mode the wizard saves
  // Acme Web's own. The wizard keeps an unfinished draft in sessionStorage, cleared too.
  try {
    for (const k of Object.keys(localStorage)) if (/^sweep[.A-Z]/.test(k)) localStorage.removeItem(k);
    localStorage.setItem('sweep.dashboard.preferences.v1', JSON.stringify({
      review: { view: 'side', findTab: 'visual' },
      targets: {
        [SLUG]: FRESH ? { activeId: 'cart' } : { activeId: 'cart', openMode: 'checkout-flow', displayName: 'Acme Web', glyph: 'storefront', tint: '#0EA5E9' },
        'pocket-notes': { displayName: 'Pocket Notes', glyph: 'sticky_note_2', tint: '#10B981' },
        'acme-admin': { displayName: 'Acme Admin', glyph: 'admin_panel_settings', tint: '#F59E0B' },
      },
    }));
    for (const k of Object.keys(sessionStorage)) if (/^sweep[.A-Z]/.test(k)) sessionStorage.removeItem(k);
  } catch { /* storage blocked: the viewer starts from its defaults */ }

  // ── helpers ────────────────────────────────────────────────────────────────────────────────────────────────────
  // 16 hex chars from a string (cyrb53, twice): ids that stay the same between visits.
  function hex(str, n = 16) {
    let out = '';
    for (let seed = 1; out.length < n; seed++) {
      let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
      for (let i = 0; i < str.length; i++) { const c = str.charCodeAt(i); h1 = Math.imul(h1 ^ c, 2654435761); h2 = Math.imul(h2 ^ c, 1597334677); }
      h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
      h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
      out += (h2 >>> 0).toString(16).padStart(8, '0') + (h1 >>> 0).toString(16).padStart(8, '0');
    }
    return out.slice(0, n);
  }
  const pct = (v) => Math.round(v * 100) / 100;

  // ── the cast: Acme Web, seven screens ──────────────────────────────────────────────────────────────────────────────
  // Boxes are in the 1440x900 capture's pixel space (measured from the rendered pages); pins are their centres in percent.
  // sev: high | med | low. source: vlm (judged from the pictures) | structural (measured from the DOM).
  const F = (id, sev, category, source, title, where, wrong, why, box) => ({
    id, sev, category, source, title, where, wrong, why, box,
    pin: { side: 'current', x: pct((box.x + box.w / 2) / VP.w * 100), y: pct((box.y + box.h / 2) / VP.h * 100) },
    confidence: source === 'structural' ? 'high' : 'medium',
  });
  const ALL_SURFACES = [
    { id: 'home', grp: 'Storefront', state: 'Home · signed out', route: '/', status: 'match', nodes: [64, 64], items: [], context: [], pixel: 0, vlm: null,
      smoke: { status: 'smoke-pass', findings: [], console: [{ message: 'Failed to load resource: the server responded with a status of 404 () · /favicon-32.png', source: 'console' }], requests: [] } },
    { id: 'product', grp: 'Storefront', state: 'Product detail · Stoneware mug, Dusk', route: '/p/stoneware-mug-dusk', status: 'diff', nodes: [88, 88], pixel: 1.84,
      vlm: { inTok: 2840, outTok: 410, usd: 0.014, summary: 'Rating stars render grey instead of amber; the add-to-cart radius and swatch size are slightly smaller than the design.' },
      items: [
        F('product-1', 'med', 'color', 'vlm', 'Rating stars render grey, not amber', '.rating .stars', 'The stars use #CBD5E1 instead of the --star amber #F59E0B, so a 4.6 rating reads as empty.', 'Social proof is the first thing shoppers scan; grey stars look like zero reviews.', { x: 736, y: 136, w: 77, h: 21 }),
        F('product-2', 'low', 'size', 'structural', 'Colour swatches are 4px smaller', '.swatch', '28px circles where the design has 32px.', 'Smaller touch targets and a visibly tighter swatch row.', { x: 736, y: 384, w: 28, h: 28 }),
        F('product-3', 'low', 'spacing', 'structural', 'Add-to-cart radius is 8px, design says 12px', '.btn-add', 'border-radius is 8px; the design uses the 12px button radius.', 'Breaks the shape language shared with the other buttons.', { x: 882, y: 442, w: 438, h: 52 }),
      ],
      context: [], smoke: { status: 'smoke-pass', findings: [], console: [], requests: [] } },
    { id: 'cart', grp: 'Checkout flow', state: 'Cart · 3 items, no promo', route: '/cart', status: 'diff', nodes: [91, 84], pixel: 6.92,
      vlm: { inTok: 3412, outTok: 612, usd: 0.019, summary: 'The free-shipping banner is missing, which shifts the line items up by 78px. The summary card and checkout button also drift from the design tokens.' },
      items: [
        F('cart-1', 'high', 'missing_extra', 'vlm', 'Free-shipping progress banner is missing', '[data-testid="free-shipping-bar"]', 'The banner above the line items is not rendered, so the line items start 78px higher than in the design. The design shows "$8.00 away from free shipping" with a progress bar.', 'Free shipping is the main nudge toward a bigger basket; without it the page loses its strongest conversion cue.', { x: 120, y: 223, w: 780, h: 71 }),
        F('cart-2', 'med', 'color', 'structural', 'Primary CTA uses an off-token blue', '.cart-summary .btn-primary', 'The background is #0B8FC7; the design token --accent is #0EA5E9.', 'An off-token blue makes the main call to action look like a different component from the rest of the site.', { x: 957, y: 506, w: 346, h: 52 }),
        F('cart-3', 'med', 'content', 'vlm', 'CTA label differs from the mockup', '.cart-summary .btn-primary', '"Proceed to checkout" at 15px where the design says "Checkout" at 16px.', 'Longer copy at a smaller size changes the button width and weakens the primary action.', { x: 957, y: 506, w: 346, h: 52 }),
        F('cart-4', 'med', 'spacing', 'structural', 'Order summary card padding and radius too small', '.cart-summary', 'Padding is 16px with an 8px radius; the design uses 24px padding and a 16px radius.', 'The card feels cramped next to the line items and no longer matches the card style used elsewhere.', { x: 940, y: 222, w: 380, h: 385 }),
        F('cart-5', 'med', 'typography', 'structural', 'Page heading is smaller and lighter', 'h1.cart-title', '30px at weight 600; the design uses 36px at weight 700.', 'The page title loses its hierarchy against the line-item names.', { x: 120, y: 136, w: 156, h: 33 }),
        F('cart-6', 'med', 'contrast', 'vlm', 'Line-item prices lost contrast', '.line-item .price', 'Prices render #94A3B8 on white (2.6:1); the design uses #0F172A (17.8:1).', 'Prices are the most important number in each row and now fail the 4.5:1 minimum.', { x: 816, y: 280, w: 84, h: 20 }),
        F('cart-7', 'low', 'size', 'structural', 'Quantity stepper is 8px shorter', '.qty-stepper', 'Height is 32px with a 6px offset; the design uses 40px.', 'A smaller touch target on a control shoppers use constantly.', { x: 684, y: 281, w: 112, h: 32 }),
        F('cart-8', 'low', 'size', 'structural', 'Promo code field is 4px shorter', '.promo-input', 'Height is 40px; the design uses 44px.', 'The field no longer lines up with the Apply button next to it.', { x: 957, y: 448, w: 260, h: 40 }),
      ],
      context: [
        { sev: 'info', source: 'structural', title: 'Element count', where: 'whole surface', wrong: '91 nodes in the design, 84 in the build (−7), most of them the missing banner.' },
        { sev: 'info', source: 'structural', title: 'Spacing', where: 'whole surface', wrong: '11 gaps differ by 1px or less; below the threshold for a finding.' },
      ],
      smoke: {
        status: 'smoke-fail',
        findings: [{
          kind: 'functional', sev: 'high', source: 'pageerror', type: 'TypeError', title: 'Uncaught TypeError while rendering the shipping banner',
          message: "Cannot read properties of undefined (reading 'freeShippingThreshold')",
          stack: "TypeError: Cannot read properties of undefined (reading 'freeShippingThreshold')\n    at renderShippingBanner (src/cart/shipping.ts:42:31)\n    at CartSummary (src/cart/CartSummary.tsx:88:12)\n    at renderWithHooks (react-dom.production.min.js:156:18)",
          // the app's own frames are marked (the viewer highlights them; since Sweep #132 their class is frame-app, no longer the
          // root layout's "app")
          frames: [
            { fn: 'renderShippingBanner', loc: 'src/cart/shipping.ts:42:31', app: true },
            { fn: 'CartSummary', loc: 'src/cart/CartSummary.tsx:88:12', app: true },
            { fn: 'renderWithHooks', loc: 'react-dom.production.min.js:156:18' },
          ],
          location: { url: 'http://localhost:5173/src/cart/shipping.ts', lineNumber: 42, columnNumber: 31 },
        }],
        console: [], requests: [],
      } },
    { id: 'checkout', grp: 'Checkout flow', state: 'Checkout · address filled, card entry', route: '/checkout', status: 'diff', nodes: [112, 112], pixel: 3.31,
      vlm: { inTok: 3902, outTok: 520, usd: 0.021, summary: 'The Place order button looks disabled (60% opacity). Section spacing and input borders are a step off the design.' },
      items: [
        F('checkout-1', 'med', 'state', 'vlm', 'Place order button renders at 60% opacity', '.order-summary .btn-primary', 'Opacity is 0.6 while the form is valid; the design shows the button at full opacity.', 'It reads as disabled, so shoppers hesitate on the very last step.', { x: 945, y: 617, w: 350, h: 52 }),
        F('checkout-2', 'low', 'spacing', 'structural', 'Section headings sit 10px closer together', '.checkout-section h2', 'Margin is 24px 0 16px; the design uses 34px 0 18px.', 'The sections blur together and the form reads as one long block.', { x: 120, y: 335, w: 744, h: 28 }),
        F('checkout-3', 'low', 'color', 'structural', 'Input borders are a shade darker', '.field input', 'The border is #94A3B8; the design uses #CBD5E1.', 'Heavier fields compete with the primary button for attention.', { x: 421, y: 579, w: 214, h: 48 }),
      ],
      context: [],
      smoke: { status: 'smoke-pass', findings: [], console: [], requests: [{ method: 'POST', url: '/api/analytics/collect', status: 503, statusText: 'Service Unavailable' }] } },
    { id: 'signin', grp: 'Account', state: 'Sign in', route: '/account/login', status: 'match', nodes: [52, 52], items: [], context: [], pixel: 0, vlm: null,
      smoke: { status: 'smoke-pass', findings: [], console: [], requests: [] } },
    { id: 'orders', grp: 'Account', state: 'Order history · signed in', route: '/account/orders', status: 'failed-capture', nodes: [0, 0], items: [], context: [], pixel: null, vlm: null,
      reason: 'failed-capture: the sign-in fixture was rejected, so /account/orders was never reached (no test account is registered for this surface)',
      smoke: { status: 'failed-capture', findings: [], console: [], requests: [], reason: 'failed-capture: the sign-in fixture was rejected' } },
  ];
  // The screens this session's results cover: all of them, or (first-check mode) the ones the wizard saved, under the wizard's names.
  let SURFACES = ALL_SURFACES;
  let scoped = false;
  // order-confirmation is declared by the target's map but has no capture yet; a wizard-saved map declares exactly what it saved
  const declaredStates = () => (scoped ? SURFACES.length : 7);
  const byId = (id) => SURFACES.find((s) => s.id === id);
  const countBy = (list, key) => list.reduce((a, x) => { const k = key(x); a[k] = (a[k] || 0) + 1; return a; }, {});
  const diffBy = () => countBy(SURFACES, (s) => s.status);
  const smokeBy = () => countBy(SURFACES, (s) => s.smoke.status);
  const fid = (s, it) => 'finding-' + hex(`${SLUG}:${s.id}:${it.id}`);
  const surfKey = (s) => s.grp.toLowerCase().replace(/[^a-z0-9]+/g, '-');

  // ── mutable state of this session (resets on reload) ────────────────────────────────────────────────────────────────
  const ST = {
    runNo: 26, checkedAt: iso(4), heuristics: false,
    accepts: {},    // findingId -> { reason, at }
    rulings: {},    // findingId -> ledger entry
    ledger: [],     // dispatch ledger rows
    drafts: {},     // reviewedDraftId -> prepared dispatch
    automation: {}, // target -> { targetId, check, trigger, ... }
    seq: 0,
    // which lanes have results (first-check mode: none until the first check runs) and the latest check
    ran: { visual: !FRESH, smoke: !FRESH }, lastCheck: 'visual',
  };
  const hasResults = () => ST.ran.visual || ST.ran.smoke || ST.heuristics;
  const runId = (check) => `${SLUG}-${check}-${hex(`run-${ST.runNo}-${check}`, 12)}`;

  // ── the harness output records ────────────────────────────────────────────────────────────────────────────────────
  const evidenceLayers = (s) => (s.status === 'match'
    ? { pixel: { status: 'match', diffPixels: 0, totalPixels: VP.w * VP.h }, structural: { status: 'skipped' }, vlm: { status: 'skipped' } }
    : { pixel: { status: 'diff', diffPixels: Math.round(s.pixel / 100 * VP.w * VP.h), totalPixels: VP.w * VP.h }, structural: { status: 'compared', locatedFindingCount: s.items.filter((i) => i.source === 'structural').length }, vlm: { status: 'judged', tier: 'mid' } });

  const attention = (by) => (Object.keys(by).some((k) => k !== 'match' && k !== 'smoke-pass') ? 'attention' : 'clean');
  // In first-check mode Acme Web has results only once its first check has run; until then the portfolio lists nothing.
  const portfolio = () => ({
    generatedFrom: 'scan out/*/{diff,smoke,functional,accessibility,heuristics}/_summary.json',
    generatedAt: new Date().toISOString(),
    targets: !hasResults() ? [] : [{
      target: SLUG, projectId: null, adapter: 'web', stateCount: declaredStates(), lastRunAt: ST.checkedAt,
      recentRuns: [{ runId: runId(ST.lastCheck), checkType: ST.lastCheck, startedAt: ST.checkedAt, finishedAt: ST.checkedAt, status: 'completed', coverage: 'full' }],
      diff: ST.ran.visual ? { latestRun: null, surfaceCount: SURFACES.length, byStatus: diffBy(), status: attention(diffBy()) } : null,
      smoke: ST.ran.smoke ? { latestRun: null, surfaceCount: SURFACES.length, byStatus: smokeBy(), status: attention(smokeBy()) } : null,
      functional: null, accessibility: null, heuristics: ST.heuristics ? { latestRun: null, surfaceCount: hxRows().length, byStatus: countBy(hxRows(), (r) => r.status), status: 'attention' } : null,
    }],
  });

  const diffSummary = () => ({
    generatedFrom: 'harness/run.js (acme-web web target)', target: SLUG, adapter: 'web', latestRun: null,
    surfaceCount: SURFACES.length, byStatus: diffBy(),
    visualBuckets: { cleanStable: diffBy().match || 0, regressions: diffBy().diff || 0, quarantined: 0, runtimeAuth: 0, unanswered: 0 },
    totalVlmCostUsd: pct(SURFACES.reduce((a, s) => a + (s.vlm ? s.vlm.usd : 0), 0)), totalVlmCacheHits: 0, totalVlmEscalations: 0,
    surfaces: SURFACES.map((s) => ({
      id: s.id, grp: s.grp, state: s.state, shape: 'web', status: s.status, items: s.items.length, contextItems: s.context.length,
      vlmTier: s.vlm ? 'mid' : null, vlmCostUsd: s.vlm ? s.vlm.usd : 0, designCount: s.nodes[0], implCount: s.nodes[1], suppressionReason: null,
      realStatus: null, quarantine: null, structuralStatus: s.status === 'diff' ? 'compared' : null, reason: s.reason || null, failedStep: s.reason ? 'capture' : null,
      file: `out/${SLUG}/diff/${s.id}.json`, checkedAt: ST.checkedAt, fromLatestRun: true,
      evidenceLayers: s.status === 'failed-capture' ? undefined : evidenceLayers(s),
    })),
  });

  const fixPrompt = (s) => `[Acme Web] Sweep Fix — ${s.grp} / ${s.state}\ncomplexity: ${s.items.some((i) => i.sev === 'high') ? 'medium' : 'low'}\nsurface: ${s.grp} › ${s.state}\n\nWHAT'S WRONG\n${s.items.map((i) => `- ${i.where}: ${i.title.charAt(0).toLowerCase() + i.title.slice(1)}. ${i.wrong}`).join('\n')}\n\nEXPECTED\n- Every listed element matches its value in the design at ${VP.w}x${VP.h}.\n\nFAILURE CONDITIONS (binary)\n- A new Sweep check of ${s.route} reports no finding on the listed elements\n- The smoke check of ${s.route} stays green`;

  const diffRecord = (s) => {
    if (s.status === 'failed-capture') return { id: s.id, grp: s.grp, state: s.state, shape: 'web', mode: 'visual', status: 'failed-capture', file: `out/${SLUG}/diff/${s.id}.json`, reason: s.reason, items: [], pins: [] };
    const items = s.items.map((i) => ({ sev: i.sev, title: i.title, wrong: i.wrong, where: i.where, why: i.why, category: i.category, source: i.source, confidence: i.confidence, pin: i.pin, structuralRefs: [] }));
    const context = s.context.map((c) => ({ ...c }));
    return {
      id: s.id, grp: s.grp, state: s.state, shape: 'web', status: s.status, file: `out/${SLUG}/diff/${s.id}.json`, maskList: [],
      items: items.concat(context), actionableCount: items.length, contextCount: context.length,
      pins: s.items.map((i, k) => ({ ...i.pin, sev: i.sev, findingIndex: k })), structuralPins: [],
      fix: s.items.length ? fixPrompt(s) : null, designCount: s.nodes[0], implCount: s.nodes[1], evidenceLayers: evidenceLayers(s),
      vlm: s.vlm ? {
        tier: 'mid', route: 'sivants-credits', provider: 'sivants-credits', model: 'claude-sonnet-5',
        billingSource: 'sivants-credits', billingLabel: 'Billed to Sivants credits',
        cost: { inputTokens: s.vlm.inTok, outputTokens: s.vlm.outTok, estimatedUsd: s.vlm.usd, creditsCharged: Math.round(s.vlm.usd * 1000) },
        summary: s.vlm.summary, driftVerdict: 'drift', items: items.filter((i) => i.source === 'vlm'),
        cache: { hit: false }, escalation: { triggered: false },
      } : null,
    };
  };

  const smokeSummary = () => ({
    generatedFrom: 'harness/smoke.js (acme-web web target)', target: SLUG, adapter: 'web', surfaceCount: SURFACES.length,
    byStatus: smokeBy(), positiveControl: null,
    surfaces: SURFACES.map((s) => ({
      id: s.id, grp: s.grp, state: s.state, shape: 'web', status: s.smoke.status, findings: s.smoke.findings.length,
      lowConsoleErrors: s.smoke.console.length, lowFailedRequests: s.smoke.requests.length, reason: s.smoke.reason || null,
      failedStep: s.smoke.reason ? 'capture' : null, file: `out/${SLUG}/smoke/${s.id}.json`, checkedAt: ST.checkedAt, fromLatestRun: true,
    })),
  });
  const smokeRecord = (s) => ({
    id: s.id, grp: s.grp, state: s.state, shape: 'web', mode: 'smoke', status: s.smoke.status, file: `out/${SLUG}/smoke/${s.id}.json`, reason: s.smoke.reason || null,
    signals: { pageErrors: s.smoke.findings, rejections: [], consoleErrors: s.smoke.console, failedRequests: s.smoke.requests },
    findings: s.smoke.findings,
    lowSignals: { consoleErrors: s.smoke.console.map((c) => ({ ...c, sev: 'low' })), failedRequests: s.smoke.requests.map((r) => ({ ...r, sev: 'low' })) },
  });

  // the canonical verdict (viewer/serve.js handleVerdict -> harness/verdict-builder.js): what every screen says, per lane
  function verdict() {
    const surfaces = SURFACES.map((s) => {
      const actionable = s.items.map((i) => {
        const findingId = fid(s, i), acc = ST.accepts[findingId];
        return {
          sev: i.sev, title: i.title, where: i.where, located: true, pin: i.pin, wrong: i.wrong, why: i.why, source: i.source, category: i.category,
          confidence: i.confidence, findingId, acceptKey: { surface: s.id, regionId: null, kind: 'visual-change', findingId }, runId: runId('visual'),
          evidenceFingerprint: 'sha256:' + hex(`${s.id}:${i.id}:${ST.runNo}`, 64),
          accepted: !!acc, acceptReason: acc ? acc.reason : '', acceptOrigin: acc ? 'viewer' : '', decayedFromAccept: false,
        };
      });
      const context = s.context.map((c) => ({ sev: c.sev, title: c.title, where: c.where, source: 'structural' }));
      const allAccepted = actionable.length > 0 && actionable.every((f) => f.accepted);
      const vstatus = allAccepted ? 'accepted' : s.status;
      return {
        surfaceId: s.id,
        lanes: {
          visual: { status: vstatus, checkedAt: ST.checkedAt, fromLatestRun: true, verdict: vstatus === 'match' ? 'clean' : 'regression', confidence: s.status === 'match' ? 'strong-pixel-exact' : 'strong', evidenceLayers: evidenceLayers(s), evidence: [] },
          smoke: { status: s.smoke.status, checkedAt: ST.checkedAt, fromLatestRun: true, findings: s.smoke.findings.map((f) => ({ kind: 'functional', sev: f.sev, title: f.title })) },
          functional: { status: 'not-declared', reviewStatus: 'unverified', findings: [], evidence: null },
          determinism: { verdict: 'missing', repeatRatio: null },
          reachability: { status: 'reachable', verdict: 'ok', findings: [] },
          auth: { status: s.id === 'orders' ? 'fixture-rejected' : 'public', verdict: s.id === 'orders' ? 'failed' : 'ok', findings: [] },
          accessibility: { status: 'missing', coverage: 'missing', checkedAt: null, fromLatestRun: null, verdict: 'missing', findings: [], evidence: [], certification: false },
        },
        findings: actionable.concat(context),
        quarantined: false, accepted: allAccepted, dispatchEligible: s.status === 'diff' && !allAccepted,
      };
    });
    const sweepRun = { scope: 'full', checkedAt: ST.checkedAt, checkedSurfaceIds: SURFACES.map((s) => s.id), checkedCount: SURFACES.length, totalCount: SURFACES.length, retainedSurfaceIds: [], missingSurfaceIds: [], lastFullRunAt: ST.checkedAt };
    const regress = surfaces.filter((x) => x.lanes.visual.status === 'diff').length;
    const clean = surfaces.filter((x) => x.lanes.visual.status === 'match').length;
    const authFailed = SURFACES.filter((s) => s.id === 'orders').length;
    const failedCapture = SURFACES.filter((s) => s.status === 'failed-capture').length;
    const throwing = SURFACES.filter((s) => s.smoke.status === 'smoke-fail').length;
    return {
      schemaVersion: 1, target: { slug: SLUG, adapter: 'web' }, generatedAt: new Date().toISOString(),
      provenance: { generatedFrom: 'harness/verdict-builder.js', boundary: 'conformance-and-no-throws, not product correctness', sources: { diff: `out/${SLUG}/diff/_summary.json`, smoke: `out/${SLUG}/smoke/_summary.json`, functional: null, determinism: null, reference: `out/${SLUG}/reference/comparison-manifest.json`, reachability: 'static surface-map declaration lint', auth: 'static auth fixture policy lint', accessibility: null } },
      summary: { clean, regressions: regress, quarantined: 0, reachability: 0, reachabilityWarnings: 0, reachabilityFailed: 0, auth: authFailed, authWarnings: 0, authFailed, info: 0, throwing, functionalFailed: 0, functionalInvalid: 0, failedCapture, unanswered: 0, needsReferences: 0, accessibilityViolations: 0, accessibilityIncomplete: 0, accessibilityUnsupported: 0 },
      coverage: { scope: 'full', visual: sweepRun, smoke: sweepRun, accessibility: null, functional: null },
      overallVerdict: regress || throwing || failedCapture ? 'regressions' : 'clean',
      reference: { status: 'compared', verdict: regress ? 'diff' : 'match', reason: null },
      targetReadiness: { auth: scoped ? { status: 'ready', strategy: 'publicOnly', environment: 'production', counts: { findings: 0, warnings: 0, failures: 0 }, findings: [] } : { status: 'attention', strategy: 'fixture', environment: 'local', counts: { findings: 1, warnings: 0, failures: 1 }, findings: [] } },
      surfaces,
    };
  }

  // the reference lane: design-handoff HTML rendered next to the live app, compared deterministically and judged by the model
  const refSurfaces = () => ['home', 'product', 'cart', 'checkout', 'signin'].filter(byId);
  const ordersRef = () => (byId('orders') ? 1 : 0);
  const referenceManifest = () => ({
    targetId: SLUG, generatedAt: ST.checkedAt,
    summary: { comparedCount: refSurfaces().length, skippedNonCapturedCount: ordersRef(), missingReferenceImageCount: 0, missingAppImageCount: 0, comparisonErrorCount: 0 },
    records: refSurfaces().map((id) => {
      const s = byId(id);
      return {
        referenceCandidateId: `acme-web/${id}`, appTargetId: SLUG, source: { referenceSourceTitle: `${scoped ? 'Saved design' : 'Design handoff'} · ${s.state}`, confidence: 'high' },
        mappingStatus: 'mapped', captureStatus: 'captured', comparisonStatus: 'compared',
        deterministicDifference: { pixelMismatchPercent: s.pixel, dimensionsEqual: true },
        referenceImageDimensions: { width: VP.w, height: VP.h }, appImageDimensions: { width: VP.w, height: VP.h },
        referenceImagePath: `out/${SLUG}/mockup/${id}.png`, appImagePath: `out/${SLUG}/impl/${id}.png`,
      };
    }).concat(ordersRef() ? [{
      referenceCandidateId: 'acme-web/orders', appTargetId: SLUG, source: { referenceSourceTitle: 'Design handoff · Order history · signed in', confidence: 'high' },
      mappingStatus: 'mapped', captureStatus: 'failed-capture', comparisonStatus: 'skipped-non-captured', reason: 'The app side was not captured: the sign-in fixture was rejected.',
    }] : []),
    context: { skippedAndNonCapturedRecords: [] },
  });
  const judgmentManifest = () => {
    const judged = refSurfaces().filter((id) => byId(id).pixel > 0);
    return {
      summary: { judgedCount: judged.length, pixelCleanSkippedCount: refSurfaces().length - judged.length, skippedNotComparedCount: ordersRef(), missingInputCount: 0, judgmentErrorCount: 0, totalVlmCostUsd: pct(judged.reduce((a, id) => a + byId(id).vlm.usd, 0)), cacheHitCount: 0, escalationCount: 0 },
      records: refSurfaces().map((id) => {
        const s = byId(id);
        return s.pixel > 0
          ? { referenceCandidateId: `acme-web/${id}`, judgmentStatus: 'judged', verdict: 'diff', confidence: 'Weak · VLM-only', tier: 'mid', model: 'claude-sonnet-5', billingLabel: 'Billed to Sivants credits', cost: { estimatedUsd: s.vlm.usd }, reason: s.vlm.summary }
          : { referenceCandidateId: `acme-web/${id}`, judgmentStatus: 'pixel-clean-skipped-vlm', verdict: 'match', confidence: 'Strong · pixel-exact', reason: 'Masked captures are pixel-identical, so no model call was made.' };
      }),
    };
  };

  // UX heuristics (only after the viewer's "Run UX heuristics"): measured from the live DOM, informational
  const HX = {
    home: { intent: 'Landing', metrics: [11, 16, 74, 2.4, 0.46, 0, 9, 0.04, 6, 2], checks: [] },
    product: { intent: 'Product detail', metrics: [11, 16, 68, 2.9, 0.38, 2, 12, 0.08, 7, 2], checks: [{ ruleId: 'target-size', title: 'Colour swatches are below the 32px target size', category: 'density', sev: 'low', wrong: '5 swatches are 28px wide; the recommended minimum for a touch target is 32px.', why: 'Small circles are easy to miss on a phone.', affected: [{ locator: '.swatch:nth-child(1)' }, { locator: '.swatch:nth-child(2)' }], affectedCount: 5 }] },
    cart: { intent: 'Review basket', metrics: [10, 15, 82, 3.6, 0.31, 3, 14, 0.14, 8, 2], checks: [{ ruleId: 'min-font', title: 'Helper text is 10px', category: 'readability', sev: 'med', wrong: 'The delivery estimate and the promo hint render at 10px; below 12px is hard to read.', why: 'Shoppers read these lines to decide whether to continue.', affected: [{ locator: '.delivery-estimate' }, { locator: '.promo-hint' }], affectedCount: 2 }, { ruleId: 'spacing-scale', title: 'Off-scale spacing in the summary card', category: 'consistency', sev: 'low', wrong: '14% of spacing values are not on the 4px scale (13px, 18px, 22px).', why: 'Off-scale gaps are how small drifts creep back in.', affected: [{ locator: '.cart-summary .row' }], affectedCount: 6 }] },
    checkout: { intent: 'Pay', metrics: [11, 15, 70, 3.1, 0.34, 1, 13, 0.1, 7, 2], checks: [{ ruleId: 'line-length', title: 'Terms text runs 96 characters per line', category: 'readability', sev: 'low', wrong: 'The terms paragraph spans the whole card at 96 characters per line; 45 to 75 reads best.', why: 'Long lines are tiring to read and easy to skim past.', affected: [{ locator: '.terms' }], affectedCount: 1 }] },
    signin: { intent: 'Sign in', metrics: [12, 16, 52, 2.1, 0.58, 0, 8, 0.02, 5, 2], checks: [] },
  };
  const hxRows = () => Object.keys(HX).filter(byId).map((id) => ({ id, status: HX[id].checks.length ? 'flagged' : 'pass', flags: HX[id].checks.length, medFlags: HX[id].checks.filter((c) => c.sev === 'med').length, intent: HX[id].intent }));
  const hxSummary = () => ({
    target: SLUG, generatedAt: new Date().toISOString(), surfaceCount: hxRows().length, verdict: hxRows().some((r) => r.flags) ? 'flagged' : 'pass', byStatus: countBy(hxRows(), (r) => r.status), flagCount: hxRows().reduce((a, r) => a + r.flags, 0), medFlagCount: hxRows().reduce((a, r) => a + r.medFlags, 0),
    claim: 'Informational — measured from the live DOM against documented thresholds; it never changes the verdict.',
    limitations: ['Thresholds are conventions, not rules; a flagged value can be right for a surface.', 'It measures what is in the DOM. Contrast against images and gradients is not measured.'],
    surfaces: hxRows(),
  });
  const hxRecord = (id) => {
    const h = HX[id], m = h.metrics;
    return {
      surfaceId: id, metrics: {
        readability: { smallestFontPx: m[0], medianBodyFontPx: m[1], longestCharsPerLine: m[2] },
        density: { interactivePerHundredK: m[3], whitespaceShare: m[4], undersizedTargets: m[5] },
        consistency: { distinctSpacingValues: m[6], offScaleSpacingShare: m[7], distinctFontSizes: m[8], fontFamilies: m[9] },
      },
      checks: h.checks.map((c) => ({ ...c, status: 'flagged' })).concat([{ ruleId: 'contrast', title: 'Text contrast', category: 'readability', sev: 'low', status: 'pass' }, { ruleId: 'tap-gap', title: 'Gap between controls', category: 'density', sev: 'low', status: 'pass' }]),
    };
  };

  // ── /out/ ────────────────────────────────────────────────────────────────────────────────────────────────────────
  // The shim lets every same-origin *.json through to the network (it is a static-asset pattern), so these are answered here.
  function outJson(path) {
    const rest = path.replace(/^\/out\//, '');
    if (rest === 'portfolio.json') return portfolio();
    const m = rest.match(/^([^/]+)\/([^/]+)\/([^/]+)\.json$/);
    if (!m || decodeURIComponent(m[1]) !== SLUG) return null;
    const [, , section, name0] = m;
    const name = decodeURIComponent(name0);
    if (section === 'diff' && ST.ran.visual) { if (name === '_summary') return diffSummary(); const s = byId(name); return s ? diffRecord(s) : null; }
    if (section === 'smoke' && ST.ran.smoke) { if (name === '_summary') return smokeSummary(); const s = byId(name); return s ? smokeRecord(s) : null; }
    if (section === 'reference' && ST.ran.visual) return name === 'comparison-manifest' ? referenceManifest() : name === 'judgment-manifest' ? judgmentManifest() : null;
    if (section === 'heuristics' && ST.heuristics) return name === '_summary' ? hxSummary() : HX[name] && byId(name) ? hxRecord(name) : null;
    return null; // no determinism records, nothing else
  }
  const shimFetch = window.fetch;
  window.fetch = (input, init) => {
    const raw = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    let u = null;
    try { u = new URL(raw, document.baseURI); } catch { /* not a URL */ }
    if (u && u.origin === location.origin && u.pathname.startsWith('/out/') && /\.json$/.test(u.pathname)) {
      const body = outJson(u.pathname);
      return Promise.resolve(body == null
        ? new Response(JSON.stringify({ ok: false, message: 'Not found.' }), { status: 404, headers: { 'content-type': 'application/json' } })
        : new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } }));
    }
    return shimFetch(input, init);
  };

  // ── /api/ ────────────────────────────────────────────────────────────────────────────────────────────────────────
  const refuse = (status, message, extra) => ({ __status: status, __body: { ok: false, message, ...(extra || {}) } });
  // Local registrations (/api/onboard-targets, serve.js:1923): two of the cast's apps are registered and have never run; the first-check
  // wizard adds what it saves. Acme Web is a configured run target (/api/run-targets, :1891) with results, except in first-check mode.
  const REG = new Map(FRESH === 'empty' ? [] : [
    ['pocket-notes', { slug: 'pocket-notes', loadedAdapter: 'cap', surfaceCount: 12, runnableAdapter: false, runnableSurfaceCount: 0, excludedSurfaces: [] }],
    ['acme-admin', { slug: 'acme-admin', loadedAdapter: 'web', surfaceCount: 9, runnableAdapter: false, runnableSurfaceCount: 0, excludedSurfaces: [] }],
  ]);
  const FC_SAVED = new Map(); // slug -> { name, screens }: what the first-check wizard saved this session
  const acmeReady = () => !FRESH || FC_SAVED.has(SLUG);
  const knownTarget = (id) => id === SLUG && acmeReady();
  fx['GET /api/run-targets'] = () => [
    ...(acmeReady() ? [{ slug: SLUG, label: 'Acme Web', adapter: 'web' }] : []),
    ...[...FC_SAVED.keys()].filter((k) => k !== SLUG).map((k) => ({ slug: k, label: FC_SAVED.get(k).name, adapter: 'web' })),
  ];
  fx['GET /api/onboard-targets'] = () => ({ ok: true, targets: [...REG.values()] });
  fx['GET /api/vlm-providers'] = () => ({
    ok: true, requested: 'auto', selected: 'claude',
    providers: [
      { id: 'agy', label: 'Antigravity', available: false, reason: 'Not signed in', billingSource: 'google-subscription', billingLabel: 'Uses your Google AI subscription · no Sivants credits' },
      { id: 'claude', label: 'Claude Code', available: true, model: 'claude-sonnet-5', billingSource: 'claude-subscription', billingLabel: 'Uses your Claude subscription · no Sivants credits' },
      { id: 'codex', label: 'Codex', available: true, model: 'account-default', billingSource: 'chatgpt-subscription', billingLabel: 'Uses your ChatGPT subscription · no Sivants credits' },
      { id: 'sivants-credits', label: 'Sivants credits', available: true, model: 'claude-sonnet-5', billingSource: 'sivants-credits', billingLabel: 'Billed to Sivants credits' },
    ],
  });
  fx['GET /api/automation-config'] = () => ({ ok: true, config: ST.automation });
  demo.route('POST', /^\/api\/automation-config$/, (ctx) => {
    const b = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    if (!knownTarget(b.targetId)) return refuse(400, "That target isn't registered for local runs.");
    const entry = { targetId: b.targetId, check: b.check, trigger: b.trigger, lastSeenEntry: 'shipped-v1:' + hex('seen'), lastRunAt: null };
    if (b.trigger === 'once') delete ST.automation[b.targetId]; else ST.automation[b.targetId] = entry;
    return { ok: true, targetId: b.targetId, entry };
  });
  demo.route('POST', /^\/api\/onboard-target$/, (ctx) => {
    const b = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    return { ok: true, slug: b.slug, loadedAdapter: 'web', surfaceCount: 5, runnableAdapter: true, runnableSurfaceCount: 5, excludedSurfaces: [] };
  });
  demo.route('GET', /^\/api\/verdict$/, (ctx) => {
    const id = ctx.url.searchParams.get('targetId');
    if (!knownTarget(id)) return refuse(400, "That target isn't registered.");
    return { ok: true, targetId: SLUG, verdict: verdict(), verdictFile: `out/${SLUG}/verdict.json`, rebuilt: false };
  });
  demo.route('GET', /^\/api\/dispatch-status$/, (ctx) => {
    const id = ctx.url.searchParams.get('targetId');
    if (!knownTarget(id)) return refuse(400, "That target isn't registered.");
    return { ok: true, targetId: SLUG, check: 'visual', entries: ST.ledger };
  });

  // rulings (review ledger): confirm / dismiss survive a reload of the viewer's data, not of the page
  demo.route('GET', /^\/api\/review-rulings$/, (ctx) => {
    const id = ctx.url.searchParams.get('targetId');
    if (!knownTarget(id)) return refuse(400, "That target isn't registered.");
    return { ok: true, targetId: SLUG, surfaceId: null, effective: { ...ST.rulings }, entries: Object.values(ST.rulings) };
  });
  demo.route('*', /^\/api\/review-ruling$/, (ctx) => {
    const b = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    if (!knownTarget(b.targetId)) return refuse(400, "That target isn't registered.");
    if (!b.findingId) return refuse(400, 'findingId is required.');
    if (ctx.method === 'DELETE') { delete ST.rulings[b.findingId]; return { ok: true, entry: { findingId: b.findingId, surfaceId: b.surfaceId, targetId: SLUG, ruling: 'revoked' } }; }
    const entry = { id: 'ruling-' + hex(b.findingId + (++ST.seq), 8), findingId: b.findingId, surfaceId: b.surfaceId, targetId: SLUG, ruling: b.ruling, reason: b.reason || '', evidenceFingerprint: b.evidenceFingerprint || null, createdAt: new Date().toISOString(), createdBy: 'sweep-viewer' };
    ST.rulings[b.findingId] = entry;
    return { ok: true, entry };
  });
  // "intended" (.sweep/accepts.json): the verdict is rebuilt and handed back
  demo.route('*', /^\/api\/accept$/, (ctx) => {
    const b = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    if (!knownTarget(b.targetId)) return refuse(400, "That target isn't registered.");
    if (!b.findingId) return refuse(400, 'findingId is required.');
    if (ctx.method === 'DELETE') delete ST.accepts[b.findingId];
    else ST.accepts[b.findingId] = { reason: b.reason || '', at: new Date().toISOString() };
    return { ok: true, targetId: SLUG, verdict: verdict() };
  });

  // dispatch: grounded fix prompt for the confirmed findings, a separate approval, then a row in the ledger (not in Orbit's queue)
  const batchOf = (b) => {
    const sels = Array.isArray(b.roundSelections) ? b.roundSelections : [{ findingId: b.findingId, findingIds: b.findingIds || [] }];
    return sels.map((sel) => {
      const s = byId(sel.findingId);
      const ids = new Set(sel.findingIds || []);
      return s ? { s, items: s.items.filter((i) => ids.has(fid(s, i))) } : null;
    }).filter((x) => x && x.items.length);
  };
  const batchPrompt = (rows) => {
    const total = rows.reduce((a, r) => a + r.items.length, 0);
    return `[Acme Web] Sweep Fix — review round, ${rows.length} surface${rows.length === 1 ? '' : 's'} · ${total} confirmed finding${total === 1 ? '' : 's'}\ncomplexity: ${rows.some((r) => r.items.some((i) => i.sev === 'high')) ? 'medium' : 'low'}\nsource: Sweep visual review · run #${ST.runNo} · ${VP.w}x${VP.h}\n\nWHAT'S WRONG\n`
      + rows.map((r) => `${r.s.grp} / ${r.s.state}\n` + r.items.map((i) => `- ${i.where}: ${i.title}. ${i.wrong}`).join('\n')).join('\n\n')
      + `\n\nEXPECTED\n- Every listed element matches its value in the design at ${VP.w}x${VP.h}.\n- Nothing the review marked intended, dismissed or undecided is touched.\n\nFAILURE CONDITIONS (binary)\n- A new Sweep visual check reports none of the findings above\n- The smoke check stays green on every touched route`;
  };
  demo.route('POST', /^\/api\/dispatch-preview$/, async (ctx) => {
    const b = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    if (!knownTarget(b.targetId)) return refuse(400, "That target isn't registered.", { dispatchable: false });
    const rows = batchOf(b);
    if (!rows.length) return refuse(400, 'Confirm at least one finding before preparing a fix prompt.', { dispatchable: false });
    await sleep(1400); // the one bounded model call that refines the prompt
    const prompt = batchPrompt(rows);
    const fixHash = hex(prompt, 16);
    const dup = ST.ledger.find((e) => e.fixHash === fixHash && (e.status === 'queued' || e.status === 'pending'));
    const items = rows.flatMap((r) => r.items.map((i) => ({ title: i.title, where: i.where, source: i.source, wrong: i.wrong })));
    const draftId = 'draft-' + hex(fixHash + (++ST.seq), 20);
    const prepared = { rows, prompt, fixHash, findingIds: rows.flatMap((r) => r.items.map((i) => fid(r.s, i))), surfaceIds: rows.map((r) => r.s.id) };
    ST.drafts[draftId] = prepared;
    const roundId = 'review-round-' + hex(prepared.surfaceIds.join(','), 8);
    return {
      ok: true, dispatchable: !dup, targetId: SLUG, check: 'visual', findingId: roundId, findingIds: prepared.findingIds, roundSelections: b.roundSelections || null,
      dispatchId: hex('dispatch:' + fixHash, 16), fixHash, reviewedDraftId: dup ? null : draftId, reviewedDraftExpiresAt: new Date(Date.now() + 20 * 60000).toISOString(),
      project: SLUG, prompt,
      generation: { source: 'luna', model: 'GPT-5.6 Luna', provider: 'sivants-credits', billingLabel: 'Included in Sivants subscription', cacheHit: false, fallbackReason: null },
      surface: {
        id: roundId, grp: 'Review round', state: `${rows.length} surface${rows.length === 1 ? '' : 's'}`, status: 'diff', confidence: 'recorded per surface', itemCount: items.length,
        isRound: true, surfaceCount: rows.length, surfaces: rows.map((r) => ({ id: r.s.id, grp: r.s.grp, state: r.s.state, itemCount: r.items.length })),
      },
      evidence: { artifact: `out/${SLUG}/dispatch/${roundId}/manifest.json`, mockup: `out/${SLUG}/dispatch/${roundId}/design-sheet.png`, impl: `out/${SLUG}/dispatch/${roundId}/build-sheet.png`, summary: `${items.length} confirmed findings collected across ${rows.length} ruled surfaces.`, items },
      reemitted: false,
      ledger: dup ? { status: dup.status, queuedId: dup.queuedId, assignedNumber: dup.assignedNumber, updatedAt: dup.updatedAt, failReason: null } : null,
      blockedReason: dup ? 'This exact fix prompt is already queued.' : null,
      message: dup ? `Queued as ${dup.queuedId} at ${dup.updatedAt}. Re-run Sweep after the fix lands.` : null,
    };
  });
  demo.route('POST', /^\/api\/dispatch-finding$/, async (ctx) => {
    const b = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    const p = ST.drafts[b.reviewedDraftId];
    if (!knownTarget(b.targetId) || !p) return refuse(400, 'The reviewed draft expired. Prepare the batch again.');
    delete ST.drafts[b.reviewedDraftId];
    await sleep(900);
    const n = ST.ledger.length;
    let queuedId = 'q' + (13940 + n), assignedNumber = 7960 + n;
    const at = new Date().toISOString();
    // In the dashboard the fix prompt really lands on Orbit's Launchpad (as orbit_queue_prompt would), so the
    // pipeline can approve, run and ship it. Standalone, only the ledger records it.
    try {
      const scnApi = parent.__demo && parent.__demo.state && parent.__demo.state.scn && parent.__demo.state.scn.api;
      if (scnApi && parent !== window) {
        const title = p.prompt.split('\n')[0].replace(/^\[[^\]]+\]\s*/, '');
        const row = scnApi.land({ project: SLUG, description: title, complexity: /\ncomplexity: (\w+)/.exec(p.prompt)?.[1] || 'medium' });
        if (row) { row.content = p.prompt; row.source = 'sweep'; queuedId = 'q' + row.queueRowId; assignedNumber = Number(row.promptNumber); }
      }
    } catch { /* standalone */ }
    const dispatchId = hex('dispatch:' + p.fixHash, 16);
    const base = { fixHash: p.fixHash, dispatchId, status: 'queued', queuedId, assignedNumber, updatedAt: at, failReason: null };
    ST.ledger.push({ surface: 'review-round', findingId: 'review-round-' + hex(p.surfaceIds.join(','), 8), findingIds: p.findingIds, findingCount: p.findingIds.length, surfaceIds: p.surfaceIds, ...base });
    // one row per surface too, so the viewer's own reload of the ledger still marks each screen as queued
    p.surfaceIds.forEach((id) => ST.ledger.push({ surface: id, findingId: id, findingIds: null, findingCount: null, surfaceIds: null, ...base }));
    try { const S = parent.__demo && parent.__demo.state; if (S) { S.sweep = S.sweep || {}; S.sweep.lastDispatch = { project: SLUG, target: p.surfaceIds[0], at: Date.now(), queuedId }; } } catch { /* standalone */ }
    return {
      ok: true, status: 'queued', dispatchId, fixHash: p.fixHash, findingId: 'review-round', findingIds: p.findingIds, findingCount: p.findingIds.length,
      roundSelections: b.roundSelections || null, surfaceIds: p.surfaceIds, targetId: SLUG, project: SLUG, queuedId, assignedNumber, queuedAt: at,
      message: `Queued as ${queuedId} at ${at}. Re-run Sweep after the fix lands.`,
    };
  });

  // runs: one blocking POST in the real viewer (the harness takes minutes); here it takes ~21 s (smoke ~9 s, heuristics ~6.5 s) and walks the viewer's own progress UI
  const STEPS = {
    visual: ['Rendering mockups', 'Capturing the live app', 'Masking data regions', 'Pixel · structural · VLM diff'],
    smoke: ['Discovering routes & states', 'Driving every pathway', 'Watching for throws'],
    heuristics: ['Capturing the live app', 'Measuring text · density · spacing'],
  };
  const ui = {
    step: (i, state, text) => { try { markRunStep(i, state, text); } catch { /* the viewer left the running screen */ } },
    prog: (title, detail, p, log) => {
      try { setRunProgress(title, detail, p, log); const l = document.getElementById('runLog'); if (l) l.scrollTop = l.scrollHeight; } catch { /* ditto */ }
    },
  };
  let running = null;
  async function replay(check, provider) {
    const names = STEPS[check] || STEPS.visual, n = SURFACES.length;
    const log = [];
    // as the viewer's own progress line (its display name, since eb7d099)
    let shown = SLUG;
    try { shown = displayNameOf(TARGETS.find((t) => t.name === SLUG)) || SLUG; } catch { /* not discovered */ }
    const detail = `${shown} · ${{ visual: 'Visual', smoke: 'Smoke', heuristics: 'UX heuristics' }[check] || check} · Web`;
    const title = check === 'visual' ? `Running local visual harness for ${SLUG}. This can take a few minutes.` : `Running local ${check} harness for ${SLUG}. This may take a minute.`;
    const emit = (line, p) => { if (line) log.push(line); ui.prog(title, detail, p, log.join('\n')); };
    const lap = async (fn, count, ms, from, to, step, label) => {
      for (let k = 0; k < count; k++) {
        ui.step(step, 'run', `${k + 1}/${count}`);
        await fn(k);
        emit(null, Math.round(from + (to - from) * (k + 1) / count));
        await sleep(ms);
      }
      ui.step(step, 'done', label);
    };
    emit(`[sweep] ${SLUG} · ${check} · viewport ${VP.w}x${VP.h}${check === 'visual' ? ` · model route ${provider && provider !== 'auto' ? provider : 'claude'}` : ''}`, 12);
    if (check === 'visual') {
      // a wizard-saved map points at the designs it stored (HTML designs are rendered to PNG when the setup is tested)
      await lap((k) => emit(`[mockup] ${SURFACES[k].id.padEnd(9)} ok  ${scoped ? `.sweep/first-check-${SLUG}-references/${SURFACES[k].id}.${SURFACES[k].refKind || 'html'}` : `references/${SLUG}/${SURFACES[k].id}.html`}`), n, 380, 12, 24, 0, `${n} mockups`);
      await lap((k) => {
        const s = SURFACES[k];
        emit(s.status === 'failed-capture' ? `[capture] ${s.id.padEnd(9)} FAILED · sign-in fixture rejected` : `[capture] ${s.id.padEnd(9)} ok · ${s.nodes[1]} nodes · ${(1.4 + (k % 3) * 0.3).toFixed(1)}s`);
      }, n, 1500, 24, 56, 1, `${SURFACES.filter((s) => s.status !== 'failed-capture').length} of ${n}`);
      ui.step(2, 'run', '…');
      const masks = ['cart badge count'].concat(byId('checkout') ? ['saved card digits'] : []);
      emit(`[mask] ${masks.length} region${masks.length === 1 ? '' : 's'} · ${masks.join(', ')}`, 60);
      await sleep(1300);
      ui.step(2, 'done', `${masks.length} region${masks.length === 1 ? '' : 's'}`);
      await lap((k) => {
        const s = SURFACES[k];
        if (s.status === 'failed-capture') emit(`[diff] ${s.id.padEnd(9)} skipped · no capture`);
        else if (s.status === 'match') emit(`[diff] ${s.id.padEnd(9)} pixel-exact · match · VLM skipped`);
        else emit(`[diff] ${s.id.padEnd(9)} ${s.pixel.toFixed(2)}% · ${s.nodes[0]}/${s.nodes[1]} nodes · ${s.items.length} findings`);
      }, n, 1450, 60, 90, 3, `${n}/${n}`);
      const by = diffBy();
      emit(`[sweep] verdict written: out/${SLUG}/verdict.json · ${[['diff', 'diff'], ['match', 'match'], ['failed-capture', 'unanswered']].filter(([k]) => by[k]).map(([k, l]) => `${by[k]} ${l}`).join(' · ')}`, 92);
    } else if (check === 'smoke') {
      ui.step(0, 'run', '…');
      emit(`[smoke] reading ${scoped ? `.sweep/first-check-${SLUG}.cjs` : '.sweep/surfaces.js'} · ${n} surfaces mapped`, 20);
      await sleep(1700);
      ui.step(0, 'done', `${n} routes`);
      await lap((k) => {
        const s = SURFACES[k];
        emit(s.smoke.status === 'failed-capture' ? `[smoke] ${s.id.padEnd(9)} FAILED · sign-in fixture rejected` : s.smoke.findings.length ? `[smoke] ${s.id.padEnd(9)} TypeError · src/cart/shipping.ts:42` : `[smoke] ${s.id.padEnd(9)} ok · ${s.route}`);
      }, n, 1000, 24, 80, 1, `${n}/${n}`);
      ui.step(2, 'run', '…');
      const throws = SURFACES.reduce((a, s) => a + s.smoke.findings.length, 0);
      const quiet = SURFACES.reduce((a, s) => a + s.smoke.console.length + s.smoke.requests.length, 0);
      emit(`[smoke] ${throws} high-severity finding${throws === 1 ? '' : 's'} · ${quiet} quiet console/request signal${quiet === 1 ? '' : 's'}`, 88);
      await sleep(1100);
      ui.step(2, 'done', `${throws} throw${throws === 1 ? '' : 's'}`);
    } else {
      const ids = HXIDS.filter(byId);
      await lap((k) => emit(`[capture] ${ids[k]} ok`), ids.length, 600, 12, 50, 0, `${ids.length} screens`);
      await lap((k) => emit(`[heuristics] ${ids[k]} ${HX[ids[k]].checks.length} flagged`), ids.length, 700, 50, 90, 1, `${ids.length}/${ids.length}`);
    }
    return log.join('\n');
  }
  const HXIDS = Object.keys(HX);
  // After the Sweep fix prompt has shipped in Orbit (parent state sweep.fixShipped, set by the sweep-fix-ships scene), the next visual
  // run no longer finds the confirmed findings: the fix covered exactly those. Findings ruled intended stay accepted; a screen with
  // nothing left matches its mockup.
  function applyShippedFix() {
    let shipped = false;
    try { shipped = !!(parent.__demo && parent.__demo.state.sweep && parent.__demo.state.sweep.fixShipped); } catch { /* standalone */ }
    if (!shipped || ST.fixApplied) return;
    ST.fixApplied = true;
    for (const s of SURFACES) {
      const before = s.items.length;
      s.items = s.items.filter((i) => { const r = ST.rulings[fid(s, i)]; return !(r && r.ruling === 'confirmed'); });
      if (s.items.length === before) continue;
      if (!s.items.length) Object.assign(s, { status: 'match', pixel: 0, vlm: null, context: [] });
    }
  }
  async function runCheck(ctx) {
    const b = ctx.body && typeof ctx.body === 'object' ? ctx.body : {};
    const check = ctx.path.endsWith('run-smoke') ? 'smoke' : (b.check || 'visual');
    if (FC_SAVED.has(b.targetId) && !knownTarget(b.targetId)) return refuse(400, `Saved. This demo has a scripted check for Acme Web only, so ${FC_SAVED.get(b.targetId).name} has nothing to run against.`);
    if (!knownTarget(b.targetId)) return refuse(400, "That target isn't registered for local runs.");
    if (running) return refuse(409, 'A check is already running for this target.');
    running = check;
    try {
      const logTail = await replay(check, b.provider);
      if (check === 'visual') applyShippedFix();
      ST.runNo += 1; ST.checkedAt = new Date().toISOString();
      if (check === 'heuristics') ST.heuristics = true;
      else { ST.ran[check] = true; ST.lastCheck = check; }
      return { ok: true, targetId: SLUG, check, passed: false, overallVerdict: 'regressions', exitCode: 1, logTail };
    } finally { running = null; }
  }
  demo.route('POST', /^\/api\/run-check$/, runCheck);
  demo.route('POST', /^\/api\/run-smoke$/, runCheck);

  // ── the guided "First check" (viewer/sweep-v2/first-check.js; server harness/first-check.js + serve.js /api/first-check/*) ──────
  // projects -> connect (reach the app, read its links) -> test (visit each selected screen, render its design) -> save (register the
  // tested setup; the server takes an expiring proof of exactly what was tested). The validation and its messages are the real ones
  // (harness/first-check.js at eb7d099: normalize/route/caution/screenName/assertNew), as far as they apply without a browser. An HTML
  // design stays an HTML reference (referenceKind 'html', so Visual compares the design DOM); its rendering is only the Test preview. The "running app" is a pretend Acme
  // Web storefront at http://localhost:3000 whose pages are the demo's captures; any other address is a refused connection. Only public
  // pages: the demo never takes a test account (a password setup is refused before anything is kept), and nothing is written anywhere.
  // visiting these can change an account by itself, so setup never opens them; checkout/payment pages are allowed with a caution
  const FC_UNSAFE = /(?:^|[/?&=_-])(?:logout|log-out|signout|sign-out|delete|destroy|unsubscribe)(?:$|[/?&=_-])/i;
  const FC_SENSITIVE = /(?:^|[/?&=_-])(?:checkout|purchase|payment)(?:$|[/?&=_-])/i;
  const FC_CAUTION = 'Checkout or payment page: Sweep only opens and screenshots this page; it never clicks or submits. Use a test cart or store, since opening it may still start a checkout session.';
  const fcCaution = (r) => (FC_SENSITIVE.test(r) ? FC_CAUTION : null);
  // "Home · Acme Web" -> "Home": page titles usually end with the site name
  const fcScreenName = (title, r) => (r === '/' ? 'Home' : (String(title || '').split(/\s+(?:[|·•—–:-]|::)\s+/)[0].trim().slice(0, 160) || r));
  const FC_FOLDERS = { 'acme-web': 'C:\\Projects\\acme-web', 'acme-api': 'C:\\Projects\\acme-api', 'pocket-notes': 'C:\\Projects\\pocket-notes' };
  const FC_APP_ORIGINS = ['http://localhost:3000', 'http://127.0.0.1:3000'];
  // the storefront's pages: title, the capture a "test" shows, and what a public visit meets
  const STORE = {
    '/': { title: 'Home · Acme Web', shot: 'home' },
    '/p/stoneware-mug-dusk': { title: 'Stoneware mug, Dusk · Acme Web', shot: 'product' },
    '/cart': { title: 'Cart · Acme Web', shot: 'cart' },
    '/checkout': { title: 'Checkout · Acme Web', shot: 'checkout' },
    '/account/login': { title: 'Sign in · Acme Web', shot: 'signin', password: true },
    '/account/orders': { title: 'Sign in · Acme Web', password: true, redirect: '/account/login' }, // signed out: sent to sign in
  };
  // the links on every page (header and footer), and the sign-out link the real route() refuses
  const STORE_LINKS = [['/', 'Acme Web'], ['/p/stoneware-mug-dusk', 'Stoneware mug, Dusk'], ['/cart', 'Cart'], ['/checkout', 'Checkout'], ['/account/login', 'Sign in'], ['/account/orders', 'Orders'], ['/account/logout', 'Sign out']];
  const SHOT_SURFACE = { home: 'home', product: 'product', cart: 'cart', checkout: 'checkout' }; // what a saved Acme Web map's first check covers

  class FcError extends Error { constructor(message, status = 400) { super(message); this.httpStatus = status; } }
  const fcFail = (message, status) => { throw new FcError(message, status); };
  const fcText = (v, label, max = 500) => { if (typeof v !== 'string' || !v.trim() || v.length > max) fcFail(`${label} is required (up to ${max} characters).`); return v.trim(); };
  const fcRoute = (v) => {
    const r = fcText(v, 'Screen path', 300);
    if (!r.startsWith('/') || r.startsWith('//') || r.includes('\\') || /[\x00-\x1f]/.test(r) || FC_UNSAFE.test(r)) fcFail(FC_UNSAFE.test(r) ? `Sweep won't open ${r}: visiting sign-out, delete or unsubscribe links can change the account. Choose another screen, or map it with a custom driver through Advanced registration.` : 'Use a path on this app, such as /settings.');
    return r;
  };
  const fcPathOnly = (r) => r.replace(/[?#].*$/, '');
  function fcNormalize(input) {
    input = input && typeof input === 'object' ? input : {};
    const slug = fcText(input.slug, 'Project ID', 80);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) fcFail('Use letters, numbers and hyphens for the project ID.');
    let url;
    try { url = new URL(fcText(input.url, 'App URL')); } catch (e) { if (e instanceof FcError) throw e; fcFail('Invalid URL'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) fcFail('Use an http or https app URL without embedded credentials.');
    const startPath = fcRoute(url.pathname + url.search + url.hash);
    let repoPath = `.sweep/projects/${slug}`;
    if (input.repoPath) {
      const want = fcText(input.repoPath, 'Local folder', 1000).replace(/[\\/]+$/, '').toLowerCase();
      repoPath = Object.values(FC_FOLDERS).find((f) => f.toLowerCase() === want);
      if (!repoPath) fcFail('Choose an existing local project folder.');
    }
    const width = Number(input.width || 1440), height = Number(input.height || 900);
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 320 || width > 2560 || height < 320 || height > 2160) fcFail('Viewport must be 320–2560 pixels wide and 320–2160 high.');
    const login = input.login || { mode: 'public' };
    if (!['public', 'password'].includes(login.mode)) fcFail('Choose public pages or username/password login.');
    // The real server keeps a tested test account's credentials on the machine. The demo never takes one.
    if (login.mode === 'password') fcFail('This demo checks public pages only, so it does not take a test account. Choose "Public pages — no sign-in".');
    const screens = (Array.isArray(input.screens) ? input.screens : []).filter((x) => x && x.selected !== false);
    if (screens.length > 50) fcFail('Choose at most 50 screens per first setup.');
    const ids = new Set();
    let totalBytes = 0;
    const normalized = screens.map((x, i) => {
      const id = fcText(x.id || `screen-${i + 1}`, 'Screen ID', 80);
      if (!/^[a-z0-9][a-z0-9-]*$/.test(id) || ids.has(id)) fcFail('Screen IDs must be unique letters, numbers and hyphens.');
      ids.add(id);
      const reference = x.reference ? { name: fcText(x.reference.name, 'Reference filename', 150), data: fcText(x.reference.data, 'Reference file', 4 * 1024 * 1024) } : null;
      if (reference) { totalBytes += reference.data.length; if (!/\.(html?|png)$/i.test(reference.name)) fcFail('Attach an HTML or PNG design.'); }
      return { id, name: fcText(x.name || x.path, 'Screen name', 160), path: fcRoute(x.path), selector: fcText(x.selector || 'body', 'Ready element', 300), reference };
    });
    if (totalBytes > 6 * 1024 * 1024) fcFail('Attached designs must total less than 6 MB.');
    return { slug, name: fcText(input.name || slug, 'Project name', 100), projectId: input.projectId ? fcText(input.projectId, 'Orbit project', 100) : slug, repoPath, url: url.origin, startPath, width, height, login: { mode: 'public' }, screens: normalized };
  }
  function fcAssertNew(d) {
    if (REG.has(d.slug) || FC_SAVED.has(d.slug) || (d.slug === SLUG && acmeReady())) fcFail('This target is already registered. Open its existing setup, or choose a distinct target ID for a new variant.', 409);
  }
  // a visit by the setup browser: the page, or what the real session would have thrown
  function fcVisit(d, path) {
    if (!FC_APP_ORIGINS.includes(d.url)) fcFail(`page.goto: net::ERR_CONNECTION_REFUSED at ${d.url}${path}`);
    const page = STORE[fcPathOnly(path)];
    return page || { status: 404 };
  }
  const fcB64 = (b64, n) => { try { return atob(b64.slice(0, Math.ceil(n / 3) * 4 + 4)); } catch { return ''; } };
  function fcCheckReference(d, x) {
    const ref = x.reference;
    if (/\.png$/i.test(ref.name)) {
      // the real test reads the PNG header: format, then exactly the viewport size
      const head = fcB64(ref.data, 24);
      const u32 = (o) => ((head.charCodeAt(o) << 24) | (head.charCodeAt(o + 1) << 16) | (head.charCodeAt(o + 2) << 8) | head.charCodeAt(o + 3)) >>> 0;
      if (head.slice(1, 4) !== 'PNG' || u32(16) !== d.width || u32(20) !== d.height) fcFail(`Design for ${x.name} must be a ${d.width} × ${d.height} PNG.`);
      return { kind: 'png', preview: `data:image/png;base64,${ref.data}` };
    }
    let html = '';
    try { html = decodeURIComponent(escape(atob(ref.data))); } catch { html = ''; }
    if (!/<(?:html|body|!doctype)\b/i.test(html)) fcFail('The HTML design must be a complete document.');
    const externalCss = [...html.matchAll(/url\(\s*([^)]*)\)/gi)].some((m) => !m[1].trim().replace(/^["']|["']$/g, '').startsWith('data:'));
    if (externalCss || /<script\b|\son[a-z]+\s*=|<iframe\b|<object\b|javascript:|(?:src|href)\s*=\s*["'](?!data:|#)/i.test(html)) fcFail('Use self-contained HTML: inline styles and data images, with no scripts, external assets or embedded pages.');
    // The real Test renders the HTML to <screen>.design.png for the preview. Without a browser the demo shows the design's own picture
    // when the page is one (the scenes' designs are), and no design preview otherwise.
    const pic = /<img\b[^>]*\bsrc\s*=\s*["'](data:image\/[a-z+.-]+;base64,[A-Za-z0-9+/=]+)["']/i.exec(html);
    return { kind: 'html', preview: pic ? pic[1] : null };
  }
  let fcBusy = false;
  const fcProofs = new Map(); // testId -> { hash, refs, expires }
  async function fcExclusive(fn) {
    if (fcBusy) fcFail('Another setup test is running. Wait for it to finish.', 409);
    fcBusy = true;
    try { return await fn(); } finally { fcBusy = false; }
  }
  const FC = {
    async projects() {
      await sleep(350);
      const cast = (parent !== window && parent.__demo && parent.__demo.state && parent.__demo.state.cast && parent.__demo.state.cast.projects) || [{ slug: 'acme-web', project: 'Acme Web' }, { slug: 'acme-api', project: 'Acme API' }, { slug: 'pocket-notes', project: 'Pocket Notes' }];
      return { ok: true, projects: cast.map((p) => ({ slug: p.slug, name: p.project || p.slug, repoPath: FC_FOLDERS[p.slug] || `C:\\Projects\\${p.slug}`, available: true })) };
    },
    connect: (input) => fcExclusive(async () => {
      const d = fcNormalize(input);
      fcAssertNew(d);
      await sleep(1700); // a browser starts, loads the page, reads its links
      const page = fcVisit(d, d.startPath);
      if (page.status) fcFail(`App returned HTTP ${page.status}. Check its URL and start the app first.`);
      if (page.password) fcFail('This page requires sign-in. Choose username/password login or a public screen.');
      const candidates = new Map([[d.startPath, { path: d.startPath, name: fcScreenName(page.title, d.startPath), source: 'Connected page', caution: fcCaution(d.startPath) }]]);
      for (const [href, name] of STORE_LINKS) {
        try { const r = fcRoute(href); if (!candidates.has(r)) candidates.set(r, { path: r, name, source: 'Link on connected page', caution: fcCaution(r) }); } catch { /* dropped, as the real loop drops it */ }
      }
      return { ok: true, title: page.title, candidates: [...candidates.values()].slice(0, 60), message: 'Candidates are not coverage until you select and test them.' };
    }),
    test: (input) => fcExclusive(async () => {
      for (const [id, p] of fcProofs) if (Date.now() > p.expires) fcProofs.delete(id);
      const d = fcNormalize(input);
      fcAssertNew(d);
      if (!d.screens.length) fcFail('Select at least one screen.');
      const refs = {};
      for (const x of d.screens) if (x.reference) refs[x.id] = fcCheckReference(d, x);
      if (!FC_APP_ORIGINS.includes(d.url)) fcFail(`page.goto: net::ERR_CONNECTION_REFUSED at ${d.url}${d.screens[0].path}`);
      await sleep(900 + 650 * d.screens.length); // designs rendered, then each screen visited and captured
      const id = hex(`test-${++ST.seq}-${Date.now()}`, 36);
      const results = d.screens.map((x) => {
        const page = fcVisit(d, x.path);
        if (page.status) return { id: x.id, name: x.name, status: 'failed', message: `HTTP ${page.status}` };
        if (page.password) return { id: x.id, name: x.name, status: 'failed', message: 'Sign-in required; this is not a public screen.' };
        // the demo's captures stand in for /out/first-check-setup/<testId>/<screen>.capture.png (an <img src> is a real file)
        return { id: x.id, name: x.name, status: 'passed', url: d.url + x.path, preview: `/out/${SLUG}/impl/${page.shot}.png`, reference: !!refs[x.id], designPreview: (refs[x.id] && refs[x.id].preview) || null, caution: fcCaution(x.path) };
      });
      const passed = results.every((r) => r.status === 'passed');
      if (passed) fcProofs.set(id, { hash: JSON.stringify(d), refs: Object.fromEntries(Object.entries(refs).map(([k, v]) => [k, v.kind])), expires: Date.now() + 20 * 60 * 1000 });
      return { ok: true, testId: passed ? id : null, passed, results, canVisual: passed && d.screens.every((x) => !!refs[x.id]) };
    }),
    async save(input) {
      for (const [id, p] of fcProofs) if (Date.now() > p.expires) fcProofs.delete(id);
      const proof = fcProofs.get(input && input.testId);
      if (!proof) fcFail('Test this setup again before saving; the test expired or failed.', 409);
      const d = fcNormalize(input);
      if (JSON.stringify(d) !== proof.hash) fcFail('The setup changed after testing. Test the new configuration before saving.', 409);
      fcAssertNew(d);
      await sleep(900);
      fcProofs.delete(input.testId);
      FC_SAVED.set(d.slug, { name: d.name, screens: d.screens.map((x) => ({ id: x.id, name: x.name, path: x.path, referenceKind: proof.refs[x.id] || 'html' })) });
      const row = { slug: d.slug, loadedAdapter: 'web', surfaceCount: d.screens.length, runnableAdapter: true, runnableSurfaceCount: d.screens.length, excludedSurfaces: [] };
      REG.set(d.slug, row);
      if (d.slug === SLUG && FRESH) {
        // Acme Web's first check covers what was saved, under the wizard's names
        SURFACES = d.screens.map((x) => { const page = STORE[fcPathOnly(x.path)], s = page && ALL_SURFACES.find((a) => a.id === SHOT_SURFACE[page.shot]); return s ? { ...s, grp: d.name, state: x.name, refKind: proof.refs[x.id] || 'html' } : null; }).filter(Boolean);
        scoped = true;
      }
      return { ...row, ok: true, targetId: d.slug, canVisual: d.screens.every((x) => !!proof.refs[x.id]), surfaceCount: d.screens.length };
    },
  };
  const fcReply = async (fn) => {
    try { return await fn(); } catch (e) { return refuse(e.httpStatus || 400, e.message || 'Setup request failed.'); }
  };
  demo.route('GET', /^\/api\/first-check\/projects$/, () => fcReply(() => FC.projects()));
  demo.route('POST', /^\/api\/first-check\/(connect|test|save)$/, (ctx) => fcReply(() => FC[ctx.match[1]](ctx.body)));
  demo.route('*', /^\/api\/first-check\//, () => refuse(405, 'Unsupported setup operation.'));

  // ── parent API: window.__sweepApp ───────────────────────────────────────────────────────────────────────────────────────
  const waitFor = async (fn, ms = 15000, step = 60) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { try { const v = fn(); if (v) return v; } catch { /* not ready */ } await sleep(step); }
    return null;
  };
  const acme = () => TARGETS.find((t) => t.name === SLUG);
  const api = window.__sweepApp = {
    // booted: the viewer's own boot() has rendered its first screen (Home, or the review when ?target= is given)
    get ready() { try { return !!(document.querySelector('#portfolioBody .home-wrap') || (!document.querySelector('#view-review').hidden && document.querySelector('#railList .row'))); } catch { return false; } },
    get target() { return SLUG; },
    // Home / All targets / Coverage / Reference: the viewer's own tabs
    async show(view) {
      APP.target = acme();
      if (view === 'home') return openView('portfolio');
      if (view === 'targets') return openView('targets');
      if (view === 'coverage') { covSelectRow(SLUG); covView = 'map'; updateSweepPrefs('dashboard', { covView }); return openView('coverage'); }
      if (view === 'reference') { openView('reference'); await waitFor(() => document.querySelector('#referenceBody .ref-wrap')); return; }
      if (view === 'smoke') { APP.check = 'smoke'; await enterReview(); return; }
      if (view === 'heuristics') { APP.check = 'heuristics'; await enterReview(); return; }
      return this.review();
    },
    // The 3-pane visual review of one screen. opts: view side|overlay|onion, finding: index to light up, fullscreen
    async review(surface = 'cart', opts = {}) {
      APP.target = acme(); APP.check = 'visual';
      if (APP.view !== 'review' || !COMPS.length) { await enterReview(); await waitFor(() => COMPS.length && document.querySelector('#railList .row')); }
      findTab = 'visual';
      if (opts.view) { const b = document.querySelector(`#viewSeg [data-view="${opts.view}"]`); if (b) b.click(); }
      select(surface);
      await sleep(350);
      // zoom: steps of the viewer's own zoom buttons (negative = out); the side-by-side pair stacks in a narrow canvas, one step out fits both
      for (let z = Math.abs(opts.zoom || 0); z > 0; z--) { const b = document.getElementById(opts.zoom < 0 ? 'zoomOut' : 'zoomIn'); if (b) b.click(); }
      if (opts.finding != null) this.focusFinding(opts.finding, true);
    },
    focusFinding(i, on = true) {
      try {
        highlightItem(i, on);
        const el = document.querySelector('#anScroll .item[data-item="' + i + '"]');
        if (on && el) el.scrollIntoView({ block: 'start' });
      } catch { /* not in review */ }
    },
    // "Intended": the viewer's own accept path (submitAccept -> /api/accept), for differences where the app is right.
    async intend(surface, indices = []) {
      const c = COMPS.find((x) => x.id === surface);
      if (!c) return;
      for (const k of indices) { const it = c.items[k]; if (it && !it.accepted) { try { await submitAccept(c, it, true); } catch { /* toast shown */ } await sleep(300); } }
      select(surface);
      await sleep(250);
    },
    // Rule on every finding of a screen like a reviewer would: confirm the listed, dismiss the rest.
    async rule(surface, confirm = [], dismiss = []) {
      const c = COMPS.find((x) => x.id === surface);
      if (!c) return;
      c.items.forEach((it, k) => { if (confirm.includes(k)) setFindingRuling(c, it, k, 'confirmed'); else if (dismiss.includes(k)) setFindingRuling(c, it, k, 'dismissed'); });
      select(surface);
      await sleep(250);
    },
    prepareBatch() { const b = document.getElementById('queueBtn'); if (b && !b.disabled) b.click(); },
    // The viewer's own setup sheet, then "Run Visual Check": the progress is the viewer's real running screen.
    async startRun(check = 'visual', { setup = true } = {}) {
      APP.target = acme(); APP.check = check;
      if (setup) {
        openSetup();
        await sleep(1300);
        await waitFor(() => { const b = document.getElementById('suRun'); return b && !b.disabled; }, 8000);
      }
      const t = acme(), chk = CHECKS.find((c) => c.k === check);
      if (setup && document.getElementById('suRun') && !document.getElementById('suRun').disabled) document.getElementById('suRun').click();
      else startRealHarnessRun(t, realRunCheck(t, chk) || check);
    },
    get running() { return !!running; },
    reset() { try { closeSweepModal('#dispatchScrim'); closeSweepModal('#setupScrim'); closeSweepModal('#trackScrim'); closeSweepModal('#exportScrim'); } catch { /* none open */ } openView('portfolio'); },
    // first-check mode: Acme Web is not set up yet (see the header)
    get fresh() { return FRESH; },
    firstCheck: (opts) => firstCheckTour(opts),
    registrations: REG,
    data: { get surfaces() { return SURFACES; }, state: ST, saved: FC_SAVED },
  };

  // ── the scene: Acme Web set up with the First check wizard, then its first visual check ─────────────────────────────────
  // Drives the wizard's own controls (selects, inputs, checkboxes, file inputs, buttons), at a pace for video: every step is on screen
  // for 2.5 s or more. Returns the moments each step appeared (seconds since the scene started), also kept in parent.__demo.state.sweep.
  // The design files are made here: small self-contained HTML pages, each the Acme design picture the visual review compares against.
  async function firstCheckTour({ pace = 1 } = {}) {
    if (!FRESH) return null;
    // seconds since the scene started (the dashboard keeps that moment), or since this call when standalone
    let t0 = Date.now();
    try { const at = parent.__demo.state.sweep.sceneStartedAt; if (at) t0 = at; } catch { /* standalone */ }
    const marks = [];
    const mark = (step) => {
      marks.push({ step, at: Math.round((Date.now() - t0) / 100) / 10 });
      try { const S = parent.__demo.state; S.sweep = S.sweep || {}; S.sweep.firstCheckMarks = marks.slice(); } catch { /* standalone */ }
    };
    const hold = (ms) => sleep(ms * pace);
    const dlg = () => document.querySelector('#firstCheckScrim .fc-dialog');
    const inDlg = (sel) => { const d = dlg(); return d && d.querySelector(sel); };
    const title = () => { const t = inDlg('#fc-title'); return t ? t.textContent : ''; };
    const idle = () => !/Working/.test((inDlg('[role=status]') || {}).textContent || '');
    const fire = (el, type) => el.dispatchEvent(new Event(type, { bubbles: true }));
    const glide = async (to, ms = 700) => {
      const b = inDlg('.fc-body');
      if (!b) return;
      const from = b.scrollTop;
      to = Math.max(0, Math.min(to, b.scrollHeight - b.clientHeight));
      const t1 = performance.now();
      for (;;) {
        const k = Math.min(1, (performance.now() - t1) / ms), e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;
        b.scrollTop = from + (to - from) * e;
        if (k >= 1) return;
        await sleep(16);
      }
    };
    // bring a card into view only when it is not (fully) visible
    const reveal = (el, ms = 650) => {
      const b = inDlg('.fc-body');
      if (!el || !b) return null;
      const r = el.getBoundingClientRect(), br = b.getBoundingClientRect();
      if (r.top >= br.top && r.bottom <= br.bottom) return null;
      return glide(b.scrollTop + r.top - br.top - 12, ms);
    };
    const indexOf = (path) => { const i = [...dlg().querySelectorAll('[data-screen-field="path"]')].find((x) => x.value === path); return i ? i.dataset.index : null; };

    const DESIGNS = [['/', 'home', 'home.html', 'Home'], ['/p/stoneware-mug-dusk', 'product', 'product.html', 'Product'], ['/cart', 'cart', 'cart.html', 'Cart'], ['/checkout', 'checkout', 'checkout.html', 'Checkout']];
    const files = Promise.all(DESIGNS.map(async ([path, shot, name, label]) => {
      const blob = await (await shimFetch(`/out/${SLUG}/mockup/${shot}.png`)).blob();
      const b64 = await new Promise((resolve, reject) => { const r = new FileReader(); r.onload = () => resolve(String(r.result).split(',')[1]); r.onerror = reject; r.readAsDataURL(blob); });
      const html = `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><title>${label} · Acme Web design</title>`
        + '<style>html,body{margin:0;background:#fff}img{display:block;width:1440px;height:900px}</style></head>'
        + `<body><img alt="${label}" src="data:image/webp;base64,${b64}"></body></html>\n`;
      return [path, new File([html], name, { type: 'text/html' })];
    }));

    openView('portfolio');
    mark('Home');
    await hold(2800);
    const add = await waitFor(() => document.querySelector('#portfolioBody [data-addapp]'));
    if (!add) return marks;
    add.click();

    // 1 · Choose project
    if (!(await waitFor(() => title() === 'Choose project'))) return marks;
    mark('1 Choose project');
    const sel = await waitFor(() => { const x = inDlg('#fc-project'); return x && x.options.length > 1 ? x : null; });
    await hold(1500);
    const opt = sel && [...sel.options].find((o) => /Acme Web/.test(o.textContent));
    if (!opt) return marks;
    sel.value = opt.value;
    fire(sel, 'change');
    mark('1 Acme Web picked');
    await hold(2600);
    inDlg('#fc-next').click();

    // 2 · Connect app
    if (!(await waitFor(() => title() === 'Connect app'))) return marks;
    mark('2 Connect app');
    await hold(900);
    const url = inDlg('[data-field="url"]');
    url.focus({ preventScroll: true });
    for (const ch of 'http://localhost:3000') { url.value += ch; fire(url, 'input'); await sleep(55); }
    await hold(2200);
    inDlg('#fc-next').click();
    mark('2 Connect & discover');

    // 3 · Select screens: Home is selected by the wizard; add the product page, the cart and checkout, then a design for each
    if (!(await waitFor(() => title() === 'Select screens', 15000))) return marks;
    mark('3 Select screens');
    await hold(2000);
    for (const path of ['/p/stoneware-mug-dusk', '/cart', '/checkout']) {
      const box = inDlg(`[data-select="${indexOf(path)}"]`);
      if (!box) continue;
      await reveal(box.closest('.fc-screen'));
      await hold(450);
      box.checked = true;
      fire(box, 'change');
      await hold(900);
    }
    mark('3 Product, Cart and Checkout selected');
    await hold(600);
    const ready = new Map(await files);
    for (const [path] of DESIGNS) {
      const i = indexOf(path), file = ready.get(path), input = inDlg(`[data-reference="${i}"]`);
      if (!input || !file) continue;
      await reveal(input.closest('.fc-screen'));
      await hold(500);
      const dt = new DataTransfer();
      dt.items.add(file);
      input.files = dt.files;
      fire(input, 'change');
      await waitFor(() => { const x = inDlg(`[data-reference="${i}"]`); const card = x && x.closest('.fc-screen'); return card && card.querySelector('.fc-attached') && card.textContent.includes(file.name); }, 5000, 40);
      await hold(1000);
    }
    mark('3 designs attached');
    await hold(1300);
    inDlg('#fc-next').click();

    // 4 · Test setup: the app capture and the design side by side for every screen; checkout carries its caution
    if (!(await waitFor(() => title() === 'Test setup'))) return marks;
    mark('4 Test setup');
    await hold(1800);
    inDlg('#fc-test').click();
    mark('4 Test selected screens');
    if (!(await waitFor(() => inDlg('.fc-result') && idle(), 20000))) return marks;
    mark('4 Previews');
    await hold(1500);
    const b4 = inDlg('.fc-body');
    if (b4) await glide(b4.scrollHeight, 4500);
    await hold(1600);
    inDlg('#fc-next').click();
    mark('4 Save tested setup');

    // 5 · Run first check: every screen has a design, so the wizard leads with Visual and launches it itself
    if (!(await waitFor(() => title() === 'Run first check', 10000))) return marks;
    mark('5 Ready for its first check');
    await hold(3600);
    const vis = inDlg('#fc-visual');
    if (!vis) return marks;
    vis.click();
    mark('Run first Visual check');
    if (await waitFor(() => APP.view === 'running', 10000)) mark('Visual check running');
    if (await waitFor(() => APP.view === 'review' && document.querySelector('#railList .row'), 90000)) mark('Results');
    return marks;
  }

})();
