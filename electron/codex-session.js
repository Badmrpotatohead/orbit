// Orbit — ChatGPT session capture + usage polling (#3077)
//
// Architecture mirrors electron/claude-session.js.
// Captures a chatgpt.com browser session in an isolated, persistent partition
// ('persist:chatgpt') and polls the wham/usage endpoint through that session
// using net.request. Because the request is bound to the live cookie jar,
// Chromium sends session cookies automatically — no static value replay.

import { BrowserWindow, session, net } from 'electron';
import { resolveOrbitPort } from '../src/orbit-port.js';
import {
  formatCodexLoginNavigationForLog,
  isAllowedCodexLoginNavigation,
} from './codex-session-security.js';

const PARTITION = 'persist:chatgpt';
const CHATGPT_BASE = 'https://chatgpt.com';
const WHAM_PATH = '/backend-api/wham/usage';
// #3227: kill switch — automated polling of wham/usage triggered an OpenAI account
// ban. Every entry point that would issue a request to that endpoint checks this
// flag first and returns inert. Set to false to re-enable if a sanctioned path exists.
const CODEX_QUOTA_DISABLED = true;

const POLL_INTERVAL_MS = 5 * 60 * 1000;    // 5 min when healthy
const REQUEST_TIMEOUT_MS = 15_000;
const BACKOFF_START_MS = 60_000;            // 1m → 2m → 4m → max 30m
const MAX_BACKOFF_MS = 30 * 60 * 1000;
const DESKTOP_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const LOGIN_REDIRECT_LOOP_WINDOW_MS = 2000;
const LOGIN_REDIRECT_LOOP_MAX = 10;

let _getServerPort = () => resolveOrbitPort();
let _log = () => {};
let _pollTimer = null;
let _loginWindow = null;
let _backoffMs = BACKOFF_START_MS;
let _shapeLogged = false;

function _freshState() {
  return {
    connected: false,
    needsReconnect: false,
    fiveHour: null,
    weekly: null,
    lastUpdated: null,
    error: null,
  };
}
let _state = _freshState();

export function initCodexSession({ getServerPort, log } = {}) {
  if (typeof getServerPort === 'function') _getServerPort = getServerPort;
  if (typeof log === 'function') _log = log;
}

export function getState() {
  if (CODEX_QUOTA_DISABLED) {
    return { connected: false, disabled: true, needsReconnect: false, fiveHour: null, weekly: null, lastUpdated: null, error: 'disabled', note: 'Codex usage disabled — view with `codex /status`' };
  }
  return { ...JSON.parse(JSON.stringify(_state)) };
}

function _ses() {
  const ses = session.fromPartition(PARTITION);
  try { ses.setUserAgent(DESKTOP_UA); } catch { /* best effort */ }
  return ses;
}

// GET against chatgpt.com bound to the persistent partition session.
// useSessionCookies makes Chromium send the live jar automatically.
function _sessionGet(path) {
  return new Promise((resolve) => {
    let req;
    try {
      req = net.request({ url: `${CHATGPT_BASE}${path}`, session: _ses(), useSessionCookies: true, method: 'GET' });
    } catch (err) {
      return resolve({ status: 0, json: null, raw: '', error: err.message });
    }
    req.setHeader('Accept', 'application/json');
    req.setHeader('User-Agent', DESKTOP_UA);
    let body = '';
    let settled = false;
    const done = (out) => { if (settled) return; settled = true; clearTimeout(timer); resolve(out); };
    const timer = setTimeout(() => {
      try { req.abort(); } catch { /* ignore */ }
      done({ status: 0, json: null, raw: '', error: 'timeout' });
    }, REQUEST_TIMEOUT_MS);
    req.on('response', (resp) => {
      resp.on('data', (chunk) => { body += chunk.toString('utf8'); });
      resp.on('end', () => {
        let json = null;
        try { json = JSON.parse(body); } catch { /* non-JSON (challenge HTML, etc.) */ }
        done({ status: resp.statusCode, json, raw: body });
      });
      resp.on('error', (err) => done({ status: resp.statusCode || 0, json: null, raw: body, error: err.message }));
    });
    req.on('error', (err) => done({ status: 0, json: null, raw: '', error: err.message }));
    req.end();
  });
}

async function _getSessionCookie() {
  try {
    const ses = _ses();
    // ChatGPT Next.js auth token is the primary login indicator
    let cookies = await ses.cookies.get({ url: CHATGPT_BASE, name: '__Secure-next-auth.session-token' });
    if (!cookies?.length) {
      // Fallback: any chatgpt.com cookie means the browser has visited and may be logged in
      cookies = await ses.cookies.get({ domain: 'chatgpt.com' });
    }
    if (!cookies?.length) {
      // Fallback for OpenAI's auth redirect domain only; do not read the openai.com apex jar.
      cookies = await ses.cookies.get({ domain: '.auth.openai.com' });
    }
    return cookies?.length ? cookies[0] : null;
  } catch { return null; }
}

