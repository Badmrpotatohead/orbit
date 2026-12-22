// Orbit demo mode — runtime core.
//
// Loaded as the FIRST script in dashboard.html (see demo/runtime/manifest.json).
// It replaces fetch, EventSource, WebSocket and sendBeacon so the real dashboard
// runs against in-page data only. Nothing leaves the page except same-origin
// static assets and the public CDNs the dashboard already loads.
//
// Every other runtime file extends this through window.__demo:
//   __demo.fixtures["GET /path"] = value | (ctx) => value   exact-path replies
//   __demo.route(method, /regex/, (ctx) => value)            pattern replies
//   __demo.sse.emit(payload)                                 push one /events/stream message
//   __demo.ws.handle((url) => bool, (socket) => {})          own a WebSocket
//   __demo.onWrite((ctx) => {})                              observe simulated writes
//   __demo.state                                             shared in-memory scenario state
//
// ctx = { method, url: URL, path, key, init, body (parsed JSON or raw string) }.
// A handler may return { __status, __body } to control the HTTP status.
(() => {
  'use strict';

  // The dashboard fixes mobile vs desktop layout on first load. The demo is a
  // desktop showcase, so pin it before mobile-shell.js reads the key.
  try { sessionStorage.setItem('orbit-layout-mode', 'desktop'); } catch { /* storage blocked */ }

  // Hash flags are resolved before any dashboard script or density preference is read.
  const hash = new URLSearchParams(location.hash.replace(/^#/, ''));
  const query = new URLSearchParams(location.search);
  const embedded = hash.get('embed') === '1' || window.parent !== window;
  const scene = hash.get('scene') || query.get('scene') || (embedded ? 'landing' : 'overview');
  const requestedUi = hash.get('ui');
  const uiMode = ['basic', 'advanced'].includes(requestedUi) ? requestedUi
    : (query.get('mode') === 'basic' || scene === 'landing' ? 'basic' : 'advanced');
  try {
    localStorage.setItem('orbit_pipeline_density', uiMode);
    if (scene === 'landing') localStorage.setItem('orbit-sidebar-collapsed', '1');
  } catch { /* storage blocked; settings and the scene also apply these values */ }
  if (uiMode === 'basic') {
    const style = document.createElement('style');
    // While settings are still loading, suppress Advanced-only affordances. Once applyUiMode
    // sets the body's mode, the dashboard owns their visibility (including later user switches).
    style.textContent = 'body:not([data-ui-mode]) :is(#nav-audits,#nav-sandbox-sessions,#nav-memtrace,#nav-global-browser,#nav-quota,#nav-mobile-setup,#daily-sum-pill-btn,#rp-btn-github-issues,#rp-btn-cli,#rp-btn-filebrowser,#rp-btn-locks,#rp-btn-qa,#rp-btn-timeline,#rp-btn-captures,#rp-btn-tasks,#rp-btn-discord,#rp-btn-bridge,#rp-chains-btn){display:none!important}';
    document.head.appendChild(style);
  }

  const log = { fetch: {}, sse: {}, ws: {}, beacon: {}, external: {}, writes: [], errors: [] };
  const bump = (bucket, k) => { bucket[k] = (bucket[k] || 0) + 1; };
  const ASSET = /^\/(modules|vendor|icons|assets|ui|utils|demo-runtime)\/|\.(css|cjs|js|png|svg|woff2?|ttf|jpg|jpeg|webp|gif|ico|mp3|json)$/;
  const CDN = /(^|\.)(jsdelivr\.net|cloudflare\.com|unpkg\.com|googleapis\.com|gstatic\.com)$/;

  // Collapse ids so fixtures can be keyed by route shape: /queue/acme/9001/content → /queue/acme/:id/content
  const normPath = (p) => p.replace(/\/[0-9a-f]{8,}(?:-[0-9a-f]{4,})*(?=\/|$)|\/\d+(?=\/|$)/gi, '/:id');

  const demo = (window.__demo = {
    version: 1,
    options: { embedded, scene, uiMode },
    log,
    state: {},
    fixtures: {},
    // Scene registry, filled by any runtime file: scenes[name] = { title, run }.
    // Defined here so load order never matters; never reassign it.
    scenes: {},
    _routes: [],
    _writeListeners: [],
    route(method, pattern, handler) { this._routes.push({ method: method.toUpperCase(), pattern, handler }); },
    onWrite(fn) { this._writeListeners.push(fn); },
    sse: null,
    ws: null,
    summary() {
      return {
        fetchRoutes: Object.keys(log.fetch).length,
        fetchCalls: Object.values(log.fetch).reduce((a, b) => a + b, 0),
        sse: log.sse, ws: log.ws, external: log.external, writes: log.writes.length,
        errorCount: log.errors.length,
      };
    },
  });

  function resolve(ctx) {
    const exact = demo.fixtures[ctx.key] ?? demo.fixtures[`${ctx.method} ${normPath(ctx.path)}`];
    if (exact !== undefined) return typeof exact === 'function' ? exact(ctx) : exact;
    for (const r of demo._routes) {
      if (r.method !== ctx.method && r.method !== '*') continue;
      const m = ctx.path.match(r.pattern);
      if (m) return r.handler({ ...ctx, match: m });
    }
    return undefined;
  }

  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const raw = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    const method = String(init.method || (input && input.method) || 'GET').toUpperCase();
    let url;
    // Relative URLs resolve against the document base, as the real fetch does
    // (a <base href> page served without its trailing slash depends on it).
    try { url = new URL(raw, document.baseURI); } catch { url = null; }
    if (url && url.origin === location.origin && ASSET.test(url.pathname)) return realFetch(input, init);
    if (url && url.origin !== location.origin && CDN.test(url.hostname)) return realFetch(input, init);
    const path = url ? url.pathname : String(raw);
    const external = url && url.origin !== location.origin;
    const key = `${method} ${external ? url.origin : ''}${path}`;
    if (external) bump(log.external, key);
    bump(log.fetch, `${method} ${normPath(path)}`);

    let body = init.body;
    if (typeof body === 'string') { try { body = JSON.parse(body); } catch { /* keep raw */ } }
    const ctx = { method, url, path, key, init, body };

    let out;
    try { out = resolve(ctx); } catch (e) { log.errors.push({ kind: 'fixture', key, msg: String(e && e.message) }); }
    if (out && typeof out.then === 'function') out = await out;
    if (method !== 'GET' && method !== 'HEAD') {
      log.writes.push({ key, at: Date.now() });
      for (const fn of demo._writeListeners) { try { fn(ctx, out); } catch { /* listener bug must not break the page */ } }
    }
    let status = 200;
    if (out && typeof out === 'object' && '__status' in out) { status = out.__status; out = out.__body; }
    if (out === undefined) out = method === 'GET' ? {} : { ok: true, demo: true };
    const text = typeof out === 'string' ? out : JSON.stringify(out);
    return new Response(text, { status, headers: { 'content-type': typeof out === 'string' ? 'text/plain' : 'application/json' } });
  };

  navigator.sendBeacon = (u) => { try { bump(log.beacon, new URL(u, document.baseURI).pathname); } catch { /* ignore */ } return true; };

  // ── EventSource ────────────────────────────────────────────────────────
  const openSources = new Set();
  let seq = 1000;
  class DemoEventSource extends EventTarget {
    constructor(u) {
      super();
      this.url = String(u);
      this.readyState = 0;
      this.withCredentials = false;
      this.onopen = this.onmessage = this.onerror = null;
      try { bump(log.sse, new URL(this.url, document.baseURI).pathname); } catch { bump(log.sse, this.url); }
      openSources.add(this);
      setTimeout(() => {
        if (this.readyState === 2) return;
        this.readyState = 1;
        const ev = new Event('open');
        this.dispatchEvent(ev);
        if (this.onopen) this.onopen(ev);
      }, 30);
    }
    close() { this.readyState = 2; openSources.delete(this); }
  }
  DemoEventSource.CONNECTING = 0; DemoEventSource.OPEN = 1; DemoEventSource.CLOSED = 2;
  window.EventSource = DemoEventSource;

  demo.sse = {
    // Push one message to every open source whose URL contains `match`
    // (default: the dashboard's global /events/stream). A numeric `seq` is
    // stamped because sse-router drops messages with seq <= the last seen.
    emit(payload, { match = '/events/stream', event = 'message' } = {}) {
      const data = typeof payload === 'string' ? payload : JSON.stringify({ seq: ++seq, ...payload });
      for (const es of openSources) {
        if (es.readyState !== 1 || !es.url.includes(match)) continue;
        const ev = new MessageEvent(event, { data });
        es.dispatchEvent(ev);
        if (event === 'message' && es.onmessage) es.onmessage(ev);
      }
    },
    openUrls() { return [...openSources].map((s) => s.url); },
  };

  // ── WebSocket ──────────────────────────────────────────────────────────
  const wsHandlers = [];
  class DemoWebSocket extends EventTarget {
    constructor(u) {
      super();
      this.url = String(u);
      this.readyState = 0;
      this.binaryType = 'blob';
      this.bufferedAmount = 0;
      this.protocol = '';
      this.extensions = '';
      this.onopen = this.onmessage = this.onerror = this.onclose = null;
      this._clientListeners = [];
      try { bump(log.ws, new URL(this.url, document.baseURI).pathname); } catch { bump(log.ws, this.url); }
      setTimeout(() => {
        if (this.readyState === 3) return;
        this.readyState = 1;
        const ev = new Event('open');
        this.dispatchEvent(ev);
        if (this.onopen) this.onopen(ev);
        const h = wsHandlers.find((x) => { try { return x.matches(this.url); } catch { return false; } });
        if (h) { try { h.attach(this); } catch (e) { log.errors.push({ kind: 'ws-handler', msg: String(e && e.message) }); } }
      }, 30);
    }
    // Server → page. Objects are JSON-encoded.
    serverSend(frame) {
      if (this.readyState !== 1) return;
      const data = typeof frame === 'string' ? frame : JSON.stringify(frame);
      const ev = new MessageEvent('message', { data });
      this.dispatchEvent(ev);
      if (this.onmessage) this.onmessage(ev);
    }
    // Page → server, observed by the owning handler.
    onClientMessage(fn) { this._clientListeners.push(fn); }
    send(data) { for (const fn of this._clientListeners) { try { fn(data); } catch { /* ignore */ } } }
    close(code = 1000) {
      if (this.readyState === 3) return;
      this.readyState = 3;
      const ev = new CloseEvent('close', { code, wasClean: true });
      this.dispatchEvent(ev);
      if (this.onclose) this.onclose(ev);
    }
  }
  DemoWebSocket.CONNECTING = 0; DemoWebSocket.OPEN = 1; DemoWebSocket.CLOSING = 2; DemoWebSocket.CLOSED = 3;
  window.WebSocket = DemoWebSocket;

  demo.ws = {
    handle(matches, attach) { wsHandlers.push({ matches, attach }); },
  };

  window.addEventListener('error', (e) => {
    log.errors.push({ kind: 'error', msg: String(e.message), at: `${String(e.filename || '').split('/').pop()}:${e.lineno}` });
  });
  window.addEventListener('unhandledrejection', (e) => {
    const r = e.reason;
    log.errors.push({ kind: 'rejection', msg: String((r && (r.stack || r.message)) || r).split('\n').slice(0, 2).join(' | ') });
  });
})();
