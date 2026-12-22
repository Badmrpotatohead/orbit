// src/modules/quota-dismissals.js
// #7592 — renderer half of the ONE persisted quota-warning dismissal record.
// No import/export — loaded via <script src> for global-scope sharing.
//
// The server owns the file (~/.orbit/quota-alert-dismissals.json) and exposes it
// at /api/devtools/quota/dismissals. This module keeps a mirror of that record
// so a surface can ask "was this window dismissed?" synchronously, and it is the
// ONLY writer the surfaces use, so a dismissal recorded from the alert popup
// silences the auth-down card, the Gemini banner and the rate-limit toast too.
//
// The mirror is deliberately rebuildable: `prime()` replaces it wholesale from
// server data, and a fresh page starts empty and loads it before any surface is
// allowed to paint. Nothing here is a dismissal of record — a failed POST leaves
// the cache untouched so the warning returns instead of pretending to stick.
(function installOrbitQuotaDismissals(global) {
  const ENDPOINT = '/api/devtools/quota/dismissals';
  // Localhost fetch; 6s is the same budget the dashboard gives other advisory
  // reads. A timeout degrades to "show the warning" (never to a silent hole).
  const LOAD_TIMEOUT_MS = 6000;

  const PROVIDERS = ['all_usage', 'agy', 'claude', 'codex', 'gemini', 'grok'];
  const LIMIT_TYPES = ['fiveHour', 'sevenDay', 'weekly', 'fable', 'usage', 'remaining', 'daily', 'rateLimit', 'authDown'];
  const WINDOW_KINDS = ['resets', 'period'];
  const MIN_WINDOW_MS = Date.UTC(2000, 0, 1);
  const MAX_WINDOW_MS = Date.UTC(2100, 0, 1);

  const cache = new Map();
  let loaded = false;
  let loadPromise = null;
  let lastError = null;

  function _inRange(ms) {
    return Number.isFinite(ms) && ms >= MIN_WINDOW_MS && ms <= MAX_WINDOW_MS;
  }

  function toMs(value) {
    if (value == null) return null;
    if (value instanceof Date) {
      const ms = value.getTime();
      return _inRange(ms) ? ms : null;
    }
    if (typeof value === 'number') {
      if (!Number.isFinite(value) || value <= 0) return null;
      const ms = value > 1e11 ? value : value * 1000;
      return _inRange(ms) ? Math.round(ms) : null;
    }
    if (typeof value === 'string') {
      const text = value.trim();
      if (!text) return null;
      if (/^\d+(?:\.\d+)?$/.test(text)) return toMs(Number(text));
      const ms = new Date(text).getTime();
      return _inRange(ms) ? ms : null;
    }
    return null;
  }

  function parseWindowKey(windowKey) {
    if (typeof windowKey !== 'string') return null;
    const text = windowKey.trim();
    const match = /^(resets|period):(\d{1,15})$/.exec(text);
    if (!match) return null;
    const atMs = Number(match[2]);
    if (!_inRange(atMs)) return null;
    return { kind: match[1], atMs };
  }

  function windowKeyFromReset(value) {
    const ms = toMs(value);
    return ms === null ? null : `resets:${ms}`;
  }

  function windowKeyFromPeriodStart(value) {
    const ms = toMs(value);
    return ms === null ? null : `period:${ms}`;
  }

  function _normalizeProvider(provider) {
    const text = typeof provider === 'string' ? provider.trim().toLowerCase() : '';
    return PROVIDERS.includes(text) ? text : null;
  }

  function _normalizeLimitType(limitType) {
    const text = typeof limitType === 'string' ? limitType.trim() : '';
    return LIMIT_TYPES.includes(text) ? text : null;
  }

  function buildKey(descriptor) {
    const provider = _normalizeProvider(descriptor?.provider);
    const limitType = _normalizeLimitType(descriptor?.limitType);
    const window = parseWindowKey(descriptor?.windowKey);
    if (!provider || !limitType || !window) return null;
    return `${provider}|${limitType}|${window.kind}:${window.atMs}`;
  }

  function prime(records) {
    cache.clear();
    for (const entry of Array.isArray(records) ? records : []) {
      const key = buildKey(entry);
      if (!key) continue;
      cache.set(key, {
        key,
        provider: String(entry.provider).toLowerCase(),
        limitType: String(entry.limitType),
        windowKey: entry.windowKey,
        dismissedAt: entry.dismissedAt || null,
        surface: entry.surface || null,
      });
    }
    loaded = true;
    return cache.size;
  }

  function isDismissed(descriptor) {
    const key = buildKey(descriptor);
    return key ? cache.has(key) : false;
  }

  function snapshot() {
    return Array.from(cache.values());
  }

  function _fetchJson(url, options) {
    const controller = typeof AbortController === 'function' ? new AbortController() : null;
    const timer = controller
      ? setTimeout(() => { try { controller.abort(); } catch { /* ignore */ } }, LOAD_TIMEOUT_MS)
      : null;
    const init = { ...(options || {}) };
    if (controller) init.signal = controller.signal;
    return fetch(url, init).finally(() => { if (timer) clearTimeout(timer); });
  }

  async function refresh() {
    if (loadPromise) return loadPromise;
    loadPromise = (async () => {
      try {
        const res = await _fetchJson(ENDPOINT, { cache: 'no-store' });
        if (!res.ok) throw new Error(`dismissals request failed (${res.status})`);
        const data = await res.json();
        lastError = null;
        return prime(data?.dismissals);
      } catch (err) {
        lastError = err?.message || String(err);
        // Keep whatever was primed before; a failed refresh must not turn a
        // dismissed window back into a live warning.
        loaded = loaded || cache.size > 0;
        return cache.size;
      } finally {
        loadPromise = null;
      }
    })();
    return loadPromise;
  }

  function isLoaded() {
    return loaded;
  }

  // Surfaces call this before painting. Resolves true when the mirror is usable.
  function ensureLoaded() {
    if (loaded) return Promise.resolve(true);
    return refresh().then(() => true);
  }

  async function record(descriptor, surface) {
    const key = buildKey(descriptor);
    if (!key) return { ok: false, error: 'invalid dismissal' };
    try {
      const res = await _fetchJson(ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: descriptor.provider,
          limitType: descriptor.limitType,
          windowKey: descriptor.windowKey,
          surface: surface || null,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.ok === false) {
        return { ok: false, error: data?.error || `dismissal rejected (${res.status})` };
      }
      cache.set(key, {
        key,
        provider: String(descriptor.provider).toLowerCase(),
        limitType: String(descriptor.limitType),
        windowKey: descriptor.windowKey,
        dismissedAt: data?.dismissal?.dismissedAt || new Date().toISOString(),
        surface: data?.dismissal?.surface || surface || null,
      });
      loaded = true;
      lastError = null;
      return { ok: true, key };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  function lastErrorText() {
    return lastError;
  }

  global.OrbitQuotaDismissals = {
    ENDPOINT,
    PROVIDERS,
    LIMIT_TYPES,
    toMs,
    parseWindowKey,
    windowKeyFromReset,
    windowKeyFromPeriodStart,
    buildKey,
    prime,
    snapshot,
    isDismissed,
    isLoaded,
    ensureLoaded,
    refresh,
    record,
    lastErrorText,
  };
}(typeof window !== 'undefined' ? window : globalThis));