// ── Normalize wham/usage response ─────────────────────────────────────────────
function _pct(numerator, denominator) {
  if (typeof numerator !== 'number' || typeof denominator !== 'number' || denominator <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((numerator / denominator) * 100)));
}

function _epochSec(v) {
  if (!v) return null;
  const ms = typeof v === 'number' ? (v > 1e12 ? v : v * 1000) : new Date(v).getTime();
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function _normalizeWindow(pw) {
  if (!pw || typeof pw !== 'object') return null;
  const used = pw.token_usage ?? pw.wham_token_usage ?? null;
  const limit = pw.token_limit ?? pw.wham_token_daily ?? pw.wham_token_5h ?? null;
  const usedPct = (used !== null && limit !== null) ? _pct(used, limit) : null;
  const resetsAt = _epochSec(pw.reset_at ?? pw.wham_token_reset_time ?? pw.resets_at ?? pw.reset_time);
  if (usedPct === null && resetsAt === null) return null;
  return { usedPct, resetsAt };
}

function _normalizeUsage(json) {
  if (!json || typeof json !== 'object') return null;

  // Shape 1: rate_limit.primary_window / secondary_window (ChatGPT Teams / Pro)
  const rl = json.rate_limit;
  if (rl && typeof rl === 'object') {
    const fiveHour = _normalizeWindow(rl.primary_window);
    const weekly   = _normalizeWindow(rl.secondary_window);
    if (fiveHour || weekly) return { fiveHour, weekly };
  }

  // Shape 2: additional_rate_limits[] — prefer a non-spark flagship model entry
  const arl = json.additional_rate_limits;
  if (Array.isArray(arl) && arl.length) {
    const priority = ['gpt-5.5', 'gpt-5.4-mini', 'gpt-5'];
    const entries = arl.filter(e => e?.model && !/spark/i.test(e.model));
    const match = priority.reduce((m, model) => m || entries.find(e => String(e.model).toLowerCase() === model), null) || entries[0];
    if (match?.rate_limit) {
      const fiveHour = _normalizeWindow(match.rate_limit.primary_window);
      const weekly   = _normalizeWindow(match.rate_limit.secondary_window);
      if (fiveHour || weekly) return { fiveHour, weekly };
    }
  }

  // Shape 3: wham_usage / usage flat object (older format)
  const u = json.wham_usage || json.usage || json;
  let fiveHourUsedPct = null, fiveHourResetsAt = null;
  let weeklyUsedPct = null,   weeklyResetsAt   = null;

  if (typeof u.wham_token_usage_5h === 'number' && typeof u.wham_token_5h === 'number' && u.wham_token_5h > 0) {
    fiveHourUsedPct = _pct(u.wham_token_usage_5h, u.wham_token_5h);
    fiveHourResetsAt = _epochSec(u.wham_token_reset_time_5h || u.five_hour_reset_at);
  }
  if (typeof u.wham_token_usage === 'number' && typeof u.wham_token_daily === 'number' && u.wham_token_daily > 0) {
    weeklyUsedPct = _pct(u.wham_token_usage, u.wham_token_daily);
    weeklyResetsAt = _epochSec(u.wham_token_reset_time || u.reset_at);
  }

  if (fiveHourUsedPct === null && weeklyUsedPct === null) return null;

  return {
    fiveHour: fiveHourUsedPct !== null ? { usedPct: fiveHourUsedPct, resetsAt: fiveHourResetsAt } : null,
    weekly:   weeklyUsedPct   !== null ? { usedPct: weeklyUsedPct,   resetsAt: weeklyResetsAt   } : null,
  };
}

// ── Push normalized state to the server child ─────────────────────────────────
async function _push() {
  const port = _getServerPort();
  const payload = {
    connected:     _state.connected,
    needsReconnect: _state.needsReconnect,
    fiveHour:      _state.fiveHour,
    weekly:        _state.weekly,
    lastUpdated:   _state.lastUpdated,
    error:         _state.error,
  };
  try {
    await fetch(`http://127.0.0.1:${port}/api/devtools/quota/codex-session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch (err) {
    _log(`[codex-session] push to server failed: ${err.message}`);
  }
}

// ── Single poll cycle ─────────────────────────────────────────────────────────
async function _pollOnce() {
  if (CODEX_QUOTA_DISABLED) return 'disabled';
  const cookie = await _getSessionCookie();
  if (!cookie) {
    _state.connected = false;
    _state.error = 'no_session';
    await _push();
    return 'no_session';
  }

  const res = await _sessionGet(WHAM_PATH);

  if (res.status === 401 || res.status === 403) {
    _state.connected = false;
    _state.needsReconnect = true;
    _state.error = `auth HTTP ${res.status}`;
    _log(`[codex-session] ${WHAM_PATH} → HTTP ${res.status} — session expired, reconnect required`);
    await _push();
    return 'auth_failed';
  }

  if (res.status !== 200) {
    _state.error = res.error ? `${res.error}` : `HTTP ${res.status}`;
    _log(`[codex-session] ${WHAM_PATH} → ${_state.error} — backoff ${_backoffMs / 1000}s`);
    await _push();
    return 'unavailable';
  }

  const norm = _normalizeUsage(res.json);
  if (!norm) {
    if (!_shapeLogged) {
      _shapeLogged = true;
      _log(`[codex-session] quota data malformed: keys=${Object.keys(res.json || {}).join(',')} sample=${(res.raw || '').slice(0, 400)}`);
    }
    // Silence the drawer update — don't overwrite existing state, don't crash.
    await _push();
    return 'malformed';
  }

  if (!_shapeLogged) {
    _shapeLogged = true;
    _log(`[codex-session] wham/usage ok — fiveHour=${norm.fiveHour?.usedPct ?? 'n/a'}% weekly=${norm.weekly?.usedPct ?? 'n/a'}%`);
  }

  _state.connected = true;
  _state.needsReconnect = false;
  _state.error = null;
  _state.fiveHour = norm.fiveHour;
  _state.weekly = norm.weekly;
  _state.lastUpdated = Date.now();
  _backoffMs = BACKOFF_START_MS; // reset on success
  await _push();
  return 'ok';
}

function _scheduleNext(delayMs = POLL_INTERVAL_MS) {
  if (_pollTimer) clearTimeout(_pollTimer);
  _pollTimer = setTimeout(async () => {
    _pollTimer = null;
    let result;
    try { result = await _pollOnce(); } catch (err) {
      _log(`[codex-session] poll error: ${err.message}`);
      result = 'error';
    }
    // Exponential backoff on non-200; healthy polls use POLL_INTERVAL_MS
    if (result === 'unavailable' || result === 'error') {
      _scheduleNext(_backoffMs);
      _backoffMs = Math.min(_backoffMs * 2, MAX_BACKOFF_MS);
    } else {
      _backoffMs = BACKOFF_START_MS;
      _scheduleNext();
    }
  }, delayMs);
}

function _startPolling() {
  if (CODEX_QUOTA_DISABLED) return;
  _stopPolling();
  _scheduleNext(0);
}

function _stopPolling() {
  if (_pollTimer) { clearTimeout(_pollTimer); _pollTimer = null; }
}

// On app startup: if the persistent jar already holds a session cookie, resume.
export async function resumeIfLoggedIn() {
  if (CODEX_QUOTA_DISABLED) { _log('[codex-session] disabled — Codex usage polling is off (OpenAI ToS)'); return false; }
  try {
    const cookie = await _getSessionCookie();
    if (!cookie) return false;
    _log('[codex-session] resuming — session cookie present in persistent partition');
    _startPolling();
    return true;
  } catch (err) {
    _log(`[codex-session] resume error: ${err.message}`);
    return false;
  }
}

// Force an immediate poll (drawer refresh / retry button).
export async function refreshNow() {
  if (CODEX_QUOTA_DISABLED) return { ...getState(), result: 'disabled' };
  _stopPolling();
  let result = 'error';
  try { result = await _pollOnce(); } catch (err) { _log(`[codex-session] refresh error: ${err.message}`); }
  if (result !== 'no_session') _scheduleNext();
  return { ...getState(), result };
}

// Clear cookies and reset state (user disconnects).
export async function disconnect() {
  _stopPolling();
  try {
    await _ses().clearStorageData({ storages: ['cookies', 'cachestorage', 'localstorage'] });
  } catch { /* ignore */ }
  _state = _freshState();
  _shapeLogged = false;
  _backoffMs = BACKOFF_START_MS;
  await _push();
  return { ok: true };
}

// Banner injected into the login window to communicate Orbit's intent.
function _bannerInjector() {
  try {
    const doc = globalThis.document;
    if (!doc || doc.getElementById('__orbit_codex_banner__')) return;
    var b = doc.createElement('div');
    b.id = '__orbit_codex_banner__';
    b.textContent = 'Sign in to chatgpt.com — Orbit reads your usage, nothing else.';
    b.style.cssText = 'position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#0a2540;color:#e8f0fe;font:600 12px/1.4 -apple-system,Segoe UI,sans-serif;padding:8px 14px;text-align:center;box-shadow:0 1px 6px rgba(0,0,0,0.25)';
    (doc.body || doc.documentElement).appendChild(b);
    try {
      var target = doc.body || doc.documentElement;
      target.style.paddingTop = (parseInt(target.style.paddingTop || '0') + b.offsetHeight) + 'px';
    } catch { /* non-fatal */ }
  } catch { /* non-fatal */ }
}

// Open the interactive sign-in window. Resolves once the login-completion test
// passes (polling starts and window closes), or with an error if abandoned.
export async function connect() {
  if (CODEX_QUOTA_DISABLED) { _log('[codex-session] disabled — Codex usage polling is off (OpenAI ToS)'); return { ok: false, disabled: true, error: 'disabled' }; }
  if (_loginWindow && !_loginWindow.isDestroyed()) {
    _loginWindow.focus();
    return { ok: false, error: 'already_open' };
  }

  _ses(); // prime UA on the partition before the window loads

  const winObj = new BrowserWindow({
    width: 480,
    height: 760,
    title: 'Sign in to chatgpt.com — Orbit reads your usage, nothing else.',
    autoHideMenuBar: true,
    backgroundColor: '#ffffff',
    webPreferences: {
      partition: PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  _loginWindow = winObj;
  try { winObj.webContents.setUserAgent(DESKTOP_UA); } catch { /* best effort */ }

  const injectBanner = () => {
    try {
      winObj.webContents.executeJavaScript(`(${_bannerInjector.toString()})();`, true).catch(() => {});
    } catch { /* ignore */ }
  };
  winObj.webContents.on('did-finish-load', injectBanner);
  winObj.webContents.on('dom-ready', injectBanner);

  const navTimes = [];
  let failLogin = null;
  const handleLoginNavigation = (event, url) => {
    _log(`[codex-session] login nav: ${formatCodexLoginNavigationForLog(url)}`);
    if (!isAllowedCodexLoginNavigation(url)) {
      event?.preventDefault?.();
      _log(`[codex-session] login blocked non-OpenAI navigation: ${formatCodexLoginNavigationForLog(url)}`);
      if (typeof failLogin === 'function') {
        failLogin('blocked_navigation');
      } else if (winObj && !winObj.isDestroyed()) {
        try { winObj.close(); } catch { /* ignore */ }
      }
      return;
    }

    const now = Date.now();
    navTimes.push(now);
    while (navTimes.length && now - navTimes[0] > LOGIN_REDIRECT_LOOP_WINDOW_MS) navTimes.shift();
    if (navTimes.length > LOGIN_REDIRECT_LOOP_MAX) {
      event?.preventDefault?.();
      _log('[codex-session] login redirect loop detected');
      if (typeof failLogin === 'function') {
        failLogin('redirect_loop');
      } else if (winObj && !winObj.isDestroyed()) {
        try { winObj.close(); } catch { /* ignore */ }
      }
    }
  };
  winObj.webContents.on('will-navigate', handleLoginNavigation);
  winObj.webContents.on('will-redirect', handleLoginNavigation);
  winObj.webContents.setWindowOpenHandler(({ url }) => {
    if (!isAllowedCodexLoginNavigation(url)) {
      _log(`[codex-session] login blocked new window: ${formatCodexLoginNavigationForLog(url)}`);
      return { action: 'deny' };
    }
    // Keep OAuth popups in the same guarded WebContents so every subsequent
    // redirect remains subject to the protocol and host allowlist above.
    winObj.loadURL(url).catch(() => {});
    return { action: 'deny' };
  });

  try {
    await winObj.loadURL(CHATGPT_BASE);
  } catch { /* navigation errors are non-fatal */ }

  return await new Promise((resolve) => {
    let done = false;

    const finish = (result) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      if (winObj && !winObj.isDestroyed()) {
        try { winObj.removeAllListeners('closed'); } catch { /* ignore */ }
        try { winObj.close(); } catch { /* ignore */ }
      }
      _loginWindow = null;
      resolve(result);
    };
    failLogin = (error) => {
      _state.connected = false;
      _state.needsReconnect = true;
      _state.error = error;
      _push().finally(() => finish({ ok: false, error }));
    };

    const poll = setInterval(async () => {
      if (done) return;
      let cookie;
      try { cookie = await _getSessionCookie(); } catch { cookie = null; }
      if (!cookie) return;

      // Cookie present — test the wham/usage endpoint to confirm a working session.
      try {
        const r = await _sessionGet(WHAM_PATH);
        if (r.status === 200) {
          await _pollOnce();
          _startPolling();
          finish({ ok: true, connected: true });
          return;
        }
        _log(`[codex-session] completion test ${WHAM_PATH} → HTTP ${r.status}`);
      } catch (err) {
        _log(`[codex-session] completion test error: ${err.message}`);
      }
    }, 2500);

    winObj.on('closed', () => {
      if (done) return;
      _loginWindow = null;
      done = true;
      clearInterval(poll);
      resolve({ ok: false, error: 'closed' });
    });
  });
}
