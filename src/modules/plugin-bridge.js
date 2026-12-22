// src/modules/plugin-bridge.js
// Orbit host <-> plugin panel postMessage bridge (Prompt #2116).
//
// This is the SECURITY-SENSITIVE reference pattern every future Orbit plugin
// panel inherits. A plugin panel runs inside its own iframe and may need to:
//   - read/write its own vault secrets   (plugin:getSecret / plugin:setSecret)
//   - call one of its own MCP tools      (plugin:callTool)
//   - open a URL in the system browser   (plugin:openExternal)
//   - open one of its own pages in a window (plugin:openWindow, #8050)
//
// The panel asks for these by posting a message to the host window. The host
// fulfils the request and posts a `plugin:response` back.
//
// ── Why event.source identity, NOT event.origin ───────────────────────────
// A panel iframe may be loaded from file:// or run sandboxed. In both cases
// `event.origin` is unreliable — sandboxed iframes report the string 'null',
// and file:// origins are not comparable. The ONLY trustworthy signal is the
// identity of the posting window: `event.source` must be `===` the
// contentWindow of an iframe Orbit itself mounted and registered. Any message
// whose source is not a registered panel window is dropped silently — no
// reply, no side effect.
//
// This file is environment-dual:
//   - In the browser it self-initializes (wires real deps, attaches the
//     window 'message' listener, exposes window.OrbitPluginBridge).
//   - In Node (the bridge test harness) only `createPluginBridge` is imported;
//     the self-init block is skipped because `window` is undefined.

const PLUGIN_PAGE_RE = /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\.html$/;
const WINDOW_DEFAULT = { width: 1280, height: 800 };
const WINDOW_LIMITS = { width: [480, 2400], height: [360, 1600] };

// #8132: only public presentation tokens cross the iframe boundary. Read the
// live Orbit palette, rather than shipping a second dark palette in each plugin.
export const PLUGIN_THEME_TOKENS = Object.freeze([
  'background', 'background-raised', 'surface', 'surface-high', 'surface-low',
  'border', 'border-strong', 'text-high', 'text', 'text-muted-accessible',
  'text-dim', 'amber', 'amber-high', 'green', 'red', 'yellow', 'blue',
].map(name => '--parchment-' + name).concat([
  'background', 'surface', 'surface-container', 'surface-container-high',
  'on-background', 'on-surface', 'on-surface-variant', 'outline',
  'outline-variant', 'primary', 'on-primary', 'error', 'error-container',
  'on-error-container',
].map(name => '--theme-color-' + name)));

export function readHostTheme(hostWindow) {
  const root = hostWindow?.document?.documentElement;
  if (!root || typeof hostWindow.getComputedStyle !== 'function') return null;
  const style = hostWindow.getComputedStyle(root);
  const tokens = {};
  for (const name of PLUGIN_THEME_TOKENS) {
    const value = style.getPropertyValue(name).trim();
    if (value) tokens[name] = value;
  }
  // The host has already resolved "system" into this actual rendered class.
  return { mode: root.classList.contains('dark') ? 'dark' : 'light', tokens };
}

export function observeHostTheme(hostWindow, bridge) {
  const root = hostWindow?.document?.documentElement;
  if (!root) return () => {};
  const refresh = () => bridge.broadcastTheme();
  const observer = typeof hostWindow.MutationObserver === 'function'
    ? new hostWindow.MutationObserver(refresh) : null;
  observer?.observe(root, { attributes: true, attributeFilter: ['class', 'style', 'data-theme-preference'] });
  // The root observer catches Orbit's system resolver. Also refresh after the
  // media event so the rendered palette is read after all host listeners run.
  const media = hostWindow.matchMedia?.('(prefers-color-scheme: dark)');
  const onSystemChange = () => Promise.resolve().then(refresh);
  if (media?.addEventListener) media.addEventListener('change', onSystemChange);
  else media?.addListener?.(onSystemChange);
  return () => {
    observer?.disconnect();
    if (media?.removeEventListener) media.removeEventListener('change', onSystemChange);
    else media?.removeListener?.(onSystemChange);
  };
}

function clampDimension(value, [min, max], fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.min(max, Math.max(min, n)));
}

/**
 * Validate a plugin:openWindow request and build the window URL (#8050).
 * Returns { url, name, features } or { error }.
 *
 * @param {string} pluginId  Identity resolved from event.source — never from the message.
 * @param {object} data      { page, params?, width?, height? }
 */
