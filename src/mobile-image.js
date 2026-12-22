// ============================================================
// Orbit — Mobile Image Generation Proxy  (POST /api/mobile/image-generate)
// ============================================================
// Proxies image generation requests from the mobile PWA to Image Studio
// (running on localhost:4854), consumes the SSE response stream, and
// returns a plain JSON result with Orbit-proxied image URLs.
//
// Also mounts GET /api/mobile/image-file — a proxy that fetches images
// from Image Studio's local HTTP server and streams them to the mobile
// client (required because localhost:4854 is not reachable from the tunnel).

import { localServiceUrl } from './local-origin.js';
import { resolveOrbitPort } from './orbit-port.js';

const PROVIDER_MAP = {
  'FLUX':      'flux-pro',
  'Recraft':   'recraft',
  'GPT Image': 'gpt-image-1',
};
const DEFAULT_IS_PROVIDER = 'flux-dev';
const DEFAULT_IS_PORT = 4854;

/**
 * Mount mobile image generation routes.
 *
 * Routes registered:
 *   POST /api/mobile/image-generate  — generate images via Image Studio
 *   GET  /api/mobile/image-file      — proxy IS-local image files to mobile
 *
 * @param {import('express').Express} app
 * @param {{ config?: object }} opts
 */
export function mountMobileImageRoutes(app, { config } = {}) {
  const isPort = config?.imageStudio?.port || DEFAULT_IS_PORT;
  const IS_BASE = localServiceUrl(isPort);

  // ── GET /api/mobile/image-file ─────────────────────────────────────────────
  // Proxies images from Image Studio's local output directory to the mobile
  // client. Required because localhost:${isPort} is not reachable via tunnel.
  // Only allows ?src= values originating from IS (localhost:${isPort}/output/).
  app.get('/api/mobile/image-file', async (req, res) => {
    const { src } = req.query;
    const allowed = `${IS_BASE}/output/`;
    if (!src || typeof src !== 'string' || !src.startsWith(allowed)) {
      return res.status(400).json({ error: 'Invalid image source' });
    }
    try {
      const imgRes = await fetch(src, { signal: AbortSignal.timeout(10_000) });
      if (!imgRes.ok) return res.status(404).end();
      const ct = imgRes.headers.get('content-type') || 'image/png';
      res.set('Content-Type', ct);
      res.set('Cache-Control', 'public, max-age=3600');
      const buf = Buffer.from(await imgRes.arrayBuffer());
      res.send(buf);
    } catch {
      res.status(502).end();
    }
  });

  // ── POST /api/mobile/image-generate ───────────────────────────────────────
  app.post('/api/mobile/image-generate', async (req, res) => {
    const { prompt, provider, variations } = req.body || {};

    // ── Validate ─────────────────────────────────────────────────────────────
    if (!prompt || typeof prompt !== 'string' || !prompt.trim()) {
      return res.status(400).json({ error: 'prompt is required' });
    }

    // Cap variations server-side (never trust client)
    const count = Math.max(1, Math.min(4, parseInt(variations, 10) || 1));
    const isProvider = PROVIDER_MAP[provider] || DEFAULT_IS_PROVIDER;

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

    // ── Call Image Studio SSE generate endpoint ───────────────────────────────
    let isRes;
    try {
      isRes = await fetch(`${IS_BASE}/api/generate`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          prompt: prompt.trim(),
          provider: isProvider,
          variationCount: count,
          projectId: 'mobile',
        }),
        // 3 min timeout — sequential generation: ~15s/image + 2s gap × 4 images
        signal: AbortSignal.timeout(180_000),
      });
    } catch (err) {
      return res.status(502).json({
        error: `Sivants Studio unreachable: ${err.message}`,
      });
    }

    if (!isRes.ok) {
      const body = await isRes.json().catch(() => ({}));
      const status = isRes.status === 402 ? 402 : 502;
      return res.status(status).json(
        body.error ? body : { error: `Image Studio returned ${isRes.status}` }
      );
    }

    // ── Consume SSE stream ────────────────────────────────────────────────────
    const results = [];
    let insufficientCredits = null;
    const baseUrl = _buildBaseUrl(req);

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

          if (evt.type === 'item-done' && evt.fileUri) {
            results.push({
              id: `img-${Date.now()}-${evt.variationIndex}`,
              url: `${baseUrl}/api/mobile/image-file?src=${encodeURIComponent(evt.fileUri)}`,
              prompt: prompt.trim(),
              provider: 'fal',
              model: isProvider,
              timestamp: new Date().toISOString(),
            });
          }

          if (evt.type === 'item-error' && evt.insufficientCredits) {
            insufficientCredits = evt.insufficientCredits;
          }
        }
      }

      // flush trailing buffer line
      if (buf.startsWith('data: ')) {
        try {
          const evt = JSON.parse(buf.slice(6));
          if (evt.type === 'item-done' && evt.fileUri) {
            results.push({
              id: `img-${Date.now()}-${evt.variationIndex}`,
              url: `${baseUrl}/api/mobile/image-file?src=${encodeURIComponent(evt.fileUri)}`,
              prompt: prompt.trim(),
              provider: 'fal',
              model: isProvider,
              timestamp: new Date().toISOString(),
            });
          }
        } catch { /* ignore */ }
      }
    } catch (err) {
      return res.status(502).json({ error: `Stream error: ${err.message}` });
    }

    // ── Insufficient credits ──────────────────────────────────────────────────
    if (results.length === 0 && insufficientCredits) {
      return res.status(402).json({
        error: 'Insufficient credits',
        balance: insufficientCredits.balance,
        cost: insufficientCredits.cost,
      });
    }

    return res.json({ results });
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
