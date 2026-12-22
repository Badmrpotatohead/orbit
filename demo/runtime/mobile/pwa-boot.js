// Orbit demo mode (mobile) — PWA boot. Owner: mobile workstream. Synthetic data only.
//
// Loaded after shim.js and the shared fixtures, before the PWA's module bundle runs. Makes the REAL
// orbit-mobile PWA boot straight into the app and stay demo-safe:
//
//   1. auth        seeds the bearer the PWA reads from localStorage ('orbit-token', see
//                  orbit-mobile/src/hooks/useAuth.ts getInitialToken) so ConnectScreen never shows;
//                  POST /api/auth/validate-token is answered by mobile/routes.js.
//   2. app state   starting tab, "install banner dismissed", the CLI tab's last attached session.
//   3. service worker  main.tsx registers /mobile/sw.js on load. A fake ServiceWorkerContainer
//                  replaces navigator.serviceWorker so nothing registers, nothing caches and
//                  Settings' update / push code finds a plausible, inert registration.
//   4. install UI  beforeinstallprompt is swallowed and navigator.standalone is pinned true, so the
//                  banner (App.tsx InstallBanner) and the Settings "Install" row never appear.
//   5. push        Notification / PushManager are replaced by in-memory fakes: no browser prompt.
//   6. fetch       /mobile/source-freshness.json and /mobile/sw.js are answered in-page;
//                  demo.mobile.stream() lets a route answer with a progressively streamed body.
//
// Public surface (for the other mobile files):  window.__demo.mobile
//   .stream(method, /regex/, (ctx) => ({ chunks: [...], delayMs }) | async generator)
//   .setLastCliSession(info | null)    remember / forget the session the CLI tab auto-attaches to
(() => {
  'use strict';
  const demo = window.__demo;
  if (!demo) return;
  demo.app = 'mobile';
  const params = new URLSearchParams(location.search);
  const M = (demo.mobile = demo.mobile || {});
  const safe = (fn, fallback) => { try { return fn(); } catch { return fallback; } };

  // ── 1 + 2. persisted app state ─────────────────────────────────────────────
  const TABS = ['pipeline', 'projects', 'captures', 'cli', 'apollo'];
  const tabParam = (params.get('tab') || '').toLowerCase();
  safe(() => {
    localStorage.setItem('orbit-token', 'demo-token');
    localStorage.setItem('orbit_upload_token', 'demo-upload-token');
    localStorage.setItem('orbit-install-dismissed', 'true');
    localStorage.removeItem('orbit-pinned-default-tab');
    localStorage.setItem('orbit-active-tab', TABS.includes(tabParam) ? tabParam : 'pipeline');
    localStorage.setItem('apollo-auto-speak', 'false');
    localStorage.removeItem('orbit-pwa-projects-filter');
    localStorage.removeItem('orbit-pwa-hidden-projects');
  });

  const CLI_KEY = 'orbit_cli_last_sessions';
  const CLI_SLOT = 'orbit-mobile:cli';
  // The CLI tab reads this on mount: with an entry it attaches to that agent session, otherwise it
  // opens a plain shell. Keep it pointed at the run that is live (mobile/chrome.js maintains it).
  M.setLastCliSession = (info) => safe(() => {
    const map = JSON.parse(localStorage.getItem(CLI_KEY) || '{}');
    if (info && info.sessionId) {
      map[CLI_SLOT] = { sessionId: info.sessionId, activeSessionId: info.sessionId, kind: 'agent', ts: Date.now(),
        promptNumber: info.promptNumber, description: info.description, project: info.project };
    } else delete map[CLI_SLOT];
    localStorage.setItem(CLI_KEY, JSON.stringify(map));
  });
  const cast = safe(() => demo.state.cast && demo.state.cast.running);
  const live = safe(() => demo.state.Q && demo.state.Q.find(cast.queueRowId));
  if (cast) {
    M.setLastCliSession({ sessionId: cast.sessionId, promptNumber: cast.promptNumber, project: cast.slug,
      description: (live && live.description) || 'Working on the project' });
  }

  // ── 4. install UI ──────────────────────────────────────────────────────────
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); e.stopImmediatePropagation(); }, true);
  safe(() => Object.defineProperty(navigator, 'standalone', { value: true, configurable: true }));

  // ── 5. push: in-memory fakes ───────────────────────────────────────────────
  const push = { permission: 'default', sub: null };
  const fakeSub = () => ({
    endpoint: 'https://push.demo.invalid/send/demo-device',
    toJSON() { return { endpoint: this.endpoint, keys: { p256dh: 'demo-p256dh-key', auth: 'demo-auth-secret' } }; },
    async unsubscribe() { push.sub = null; return true; },
  });
  const pushManager = {
    async getSubscription() { return push.sub; },
    async subscribe() { push.sub = fakeSub(); return push.sub; },
    async permissionState() { return push.permission === 'granted' ? 'granted' : 'prompt'; },
  };
  if (typeof window.PushManager === 'undefined') window.PushManager = class PushManager {};
  if (typeof window.Notification === 'undefined') {
    window.Notification = class Notification { constructor() { /* never shown in the demo */ } };
  }
  safe(() => {
    Object.defineProperty(window.Notification, 'permission', { get: () => push.permission, configurable: true });
    Object.defineProperty(window.Notification, 'requestPermission', {
      configurable: true, writable: true,
      value: (cb) => { push.permission = 'granted'; if (typeof cb === 'function') cb('granted'); return Promise.resolve('granted'); },
    });
  });

  // ── 5b. voice: dictation without a microphone ──────────────────────────────
  // Apollo's mic button records with MediaRecorder and sends the clip to /api/mobile/transcribe (a canned
  // answer in mobile/routes.js). Hand the recorder a silent stream so no permission prompt appears and no
  // real audio is ever captured.
  const silentStream = async () => {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) throw new Error('Audio is unavailable');
    const ctx = new Ctx();
    const dest = ctx.createMediaStreamDestination();
    const osc = ctx.createOscillator();
    const mute = ctx.createGain();
    mute.gain.value = 0;
    osc.connect(mute); mute.connect(dest); osc.start();
    return dest.stream;
  };
  safe(() => {
    if (navigator.mediaDevices) navigator.mediaDevices.getUserMedia = silentStream;
    else Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: silentStream }, configurable: true });
  });

  // ── 3. service worker: an inert fake ───────────────────────────────────────
  const SCOPE = `${location.origin}/mobile/`;
  const noop = () => {};
  const worker = { state: 'activated', scriptURL: `${location.origin}/mobile/sw.js`, postMessage: noop, addEventListener: noop, removeEventListener: noop };
  const registration = {
    scope: SCOPE, active: worker, waiting: null, installing: null, navigationPreload: null, pushManager,
    update: async () => registration,
    unregister: async () => true,
    addEventListener: noop, removeEventListener: noop, dispatchEvent: () => true,
    showNotification: async () => {}, getNotifications: async () => [],
  };
  const container = {
    controller: worker, ready: Promise.resolve(registration),
    register: async () => registration,
    getRegistration: async () => registration,
    getRegistrations: async () => [registration],
    startMessages: noop, addEventListener: noop, removeEventListener: noop, dispatchEvent: () => true,
    oncontrollerchange: null, onmessage: null,
  };
  safe(() => Object.defineProperty(Navigator.prototype, 'serviceWorker', { get: () => container, configurable: true }));
  M.fakeServiceWorker = { container, registration };

  // ── 7. wide screens: keep the phone shape ──────────────────────────────────
  // Opened directly in a desktop browser, the PWA would stretch across the window. Above 700 px the page is
  // held to a 430 px column (the transform makes it the containing block of the app's position:fixed sheets,
  // so they stay inside the column too). Inside a phone-sized iframe nothing changes. ?frame=0 turns it off.
  if (params.get('frame') !== '0') {
    const style = document.createElement('style');
    style.textContent = `@media (min-width: 700px) {
      html { background: #e4ddcf !important; }
      html body { max-width: 430px !important; width: 100% !important; margin: 0 auto !important; transform: translateZ(0); box-shadow: 0 0 0 1px rgba(60,40,15,.10), 0 10px 60px rgba(60,40,15,.22); }
    }`;
    (document.head || document.documentElement).appendChild(style);
  }

  // ── 6. fetch: in-page answers for a few PWA self-checks + streamed bodies ──
  const streamRoutes = [];
  M.stream = (method, pattern, handler) => streamRoutes.push({ method: String(method).toUpperCase(), pattern, handler });
  const jsonResponse = (value, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
  const sourceFreshness = async () => {
    let b = {};
    try { b = await (await shimFetch('/mobile/build.json')).json(); } catch { /* freshness still answers */ }
    return {
      status: 'fresh', reason: 'bundle-matches-source',
      detail: 'Demo build: simulated, nothing here is checked against a real checkout.',
      deployedBundle: { buildId: b.buildId || null, revision: b.revision || null, sourceFingerprint: b.sourceFingerprint || null },
      integratedSource: { fingerprint: b.sourceFingerprint || null, fileCount: b.sourceFileCount || null },
      rebuild: null, recovery: null, checkedAt: new Date().toISOString(),
    };
  };
  const shimFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const raw = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    const method = String(init.method || (input && input.method) || 'GET').toUpperCase();
    let url = null;
    try { url = new URL(raw, location.href); } catch { /* relative junk: let the shim decide */ }
    if (url && url.origin === location.origin) {
      if (url.pathname === '/mobile/source-freshness.json') return jsonResponse(await sourceFreshness());
      if (url.pathname === '/mobile/sw.js') return new Response('// demo: there is no service worker\n', { status: 200, headers: { 'content-type': 'application/javascript' } });
      const hit = streamRoutes.find((r) => r.method === method && r.pattern.test(url.pathname));
      if (hit) {
        let body = init.body;
        if (typeof body === 'string') { try { body = JSON.parse(body); } catch { /* raw */ } }
        demo.log.fetch[`${method} ${url.pathname}`] = (demo.log.fetch[`${method} ${url.pathname}`] || 0) + 1;
        if (method !== 'GET') { demo.log.writes.push({ key: `${method} ${url.pathname}`, at: Date.now() }); }
        const out = hit.handler({ method, url, path: url.pathname, body, init, match: url.pathname.match(hit.pattern) });
        const enc = new TextEncoder();
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const stream = new ReadableStream({
          async start(controller) {
            try {
              if (out && typeof out[Symbol.asyncIterator] === 'function') {
                for await (const piece of out) controller.enqueue(enc.encode(piece));
              } else {
                for (const piece of (out && out.chunks) || []) {
                  controller.enqueue(enc.encode(piece));
                  await sleep((out && out.delayMs) || 0);
                }
              }
            } catch (e) { demo.log.errors.push({ kind: 'stream', msg: String(e && e.message) }); }
            controller.close();
          },
        });
        return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-store' } });
      }
    }
    return shimFetch(input, init);
  };
})();