export function buildPluginWindowRequest(pluginId, data = {}) {
  const page = typeof data.page === 'string' ? data.page.trim() : '';
  if (!page || page.length > 120 || !PLUGIN_PAGE_RE.test(page)) {
    return { error: 'openWindow: page must be a plain .html file inside the plugin folder' };
  }
  const query = new URLSearchParams();
  const params = data.params && typeof data.params === 'object' && !Array.isArray(data.params) ? data.params : {};
  for (const [key, value] of Object.entries(params)) {
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(key)) return { error: 'openWindow: invalid parameter name' };
    if (value === null || value === undefined) continue;
    if (!['string', 'number', 'boolean'].includes(typeof value)) return { error: 'openWindow: parameters must be strings' };
    query.set(key, String(value));
  }
  const search = query.toString();
  if (search.length > 2000) return { error: 'openWindow: parameters too long' };
  const width = clampDimension(data.width, WINDOW_LIMITS.width, WINDOW_DEFAULT.width);
  const height = clampDimension(data.height, WINDOW_LIMITS.height, WINDOW_DEFAULT.height);
  return {
    url: '/plugins/' + encodeURIComponent(String(pluginId)) + '/' + page + (search ? '?' + search : ''),
    // One window per plugin page + parameters: reopening the same sequence
    // focuses its window, a different sequence gets its own.
    name: ('orbit-plugin-' + String(pluginId) + '-' + page + '-' + search).replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 200),
    features: 'width=' + width + ',height=' + height,
  };
}

/**
 * Create a plugin postMessage bridge.
 *
 * @param {object} deps
 * @param {(pluginId:string, key:string) => any}            [deps.getSecret]
 * @param {(pluginId:string, key:string, value:any) => any} [deps.setSecret]
 * @param {(pluginId:string, tool:string, args:object) => any} [deps.callTool]
 * @param {(url:string) => void}                            [deps.openExternal]
 * @param {(url:string, name:string, features:string) => any} [deps.openWindow]
 * @param {() => {mode:string, tokens:object}}              [deps.getTheme]
 * @param {number} [deps.callToolTimeoutMs=5000]  Hard timeout for callTool.
 * @param {(msg:string) => void} [deps.log]
 * @returns {{
 *   handleMessage: (event:MessageEvent) => Promise<void>,
 *   registerPanel: (pluginId:string, contentWindow:Window) => boolean,
 *   unregisterPanel: (pluginId:string) => boolean,
 *   unregisterByWindow: (contentWindow:Window) => void,
 *   registeredCount: () => number,
 *   broadcastTheme: () => void,
 *   callToolTimeoutMs: number,
 * }}
 */
