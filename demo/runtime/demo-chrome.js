// Orbit demo mode — the visible demo affordances. Owner: fixtures/scenario workstream.
//
//   - "Demo · simulated data" pill (hidden with ?clean=1, for video capture)
//   - "Simulated in the demo" toast when a user action has no write handler
//   - iframe interception: same-origin / localhost iframe documents are filled from demo.pages
//   - the Apollo window: a floating panel holding this same page at #apollo (Electron shows it in its own window)
//   - #scene=<name> or ?scene=<name> (embedded default: landing; standalone: overview; none skips)
//       standalone            → starts once the dashboard is ready
//       embedded (in iframe)  → waits for postMessage { type: 'orbit-demo:visible' }, pauses on 'orbit-demo:hidden'
//       ?autoplay=0           → frozen, ?autoplay=1 → start even when embedded
//   - a last-resort catch-all route that records unanswered GETs in __demo.state.unhandled
// Nothing here touches the desktop DOM at load time except through guarded lookups, so the file is safe to load
// in the mobile PWA too.
(() => {
  const demo = window.__demo;
  const S = demo.state;
  const U = S.util;
  const params = new URLSearchParams(location.search);
  // Embedding flags live in the URL hash: #embed=1&scene=landing&ui=basic.
  const hashParams = new URLSearchParams(location.hash.replace(/^#/, ''));
  const clean = params.get('clean') === '1';
  const isApolloFrame = demo.frame === 'apollo';
  let embedded = false;
  try { embedded = window.parent !== window && !isApolloFrame; } catch { embedded = true; }
  embedded = !isApolloFrame && (embedded || demo.options.embedded);
  const waitForVisible = embedded || hashParams.get('wait') === 'visible';
  const autoplayParam = params.get('autoplay');
  const frozen = autoplayParam === '0';
  const forcedStart = autoplayParam === '1';

  // The pipeline's self-heal diagnostics ("[pipeline-conservation] ... healed=false ... posture=record") are logged with
  // console.error when a card is mounted while another lane re-renders. They describe a transient the dashboard repairs
  // on its own and are not failures of the demo; keep them visible as warnings.
  const nativeError = console.error.bind(console);
  console.error = (...args) => {
    if (typeof args[0] === 'string' && args[0].startsWith('[pipeline-conservation]')) return console.warn(...args);
    return nativeError(...args);
  };

  // ── unanswered-request log (diagnostic; also keeps a stray GET from throwing) ─
  S.unhandled = S.unhandled || {};
  demo.route('*', /.*/, (ctx) => {
    if (ctx.method === 'GET') S.unhandled[ctx.path] = (S.unhandled[ctx.path] || 0) + 1;
    return undefined;
  });

  // ── desktop-only account panel ─────────────────────────────────────────
  // With no window.orbit the dashboard flags the page is-web-tunnel, and sivantsPanelInit() then
  // dereferences window.orbit.sivants. We must not define window.orbit (it would flip isElectron,
  // tunnel and mobile-shell gating), so once init() has tagged the body we swap that one function for a
  // version that renders the signed-out account panel from cached state. The observer callback is a
  // microtask queued before init()'s first await continues, so it always lands before the call.
  let sivantsPatched = false;
  function patchSivantsInit() {
    if (sivantsPatched || typeof window.sivantsPanelInit !== 'function') return;
    if (!document.body || !document.body.classList.contains('is-web-tunnel')) return;
    sivantsPatched = true;
    window.sivantsPanelInit = async function demoSivantsPanelInit() {
      try {
        if (typeof _sivantsLoading !== 'undefined') _sivantsLoading = false;
        if (typeof sivantsPanelRender === 'function') sivantsPanelRender();
        if (typeof _sivantsMcpUrlRender === 'function') _sivantsMcpUrlRender();
      } catch { /* cosmetic */ }
    };
  }
  new MutationObserver(patchSivantsInit).observe(document.documentElement, { attributes: true, subtree: true, attributeFilter: ['class'] });

  // ── "Simulated in the demo" toast ──────────────────────────────────────
  let lastGesture = 0;
  ['pointerdown', 'keydown', 'submit'].forEach((t) => document.addEventListener(t, () => { lastGesture = Date.now(); }, true));
  const QUIET = /\/(refresh-auth|telemetry|log|logs|heartbeat|report|metrics|analytics|beacon|presence|focus|layout|ui-state|state|seen|ack|read|track)(\/|$)|^\/config\/(layout|pd-tab-configs|sub-tab-colors|project-order)/;
  let lastToastAt = 0;
  demo.onWrite((ctx, out) => {
    if (demo.tour?.cardOpen) return;
    if (isApolloFrame) return;                            // the frame forwards its writes to the parent
    if (out !== undefined) return;                       // a handler answered: the UI responds for real
    if (QUIET.test(ctx.path)) return;
    if (Date.now() - lastGesture > 2500) return;          // background write, not something the visitor did
    if (Date.now() - lastToastAt < 1800) return;
    lastToastAt = Date.now();
    try {
      if (typeof showToast === 'function') showToast('Simulated in the demo', 'info');
      else simpleToast('Simulated in the demo');
    } catch { simpleToast('Simulated in the demo'); }
  });
  function simpleToast(msg) {
    if (!document.body) return;
    const el = document.createElement('div');
    el.textContent = msg;
    el.style.cssText = 'position:fixed;left:50%;bottom:64px;transform:translateX(-50%);z-index:2147483000;padding:8px 14px;border-radius:999px;background:#2b2118;color:#fff7ea;font:600 12px system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.25)';
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2200);
  }

  // ── the pill ───────────────────────────────────────────────────────────
  function mountPill() {
    if (clean || isApolloFrame || !document.body || document.getElementById('orbit-demo-pill')) return;
    const pill = document.createElement('div');
    pill.id = 'orbit-demo-pill';
    if (embedded) pill.className = 'odp-embed';
    pill.title = 'You are exploring Orbit with simulated data. Nothing here touches a real project.';
    pill.innerHTML = '<span class="odp-dot"></span>Demo &middot; simulated data';
    const style = document.createElement('style');
    style.textContent = `
      #orbit-demo-pill{position:fixed;left:284px;bottom:9px;z-index:2147482000;display:inline-flex;align-items:center;gap:7px;
        padding:4px 11px 4px 9px;border-radius:999px;font:600 11px/1.2 'Inter','Geist',system-ui,sans-serif;letter-spacing:.01em;
        color:#6b4f2a;background:rgba(255,248,236,.86);border:1px solid rgba(141,75,0,.22);box-shadow:0 1px 6px rgba(60,35,10,.10);
        backdrop-filter:blur(4px);user-select:none;cursor:default;opacity:.92}
      #orbit-demo-pill.odp-embed{padding:2px 9px 2px 7px;font-size:10px;bottom:7px;opacity:.8}
      #orbit-demo-pill:hover{opacity:1}
      #orbit-demo-pill .odp-dot{width:7px;height:7px;border-radius:50%;background:#d98a1f;box-shadow:0 0 0 0 rgba(217,138,31,.5);animation:odp-pulse 2.4s ease-out infinite}
      @keyframes odp-pulse{0%{box-shadow:0 0 0 0 rgba(217,138,31,.45)}70%,100%{box-shadow:0 0 0 7px rgba(217,138,31,0)}}
      @media (max-width:760px){#orbit-demo-pill{left:12px;bottom:46px}}
      @media (prefers-reduced-motion:reduce){#orbit-demo-pill .odp-dot{animation:none}}`;
    document.head.appendChild(style);
    document.body.appendChild(pill);
  }

  // ── iframe documents (Diary, Sweep, Planetarium ...) ───────────────────
  // fetch() is intercepted by the shim, but iframe navigations are not. Any iframe whose target
  // matches a registered page (demo.page(test, build)) gets that document as srcdoc instead.
  function pageFor(rawSrc) {
    let url;
    try { url = new URL(rawSrc, location.href); } catch { return null; }
    for (const h of demo.pageHandlers || []) {
      let hit = false;
      try { hit = h.test(url); } catch { hit = false; }
      if (hit) { try { return h.build(url); } catch (e) { console.warn('[demo] page builder failed', e); return null; } }
    }
    return null;
  }
  function adopt(frame) {
    if (!(frame instanceof HTMLIFrameElement) || frame.dataset.demoAdopted === frame.getAttribute('src')) return;
    const src = frame.getAttribute('src');
    if (!src || src.startsWith('about:') || src.startsWith('data:') || src.startsWith('blob:')) return;
    const html = pageFor(src);
    if (html == null) return;
    frame.dataset.demoAdopted = src;
    frame.srcdoc = html;
  }
  // Best case: never let the browser request the iframe URL at all. Rewrite `src` to `srcdoc` before the HTML reaches the
  // parser (innerHTML / insertAdjacentHTML) or the attribute is set (setAttribute / .src). The observer below is the fallback.
  const escAttr = (s) => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
  function rewriteIframes(html) {
    if (typeof html !== 'string' || html.indexOf('<iframe') === -1) return html;
    return html.replace(/<iframe\b([^>]*)>/gi, (tag, attrs) => {
      const m = attrs.match(/\ssrc\s*=\s*("([^"]*)"|'([^']*)')/i);
      if (!m) return tag;
      const src = (m[2] !== undefined ? m[2] : m[3]).replace(/&amp;/g, '&');
      const doc = pageFor(src);
      if (doc == null) return tag;
      return `<iframe${attrs.replace(m[0], ` data-demo-adopted="${escAttr(src)}"`)} srcdoc="${escAttr(doc)}">`;
    });
  }
  try {
    const inner = Object.getOwnPropertyDescriptor(Element.prototype, 'innerHTML');
    if (inner && inner.set) Object.defineProperty(Element.prototype, 'innerHTML', { configurable: true, enumerable: inner.enumerable, get: inner.get, set(v) { inner.set.call(this, rewriteIframes(v)); } });
    const adj = Element.prototype.insertAdjacentHTML;
    Element.prototype.insertAdjacentHTML = function (pos, text) { return adj.call(this, pos, rewriteIframes(text)); };
    const setAttr = HTMLIFrameElement.prototype.setAttribute;
    HTMLIFrameElement.prototype.setAttribute = function (name, value) {
      if (String(name).toLowerCase() === 'src') { const doc = pageFor(value); if (doc != null) { this.dataset.demoAdopted = value; this.srcdoc = doc; return undefined; } }
      return setAttr.call(this, name, value);
    };
    const srcDesc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src');
    if (srcDesc && srcDesc.set) Object.defineProperty(HTMLIFrameElement.prototype, 'src', { configurable: true, enumerable: srcDesc.enumerable, get: srcDesc.get, set(v) { const doc = pageFor(v); if (doc != null) { this.dataset.demoAdopted = v; this.srcdoc = doc; } else srcDesc.set.call(this, v); } });
  } catch { /* the MutationObserver fallback still applies */ }
  new MutationObserver((muts) => {
    for (const m of muts) {
      if (m.type === 'attributes') adopt(m.target);
      else m.addedNodes.forEach((n) => {
        if (n.nodeType !== 1) return;
        if (n.tagName === 'IFRAME') adopt(n);
        else if (n.querySelectorAll) n.querySelectorAll('iframe[src]').forEach(adopt);
      });
    }
  }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ['src'] });
  document.querySelectorAll('iframe[src]').forEach(adopt);

  // ── the Apollo window ──────────────────────────────────────────────────
  // Orbit opens Apollo in its own window, which is the same dashboard document at #apollo. The demo shows
  // that document in a floating panel; it shares this page's simulated state (see fixtures/index.js).
  let apolloEl = null;
  function ensureApollo() {
    if (apolloEl || !document.body) return apolloEl;
    const u = new URL(location.href);
    u.search = ''; u.hash = '#apollo';
    const el = document.createElement('div');
    el.id = 'orbit-demo-apollo';
    el.hidden = true;
    el.innerHTML = '<div class="oda-bar" title="Drag to move"><span>Apollo</span><button type="button" aria-label="Close Apollo">&times;</button></div>'
      + `<iframe title="Apollo" src="${u.toString().replace(/"/g, '&quot;')}"></iframe>`;
    const style = document.createElement('style');
    style.textContent = `
      #orbit-demo-apollo{position:fixed;top:60px;left:280px;width:min(880px,calc(100vw - 300px));height:min(730px,calc(100vh - 116px));z-index:2147481000;
        display:flex;flex-direction:column;border-radius:14px;overflow:hidden;background:#faf6ee;border:1px solid rgba(141,75,0,.25);
        box-shadow:0 18px 60px rgba(40,24,8,.32),0 2px 10px rgba(40,24,8,.18)}
      #orbit-demo-apollo[hidden]{display:none}
      #orbit-demo-apollo .oda-bar{flex:0 0 22px;display:flex;align-items:center;justify-content:space-between;padding:0 8px 0 12px;cursor:grab;user-select:none;
        font:700 10px/1 'Inter',system-ui,sans-serif;letter-spacing:.12em;text-transform:uppercase;color:#8a6b43;background:#f1e7d6;border-bottom:1px solid rgba(141,75,0,.14)}
      #orbit-demo-apollo .oda-bar button{border:0;background:transparent;color:#8a6b43;font:400 17px/1 system-ui,sans-serif;cursor:pointer;padding:0 2px}
      #orbit-demo-apollo iframe{flex:1 1 auto;border:0;width:100%;min-height:0;background:#faf6ee}
      @media (max-width:760px){#orbit-demo-apollo{left:8px;top:48px;width:calc(100vw - 16px);height:calc(100vh - 96px)}}`;
    document.head.appendChild(style);
    document.body.appendChild(el);
    const bar = el.querySelector('.oda-bar');
    bar.querySelector('button').addEventListener('click', () => toggleApollo(false));
    let drag = null;
    bar.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button')) return;
      const r = el.getBoundingClientRect();
      drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
      bar.setPointerCapture(e.pointerId);
    });
    bar.addEventListener('pointermove', (e) => {
      if (!drag) return;
      el.style.left = `${Math.max(0, Math.min(window.innerWidth - 120, e.clientX - drag.dx))}px`;
      el.style.top = `${Math.max(0, Math.min(window.innerHeight - 40, e.clientY - drag.dy))}px`;
    });
    bar.addEventListener('pointerup', () => { drag = null; });
    // A finished user has no use for the onboarding checklist side panel: close it once the frame has painted.
    const frame = el.querySelector('iframe');
    frame.addEventListener('load', () => {
      [900, 2200].forEach((ms) => setTimeout(() => {
        try { if (frame.contentWindow && typeof frame.contentWindow.apolloArtifactsClosePanel === 'function') frame.contentWindow.apolloArtifactsClosePanel(); } catch { /* cross-origin or not ready */ }
      }, ms));
    });
    apolloEl = el;
    return el;
  }
  function toggleApollo(force) {
    const el = ensureApollo();
    if (!el) return false;
    const open = typeof force === 'boolean' ? force : el.hidden;
    el.hidden = !open;
    const pill = document.getElementById('apollo-pill-btn');
    if (pill) pill.classList.toggle('apollo-pill--active', open);
    return open;
  }
  demo.ui = demo.ui || {};
  // Opens the panel and resolves once the frame has painted the conversation (or after a timeout).
  demo.ui.openApollo = async () => {
    toggleApollo(true);
    const frame = apolloEl && apolloEl.querySelector('iframe');
    const t0 = Date.now();
    while (frame && Date.now() - t0 < 20000) {
      try {
        const d = frame.contentDocument;
        const box = d && d.getElementById('apollo-messages');
        if (box && box.children.length > 1 && d.readyState === 'complete') break;
      } catch { /* frame not ready */ }
      await U.sleep(150);
    }
    await U.sleep(900);
  };
  demo.ui.closeApollo = () => { if (apolloEl) toggleApollo(false); };
  if (!isApolloFrame) {
    document.addEventListener('click', (e) => {
      const pill = e.target && e.target.closest && e.target.closest('#apollo-pill-btn');
      if (!pill) return;
      e.preventDefault(); e.stopImmediatePropagation();
      toggleApollo();
    }, true);
  }

  // Re-read the Needs You count (badge) after the simulated state changed. Debounced.
  let needsTimer = null;
  demo.refreshNeedsYou = () => {
    clearTimeout(needsTimer);
    needsTimer = setTimeout(() => { try { if (typeof needsYouRefresh === 'function') needsYouRefresh({ forceSummary: true }); } catch { /* best effort */ } }, 120);
  };

  // ── visibility messages from the website hosting us in an iframe ──────
  // Only the site's own messages count: { type: 'orbit-demo:visible' | 'orbit-demo:hidden', source: 'orbit-site' }.
  let visibleRequested = !waitForVisible || forcedStart;
  window.addEventListener('message', (e) => {
    const d = e && e.data;
    if (!d || d.source !== 'orbit-site' || e.source !== window.parent) return;
    if (d.type === 'orbit-demo:visible') { visibleRequested = true; if (S.ready) startTimeline(true); }
    else if (d.type === 'orbit-demo:hidden') { visibleRequested = false; if (S.scn) S.scn.pause(); }
  });
  function startTimeline(intro) {
    if (frozen || isApolloFrame || !S.scn || !visibleRequested || demo.tour?.holdsTimeline) return;
    S.scn.play({ intro: !!intro });
  }
  window.addEventListener('orbit-demo:tour-closed', () => startTimeline(false));

  // ── scene + autoplay, once the dashboard has booted ────────────────────
  const isDesktopDom = () => !!(document.getElementById('rp-btn-pipeline') || document.getElementById('sidebar-projects'));
  async function ready() {
    const t0 = Date.now();
    while (Date.now() - t0 < 25000) {
      try {
        // A fresh workspace (features/first-run.js: no projects yet) has nothing in the sidebar to wait for; it is ready once
        // the dashboard has asked for the project list and drawn the (empty) Projects section.
        const fresh = S.firstRun && S.firstRun.fresh;
        if (typeof state !== 'undefined' && state.statuses && (fresh ? S.firstRun.statusServed : state.statuses.length)
          && typeof openWindow === 'function' && document.querySelector(fresh ? '#sidebar-projects' : '#sidebar-projects [data-slug]')
          && document.getElementById('rp-btn-pipeline')) return true;
      } catch { /* dashboard still booting */ }
      await U.sleep(120);
    }
    return false;
  }
  async function start() {
    if (isApolloFrame) return;
    mountPill();
    if (isDesktopDom()) {
      const booted = await ready();
      if (!booted) return;
      S.booted = true;
      const sceneName = demo.options.scene;
      const group = /^(sessions)/.test(sceneName) ? 'sessions'
        : /^(studio)/.test(sceneName) ? 'studio'
        : /^(sweep)/.test(sceneName) ? 'sweep'
        : /^(memtrace)/.test(sceneName) ? 'memtrace' : null;
      if (group && window.__demoAssets) await window.__demoAssets.load(group);
      const scene = sceneName !== 'none' && demo.scenes && demo.scenes[sceneName];
      S.sceneApplied = null;
      if (scene) {
        try { await scene.run(); S.sceneApplied = sceneName; } catch (e) { console.warn('[demo] scene failed', sceneName, e); }
      }
      // The dashboard's own boot-time Needs You fetch races its page init and can leave the red "!" badge.
      demo.refreshNeedsYou();
      // Apollo "Ask" shortcuts open the panel instead of a separate window.
      window.openApolloWithContext = () => { toggleApollo(true); };
      // Atlas renders from an ES module the host may not serve; fall back to a clean empty state rather than a blank pane.
      if (typeof window.renderAtlasMode !== 'function') {
        window.renderAtlasMode = () => {
          const shell = document.getElementById('atlas-mode-shell') || document.getElementById('atlas-mode-panel');
          if (shell) shell.innerHTML = '<div style="height:100%;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;color:#7a6a55;font:14px system-ui,sans-serif;text-align:center;padding:24px"><div style="font-size:15px;font-weight:700;color:#4a3b28">Atlas</div><div>The glossary map of your projects is not part of the demo.</div></div>';
        };
        window.teardownAtlasMode = window.teardownAtlasMode || (() => {});
      }
    }
    else await U.sleep(800);   // not the desktop dashboard (e.g. the mobile PWA): give its framework a moment to paint
    S.ready = true;
    S.readyMs = typeof performance !== 'undefined' ? performance.now() : null;
    try { window.dispatchEvent(new CustomEvent('orbit-demo:ready', { detail: { scene: S.sceneApplied || null } })); } catch { /* ignore */ }
    try { if (embedded && window.parent) window.parent.postMessage({ type: 'orbit-demo:ready' }, '*'); } catch { /* ignore */ }
    // After a wait=visible reveal the first beat must be eye-catching (a prompt moves / lands within ~2 s).
    startTimeline(waitForVisible);
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
