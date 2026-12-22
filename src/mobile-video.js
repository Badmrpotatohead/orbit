// ============================================================
// Orbit — Mobile Video Generation Proxy  (POST /api/mobile/video-generate)
// ============================================================
// Proxies video generation requests from the mobile PWA to Image Studio
// (running on localhost:4854), streams IS's SSE events to the client with
// fileUri rewritten to Orbit-proxied URLs.
//
// Also mounts GET /api/mobile/video-file — a proxy that fetches video
// files from Image Studio's local output directory and streams them to
// the mobile client (required because localhost:4854 is not reachable
// from the tunnel).

import { localServiceUrl } from './local-origin.js';
import { resolveOrbitPort } from './orbit-port.js';

// Keys must match falAdapter.VIDEO_PROVIDER_MAP in Image Studio
const PROVIDER_MAP = {
  'Veo':   'veo-lite',        // Atlas Cloud — google/veo3.1-lite/text-to-video
  'Kling': 'kling3-standard', // Atlas Cloud — kwaivgi/kling-v3.0-std/text-to-video
  'Wan':   'wan-i2v',         // fal.ai — fal-ai/wan-i2v
};
const DEFAULT_IS_PROVIDER = 'kling3-standard';
const DEFAULT_IS_PORT = 4854;
const MAX_DURATION_ALPHA = 10; // capped at 10s for mobile alpha

/**
 * Mount mobile video generation routes.
 *
 * Routes registered:
 *   POST /api/mobile/video-generate  — generate video via Image Studio (SSE)
 *   GET  /api/mobile/video-file      — proxy IS-local video files to mobile
 *
 * @param {import('express').Express} app
 * @param {{ config?: object }} opts
 */
export function mountMobileVideoRoutes(app, { config } = {}) {
  const isPort = config?.imageStudio?.port || DEFAULT_IS_PORT;
  const IS_BASE = localServiceUrl(isPort);

  // ── GET /api/mobile/video-file ─────────────────────────────────────────────
  // Proxies video files from Image Studio's local output directory to the
  // mobile client. Required because localhost:${isPort} is not reachable via tunnel.
  // Only allows ?src= values originating from IS (localhost:${isPort}/output/).
  app.get('/api/mobile/video-file', async (req, res) => {
    const { src } = req.query;
    const allowed = `${IS_BASE}/output/`;
    if (!src || typeof src !== 'string' || !src.startsWith(allowed)) {
      return res.status(400).json({ error: 'Invalid video source' });
    }
    try {
      const vidRes = await fetch(src, { signal: AbortSignal.timeout(30_000) });
      if (!vidRes.ok) return res.status(404).end();
      const ct = vidRes.headers.get('content-type') || 'video/mp4';
      const cl = vidRes.headers.get('content-length');
      res.set('Content-Type', ct);
      if (cl) res.set('Content-Length', cl);
      res.set('Cache-Control', 'public, max-age=3600');
      const buf = Buffer.from(await vidRes.arrayBuffer());
      res.send(buf);
    } catch {
      res.status(502).end();
    }
  });

  // ── POST /api/mobile/video-generate ───────────────────────────────────────
  app.post('/api/mobile/video-generate', async (req, res) => {
    const { prompt, provider, duration, aspectRatio } = req.body || {};

    // ── Validate ─────────────────────────────────────────────────────────────
    if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
      return res.status(400).json({ error: 'prompt is required' });
    }

    const isProvider = PROVIDER_MAP[provider] || DEFAULT_IS_PROVIDER;
    // Cap duration at 10s for mobile alpha
    const durationSec = Math.max(5, Math.min(MAX_DURATION_ALPHA, parseInt(duration, 10) || 5));
    const aspect = aspectRatio || '16:9';

    // ── Health-check Image Studio ─────────────────────────────────────────────
    let isRunning = false;
    try {
      const healthRes = await fetch(`${IS_BASE}/health`, {
        signal: AbortSignal.timeout(2_000),
      });
      isRunning = healthRes.ok;
    } catch { /* not running */ }

    if (!isRunning) {
      return res.status(503).json({
        error: 'Sivants Studio is not running. Start it from the Orbit dashboard.',
      });
    }

    // ── Set SSE response headers ──────────────────────────────────────────────
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders();

    const send = (obj) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(obj)}\n\n`); };
    const heartbeat = setInterval(() => {
      if (res.writableEnded) { clearInterval(heartbeat); return; }
      res.write(': heartbeat\n\n');
    }, 30_000);
    const clearHeartbeat = () => clearInterval(heartbeat);
    res.on('close', clearHeartbeat);
    res.on('finish', clearHeartbeat);
    const baseUrl = _buildBaseUrl(req);

    // ── AbortController shared between client disconnect and upstream IS fetch ─
    const ac = new AbortController();
    req.on('close', () => { clearHeartbeat(); ac.abort(); });

    // ── Call Image Studio SSE video endpoint ──────────────────────────────────
    let isRes;
    try {
      isRes = await fetch(`${IS_BASE}/api/generate-video`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: prompt.trim(),
          provider: isProvider,
          duration: durationSec,
          aspectRatio: aspect,
          projectId: 'mobile',
        }),
        signal: ac.signal,
      });
    } catch (err) {
      if (!res.writableEnded) {
        if (err.name !== 'AbortError') {
          send({ type: 'error', message: `Sivants Studio unreachable: ${err.message}` });
        }
        res.end();
      }
      return;
    }

    if (!isRes.ok) {
      const body = await isRes.json().catch(() => ({}));
      const message = body.error || `Image Studio returned ${isRes.status}`;
      send({ type: 'error', message, insufficientCredits: isRes.status === 402 });
      res.end();
      return;
    }

    // ── Stream IS SSE events to client, rewriting fileUri in done event ───────
    try {
      const reader = isRes.body.getReader();
      const dec = new TextDecoder();
      let buf = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buf += dec.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() || '';

        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          let evt;
          try { evt = JSON.parse(line.slice(6)); } catch { continue; }

          // Skip desktop-only events
          if (evt.type === 'open-folder') continue;

          // Rewrite fileUri so the mobile client can fetch through Orbit
          if (evt.type === 'done' && evt.fileUri) {
            evt.videoUrl = `${baseUrl}/api/mobile/video-file?src=${encodeURIComponent(evt.fileUri)}`;
          }

          send(evt);

          if (evt.type === 'done' || evt.type === 'error') {
            res.end();
            return;
          }
        }
      }

      // flush trailing buffer line
      if (buf.startsWith('data: ')) {
        try {
          const evt = JSON.parse(buf.slice(6));
          if (evt.type === 'open-folder') { /* skip */ }
          else {
            if (evt.type === 'done' && evt.fileUri) {
              evt.videoUrl = `${baseUrl}/api/mobile/video-file?src=${encodeURIComponent(evt.fileUri)}`;
            }
            send(evt);
          }
        } catch { /* ignore */ }
      }
    } catch (err) {
      if (!res.writableEnded) {
        if (err.name !== 'AbortError') {
          send({ type: 'error', message: `Stream error: ${err.message}` });
        }
        res.end();
      }
      return;
    }

    if (!res.writableEnded) res.end();
  });
}

/**
 * Build the public-facing base URL for the current request.
 * Uses x-forwarded-* headers to handle tunnel/reverse-proxy scenarios.
 *
 * @param {import('express').Request} req
 * @returns {string}  e.g. "https://abc.orbit.sivants.com"
 */
function _buildBaseUrl(req) {
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${resolveOrbitPort()}`;
  return `${proto}://${host}`;
}