export function createPluginBridge(deps = {}) {
  const getSecret = typeof deps.getSecret === 'function' ? deps.getSecret : null;
  const setSecret = typeof deps.setSecret === 'function' ? deps.setSecret : null;
  const callTool = typeof deps.callTool === 'function' ? deps.callTool : null;
  const openExternal = typeof deps.openExternal === 'function' ? deps.openExternal : null;
  const openWindow = typeof deps.openWindow === 'function' ? deps.openWindow : null;
  const openApolloLive = typeof deps.openApolloLive === 'function' ? deps.openApolloLive : null;
  const getTheme = typeof deps.getTheme === 'function' ? deps.getTheme : null;

  // FAILURE CONDITION guard: callTool MUST be bounded by a timeout. Default 5s.
  const callToolTimeoutMs =
    Number(deps.callToolTimeoutMs) > 0 ? Number(deps.callToolTimeoutMs) : 5000;

  const logFn = typeof deps.log === 'function' ? deps.log : () => {};

  // pluginId -> the iframe's contentWindow. This Map is the allow-list: a
  // message is only honoured when event.source === one of these windows.
  const panels = new Map();

  /** Register a mounted plugin panel iframe's contentWindow. */
  function registerPanel(pluginId, contentWindow) {
    if (!pluginId || !contentWindow) return false;
    panels.set(String(pluginId), contentWindow);
    sendTheme(contentWindow);
    return true;
  }

  /** Remove a plugin's panel registration by id. */
  function unregisterPanel(pluginId) {
    return panels.delete(String(pluginId));
  }

  /** Remove whichever registration points at this contentWindow (iframe unmount). */
  function unregisterByWindow(contentWindow) {
    for (const [id, win] of panels) {
      if (win === contentWindow) panels.delete(id);
    }
  }

  /** Resolve a posting window to the plugin id that owns it, or null. */
  function pluginIdForSource(source) {
    if (!source) return null;
    for (const [id, win] of panels) {
      if (win === source) return id;
    }
    return null;
  }

  function sendTheme(source) {
    if (!getTheme || !source || typeof source.postMessage !== 'function') return;
    try {
      const theme = getTheme();
      if (!theme || !['light', 'dark'].includes(theme.mode)) return;
      source.postMessage({ type: 'orbit:theme', mode: theme.mode, tokens: theme.tokens || {} }, '*');
    } catch (err) {
      logFn('theme sync failed: ' + (err && err.message ? err.message : err));
    }
  }

  function broadcastTheme() {
    for (const source of panels.values()) sendTheme(source);
  }

  /** Post a `plugin:response` back to the panel that made the request. */
  function reply(source, requestId, result, error) {
    if (!source || typeof source.postMessage !== 'function') return;
    try {
      source.postMessage(
        {
          type: 'plugin:response',
          requestId: requestId === undefined ? null : requestId,
          result: error ? null : result === undefined ? null : result,
          error: error ? String(error) : null,
        },
        '*',
      );
    } catch (err) {
      logFn('reply failed: ' + (err && err.message ? err.message : err));
    }
  }

  /** Resolve `promise`, or reject after `ms` — used to bound callTool. */
  function withTimeout(promise, ms, label) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error((label || 'operation') + ' timed out after ' + ms + 'ms'));
      }, ms);
      Promise.resolve(promise).then(
        (value) => { clearTimeout(timer); resolve(value); },
        (err) => { clearTimeout(timer); reject(err); },
      );
    });
  }

  /**
   * Handle one inbound window 'message' event. Never throws — every failure is
   * turned into an error `plugin:response` (except for unregistered sources,
   * which are dropped silently).
   */
  async function handleMessage(event) {
    const source = event && event.source;

    // ── SECURITY GATE ────────────────────────────────────────────────────
    // Identity check against registered panel windows. event.origin is NEVER
    // consulted. An unregistered source gets no reply and triggers no action.
    const pluginId = pluginIdForSource(source);
    if (!pluginId) return;

    const data = event && typeof event.data === 'object' && event.data ? event.data : {};
    const type = data.type;
    const requestId = data.requestId;

    // Presentation request only; it uses the same registered-source gate as
    // privileged plugin requests, including opaque sandbox/file origins.
    if (type === 'orbit:theme-request') return sendTheme(source);

    // Only handle the plugin:* request protocol; ignore everything else
    // (including our own plugin:response echoes).
    if (typeof type !== 'string' || !type.startsWith('plugin:') || type === 'plugin:response') {
      return;
    }

    try {
      switch (type) {
        case 'plugin:getSecret': {
          if (!getSecret) return reply(source, requestId, null, 'getSecret unavailable');
          const value = await getSecret(pluginId, data.key);
          return reply(source, requestId, value, null);
        }

        case 'plugin:setSecret': {
          if (!setSecret) return reply(source, requestId, null, 'setSecret unavailable');
          const ok = await setSecret(pluginId, data.key, data.value);
          return reply(source, requestId, ok === undefined ? true : ok, null);
        }

        case 'plugin:callTool': {
          if (!callTool) return reply(source, requestId, null, 'callTool unavailable');
          const toolName = data.tool || data.name;
          if (!toolName) return reply(source, requestId, null, 'callTool: tool name required');
          try {
            const result = await withTimeout(
              Promise.resolve().then(() => callTool(pluginId, toolName, data.args || {})),
              callToolTimeoutMs,
              'callTool ' + toolName,
            );
            return reply(source, requestId, result, null);
          } catch (err) {
            return reply(source, requestId, null, err && err.message ? err.message : err);
          }
        }

        case 'plugin:apolloLiveStatus': {
          if (pluginId !== 'orbit-apollo-live') return reply(source, requestId, null, 'Apollo Live is first-party only');
          return reply(source, requestId, { available: !!openApolloLive }, null);
        }
        case 'plugin:openApolloLive': {
          if (pluginId !== 'orbit-apollo-live') return reply(source, requestId, null, 'Apollo Live is first-party only');
          if (!openApolloLive) return reply(source, requestId, null, 'Apollo Live unavailable');
          if (typeof data.sessionId !== 'string' || !/^[A-Za-z0-9:_-]{1,200}$/.test(data.sessionId)) return reply(source, requestId, null, 'A valid meeting session is required');
          const result = await openApolloLive({ sessionId: data.sessionId });
          return reply(source, requestId, result, null);
        }

        case 'plugin:openExternal': {
          // Fire-and-forget — no reply by design.
          if (openExternal && typeof data.url === 'string' && data.url) {
            try { openExternal(data.url); }
            catch (err) { logFn('openExternal failed: ' + (err && err.message ? err.message : err)); }
          }
          return;
        }

        case 'plugin:openWindow': {
          // #8050 — a panel may open one of ITS OWN pages (a file inside its
          // plugin folder, served at /plugins/<id>/) in a separate window.
          // The page is a plain relative .html path; the host builds the URL,
          // so a panel can never point a window at another plugin, an Orbit
          // route, or an external site.
          if (!openWindow) return reply(source, requestId, null, 'openWindow unavailable');
          const target = buildPluginWindowRequest(pluginId, data);
          if (target.error) return reply(source, requestId, null, target.error);
          try {
            openWindow(target.url, target.name, target.features);
            return reply(source, requestId, { opened: true, url: target.url }, null);
          } catch (err) {
            return reply(source, requestId, null, err && err.message ? err.message : err);
          }
        }

        default:
          return reply(source, requestId, null, 'Unknown bridge message type: ' + type);
      }
    } catch (err) {
      return reply(source, requestId, null, err && err.message ? err.message : String(err));
    }
  }

  return {
    handleMessage,
    registerPanel,
    unregisterPanel,
    unregisterByWindow,
    registeredCount: () => panels.size,
    broadcastTheme,
    callToolTimeoutMs,
  };
}

