// ============================================================
// Orbit — Remote Build Relay (Prompt #2636)
// ============================================================
// Delegates a mobile build to a peer Orbit node (typically the Mac Mini for
// iOS builds) and streams its SSE events back into a local EventEmitter so
// the existing /api/projects/:slug/mobile-build/:id/stream consumer can fan
// them out to the dashboard verbatim.
//
// Architecture (Path B):
//   PC Orbit  ── POST {nodeUrl}/api/builds/start ──▶ Mac Orbit
//   PC Orbit  ◀── SSE  {nodeUrl}/api/builds/stream/:id ── Mac Orbit
//
// The Mac runs its own BuildRunner locally (xcodebuild + fastlane testflight)
// and emits the same event names this client re-emits. multi-node.js /
// relay-client.js handle relay-WS auth elsewhere; the build relay uses plain
// HTTPS because Mac's tunnel subdomain is already reachable as a normal URL.
//
// Auth: bearer token from `config.relay_token`. Falls back to vault
// `sivants-api-key` so a fresh install with a signed-in Sivants account works
// without extra setup — same key that relay-client.js authenticates with.

import { EventEmitter } from 'node:events';
import { log } from './logger.js';
import { loadConfig } from './config.js';
import { getSecret, isVaultInitialized } from './vault.js';

const DEFAULT_TIMEOUT_MS = 1_800_000;        // 30 min
const SSE_RECONNECT_BACKOFF_MS = [1000, 3000, 7000];
const SSE_MAX_RECONNECTS = SSE_RECONNECT_BACKOFF_MS.length;

// Event names re-emitted explicitly. Anything else is logged + passed through.
const KNOWN_EVENT_TYPES = new Set([
  'stdout',
  'stderr',
  'exit',
  'upload-start',
  'upload-stdout',
  'upload-stderr',
  'upload-complete',
  'upload-error',
  'upload-skipped',
  'build-warning',
  'build-error',
]);

function _resolveRelayToken() {
  try {
    const config = loadConfig();
    const explicit = config?.mobile?.relay_token || config?.relay_token || null;
    if (explicit) return explicit;
  } catch { /* config unreadable — fall through to vault */ }
  try {
    if (isVaultInitialized()) {
      const apiKey = getSecret('sivants-api-key');
      if (apiKey) return String(apiKey);
    }
  } catch { /* vault unreadable */ }
  return null;
}

function _trimTrailingSlash(s) {
  return typeof s === 'string' ? s.replace(/\/+$/, '') : s;
}

function _abortTimeout(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { controller, cancel: () => clearTimeout(timer) };
}

/**
 * Delegate a build to a remote Orbit node. Returns an EventEmitter that
 * mirrors the local BuildRunner event surface (stdout, stderr, exit,
 * upload-*, build-warning, build-error). Callers should treat this as a
 * drop-in for BuildRunner's `start()` event stream.
 *
 * @param {string} nodeUrl     Mac node URL, e.g. https://abc.orbit.sivants.com
 * @param {string} projectSlug Project to build on the Mac
 * @param {string} target      Build target (e.g. 'ios-release')
 * @param {object} [opts]
 * @param {boolean} [opts.skipUpload]
 * @param {number}  [opts.timeoutMs] Default 1_800_000ms (30 min)
 * @returns {{
 *   events: EventEmitter,
 *   start: () => Promise<{ buildId: string }>,
 *   cancel: () => Promise<void>,
 * }}
 */
export function delegateBuildToNode(nodeUrl, projectSlug, target, opts = {}) {
  const events = new EventEmitter();
  const baseUrl = _trimTrailingSlash(nodeUrl);
  const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  if (timeoutMs < DEFAULT_TIMEOUT_MS) {
    log(`[remote-build-relay] WARN: timeoutMs ${timeoutMs} < ${DEFAULT_TIMEOUT_MS} — clamping to 30 min`);
  }
  const effectiveTimeout = Math.max(timeoutMs, DEFAULT_TIMEOUT_MS);

  let buildId = null;
  let cancelled = false;
  let activeReader = null;
  let lastEventId = null;
  let totalDeadline = Date.now() + effectiveTimeout;

  async function _post(path, body) {
    const token = _resolveRelayToken();
    if (!token) {
      throw new Error('No relay token configured (config.mobile.relay_token or vault sivants-api-key)');
    }
    const headers = {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json',
    };
    return fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(body || {}),
    });
  }

  async function _get(path, extraHeaders) {
    const token = _resolveRelayToken();
    if (!token) throw new Error('No relay token configured');
    const headers = { 'Authorization': `Bearer ${token}`, ...(extraHeaders || {}) };
    return fetch(`${baseUrl}${path}`, { method: 'GET', headers });
  }

  async function start() {
    const res = await _post('/api/builds/start', {
      project: projectSlug,
      target,
      skipUpload: opts.skipUpload === true,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`Mac node rejected build start: HTTP ${res.status} ${text.slice(0, 200)}`);
    }
    const data = await res.json();
    if (!data || typeof data.buildId === 'undefined') {
      throw new Error('Mac node /api/builds/start response missing buildId');
    }
    buildId = String(data.buildId);
    log(`[remote-build-relay] Mac accepted build ${buildId} for ${projectSlug} target=${target}`);

    // Kick off SSE consumption in the background — the caller awaits via events.
    _consumeSseLoop().catch((err) => {
      log(`[remote-build-relay] SSE loop crashed: ${err && err.message ? err.message : err}`);
      events.emit('stderr', `Build relay error: ${err && err.message ? err.message : String(err)}`);
      events.emit('exit', -1, null, 0, null);
    });

    return { buildId };
  }

  async function _consumeSseLoop() {
    let reconnectAttempt = 0;
    while (!cancelled) {
      if (Date.now() > totalDeadline) {
        await _handleTimeoutOrFinalFailure('Build relay total deadline exceeded (30 min)');
        return;
      }
      try {
        const finished = await _streamOnce();
        if (finished) return;
      } catch (err) {
        log(`[remote-build-relay] SSE stream error (attempt ${reconnectAttempt + 1}/${SSE_MAX_RECONNECTS}): ${err.message}`);
        if (cancelled) return;
        if (reconnectAttempt >= SSE_MAX_RECONNECTS) {
          await _handleTimeoutOrFinalFailure(`SSE reconnect attempts exhausted: ${err.message}`);
          return;
        }
        const delay = SSE_RECONNECT_BACKOFF_MS[reconnectAttempt];
        reconnectAttempt += 1;
        await new Promise(r => setTimeout(r, delay));
      }
    }
  }

  async function _streamOnce() {
    const headers = {};
    if (lastEventId) headers['Last-Event-ID'] = String(lastEventId);

    const token = _resolveRelayToken();
    if (!token) throw new Error('No relay token configured');
    headers['Authorization'] = `Bearer ${token}`;

    const res = await fetch(`${baseUrl}/api/builds/stream/${encodeURIComponent(buildId)}`, {
      method: 'GET',
      headers,
    });
    if (!res.ok) {
      throw new Error(`SSE HTTP ${res.status}`);
    }
    if (!res.body) {
      throw new Error('SSE response has no body');
    }
    activeReader = res.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    let sawTerminal = false;
    while (true) {
      if (cancelled) {
        try { await activeReader.cancel(); } catch { /* ignore */ }
        return true;
      }
      const { done, value } = await activeReader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let sep;
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const rawEvent = buffer.slice(0, sep);
        buffer = buffer.slice(sep + 2);
        const handled = _processSseEvent(rawEvent);
        if (handled === 'terminal') {
          sawTerminal = true;
        }
      }
    }
    return sawTerminal;
  }

  function _processSseEvent(rawEvent) {
    if (!rawEvent || !rawEvent.trim()) return null;
    let id = null;
    const dataLines = [];
    for (const line of rawEvent.split(/\r?\n/)) {
      if (!line || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon === -1 ? line : line.slice(0, colon);
      const valueStr = colon === -1 ? '' : line.slice(colon + 1).replace(/^ /, '');
      if (field === 'id') id = valueStr;
      else if (field === 'data') dataLines.push(valueStr);
    }
    if (id) lastEventId = id;
    if (dataLines.length === 0) return null;
    let payload;
    try { payload = JSON.parse(dataLines.join('\n')); }
    catch (parseErr) {
      log(`[remote-build-relay] Malformed SSE payload: ${parseErr.message}`);
      return null;
    }
    return _emitRelayEvent(payload);
  }

  function _emitRelayEvent(msg) {
    if (!msg || typeof msg.type !== 'string') return null;
    const t = msg.type;
    if (KNOWN_EVENT_TYPES.has(t)) {
      switch (t) {
        case 'stdout':
          events.emit('stdout', msg.line ?? msg.data ?? '');
          break;
        case 'stderr':
          events.emit('stderr', msg.line ?? msg.data ?? '');
          break;
        case 'exit':
          events.emit('exit', msg.exitCode ?? -1, msg.artifactPath ?? null, msg.durationMs ?? 0, msg.failedStep ?? null);
          // exit on a non-upload-bearing build, or a failed build, is terminal here too —
          // we mirror server.js's logic so the outer wrapper can finalize.
          break;
        case 'upload-start':
          events.emit('upload-start', { lane: msg.lane });
          break;
        case 'upload-stdout':
          events.emit('upload-stdout', msg.line ?? msg.data ?? '');
          break;
        case 'upload-stderr':
          events.emit('upload-stderr', msg.line ?? msg.data ?? '');
          break;
        case 'upload-complete':
          events.emit('upload-complete', { exitCode: msg.exitCode ?? 0, lane: msg.lane });
          return 'terminal';
        case 'upload-error':
          events.emit('upload-error', {
            message: msg.message || 'Upload failed',
            stderrTail: msg.stderrTail || [],
            exitCode: msg.exitCode,
            lane: msg.lane,
          });
          return 'terminal';
        case 'upload-skipped':
          events.emit('upload-skipped', { reason: msg.reason });
          return 'terminal';
        case 'build-warning':
          events.emit('build-warning', msg.message || '');
          break;
        case 'build-error':
          events.emit('build-error', { message: msg.message || 'Build error', detail: msg.detail || null });
          // build-error from pre-flight is terminal — Mac will not run Fastlane.
          return 'terminal';
      }
      return null;
    }
    log(`[remote-build-relay] Unknown event type: ${t}`);
    events.emit('relay-passthrough', msg);
    return null;
  }

  async function _handleTimeoutOrFinalFailure(reason) {
    log(`[remote-build-relay] Final failure for build ${buildId}: ${reason}`);
    // Per spec — on timeout or final reconnect failure, fetch /api/builds/status/:id.
    // If Mac reports completed, emit upload-complete with cached state.
    if (buildId) {
      try {
        const sres = await _get(`/api/builds/status/${encodeURIComponent(buildId)}`);
        if (sres.ok) {
          const sj = await sres.json().catch(() => null);
          if (sj && (sj.status === 'completed' || sj.uploadState === 'complete')) {
            events.emit('upload-complete', { exitCode: 0, lane: sj.lane || 'testflight', cached: true });
            return;
          }
          events.emit('stderr', `Mac status fallback: ${JSON.stringify(sj).slice(0, 240)}`);
        }
      } catch (statusErr) {
        log(`[remote-build-relay] Status fallback fetch failed: ${statusErr.message}`);
      }
    }
    events.emit('stderr', `Build status unknown — verify in TestFlight. (${reason})`);
    events.emit('exit', -1, null, 0, null);
  }

  async function cancel() {
    cancelled = true;
    if (activeReader) {
      try { await activeReader.cancel(); } catch { /* ignore */ }
    }
    if (!buildId) return;
    try {
      await _post(`/api/builds/cancel/${encodeURIComponent(buildId)}`, {});
    } catch (err) {
      log(`[remote-build-relay] Cancel POST failed: ${err.message}`);
    }
  }

  return { events, start, cancel };
}