// ── Browser self-initialization ──────────────────────────────────────────────
// Skipped entirely under Node (the test harness), where `window` is undefined.
if (typeof window !== 'undefined') {
  // getSecret/setSecret round-trip through Orbit's localhost-gated vault routes.
  // Plugin secrets are namespaced exactly as the plugin loader stores them:
  // service name = `${pluginId}.${key}`.
  async function hostGetSecret(pluginId, key) {
    const service = encodeURIComponent(pluginId + '.' + key);
    const res = await fetch('/vault/' + service);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error('vault read failed (HTTP ' + res.status + ')');
    const body = await res.json().catch(() => ({}));
    return body && 'key' in body ? body.key : null;
  }

  async function hostSetSecret(pluginId, key, value) {
    const service = encodeURIComponent(pluginId + '.' + key);
    const res = await fetch('/vault/' + service, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: value, label: pluginId + ' — ' + key }),
    });
    if (!res.ok) throw new Error('vault write failed (HTTP ' + res.status + ')');
    return true;
  }

  // callTool is intentionally scoped: it hits the per-plugin call-tool route,
  // which only dispatches tools the plugin itself declared. A panel can never
  // reach an arbitrary Orbit MCP tool through the bridge.
  async function hostCallTool(pluginId, tool, args) {
    const res = await fetch('/api/plugins/' + encodeURIComponent(pluginId) + '/call-tool', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool, args: args || {} }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((body && body.error) || 'callTool failed (HTTP ' + res.status + ')');
    return body && 'result' in body ? body.result : body;
  }

  function hostOpenExternal(url) {
    if (window.orbit && window.orbit.shell && window.orbit.shell.openExternal) {
      window.orbit.shell.openExternal(url);
    } else if (window.orbit && window.orbit.openExternal) {
      window.orbit.openExternal(url);
    } else {
      window.open(url, '_blank');
    }
  }

  // #8050 — the same pop-out mechanism the run diary uses: window.open on an
  // Orbit same-origin page, which Electron turns into its own window.
  function hostOpenWindow(url, name, features) {
    const win = window.open(url, name, features);
    try { if (win && typeof win.focus === 'function') win.focus(); } catch { /* ignore */ }
    return !!win;
  }

  const _bridge = createPluginBridge({
    getSecret: hostGetSecret,
    setSecret: hostSetSecret,
    callTool: hostCallTool,
    openExternal: hostOpenExternal,
    openWindow: hostOpenWindow,
    openApolloLive: typeof window.orbit?.apolloLive?.open === 'function' ? payload => { if (typeof window.ApolloLiveHost?.open !== 'function') throw new Error('Apollo Live unavailable'); return window.ApolloLiveHost.open(payload); } : null,
    getTheme: () => readHostTheme(window),
    callToolTimeoutMs: 5000,
    log: (m) => { try { console.warn('[plugin-bridge] ' + m); } catch { /* ignore */ } },
  });

  observeHostTheme(window, _bridge);

  window.addEventListener('message', (event) => {
    // handleMessage never throws, but guard anyway so a stray listener error
    // can never bubble out of the global message handler.
    Promise.resolve(_bridge.handleMessage(event)).catch(() => {});
  });

  // Public surface for the plugin tray (Prompt 5b) to register/unregister
  // panel iframes as they mount and unmount.
  window.OrbitPluginBridge = {
    registerPanel: _bridge.registerPanel,
    unregisterPanel: _bridge.unregisterPanel,
    unregisterByWindow: _bridge.unregisterByWindow,
    registeredCount: _bridge.registeredCount,
  };
}

export default createPluginBridge;
