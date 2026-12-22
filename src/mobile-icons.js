// ============================================================
// Orbit — Mobile Icons Batch Generation Proxy  (POST /api/mobile/icons-generate)
// ============================================================
// Accepts a list of icon names, generates one image per icon via Image
// Studio (sequential, flux-pro), and returns results + errors arrays.
// Image files are proxied through the existing /api/mobile/image-file route.

import { localServiceUrl } from './local-origin.js';
import { resolveOrbitPort } from './orbit-port.js';

const DEFAULT_IS_PORT = 4854;
const MAX_ICONS = 10;

/**
 * Build a generation prompt for a given icon name.
 * @param {string} iconName
 * @returns {string}
 */
function iconPrompt(iconName) {
  return `minimal flat icon, single color, white background, ${iconName}, app icon style, centered`;
}

/**
 * Mount mobile icons batch generation route.
 *
 * Routes registered:
 *   POST /api/mobile/icons-generate  — batch generate icons via Image Studio
 *
 * @param {import('express').Express} app
 * @param {{ config?: object }} opts
 */
export function mountMobileIconsRoutes(app, { config } = {}) {
  const isPort = config?.imageStudio?.port || DEFAULT_IS_PORT;
  const IS_BASE = localServiceUrl(isPort);

  app.post('/api/mobile/icons-generate', async (req, res) => {
    const { icons } = req.body || {};

    // ── Validate ─────────────────────────────────────────────────────────────
    if (!Array.isArray(icons) || icons.length === 0) {
      return res.status(400).json({ error: 'icons must be a non-empty array' });
    }
    if (icons.length > MAX_ICONS) {
      return res.status(400).json({ error: `Max ${MAX_ICONS} icons per batch` });
    }
    const cleanIcons = icons.map((n) => String(n).trim()).filter(Boolean);
    if (cleanIcons.length === 0) {
      return res.status(400).json({ error: 'icons must contain non-empty names' });
    }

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

    const baseUrl = _buildBaseUrl(req);
    const results = [];
    const errors = [];

    // ── Generate icons sequentially ──────────────────────────────────────────
    for (const iconName of cleanIcons) {
      try {
        const isRes = await fetch(`${IS_BASE}/api/generate`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            prompt: iconPrompt(iconName),
            provider: 'flux-pro',
            variationCount: 1,
            projectId: 'mobile-icons',
          }),
          signal: AbortSignal.timeout(60_000),
        });

        if (!isRes.ok) {
          const body = await isRes.json().catch(() => ({}));
          errors.push({ name: iconName, error: body.error || `IS returned ${isRes.status}` });
          continue;
        }

        // Consume SSE stream to find item-done
        let url = null;
        let itemError = null;

        const reader = isRes.body.getReader();
        const dec = new TextDecoder();
        let buf = '';

        outer:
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
              url = `${baseUrl}/api/mobile/image-file?src=${encodeURIComponent(evt.fileUri)}`;
              break outer;
            }
            if (evt.type === 'item-error') {
              itemError = evt.error || 'Generation failed';
              break outer;
            }
          }
        }

        // flush trailing
        if (!url && !itemError && buf.startsWith('data: ')) {
          try {
            const evt = JSON.parse(buf.slice(6));
            if (evt.type === 'item-done' && evt.fileUri) {
              url = `${baseUrl}/api/mobile/image-file?src=${encodeURIComponent(evt.fileUri)}`;
            }
          } catch { /* ignore */ }
        }

        if (url) {
          results.push({
            name: iconName,
            id: `icon-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            url,
          });
        } else {
          errors.push({ name: iconName, error: itemError || 'No image returned' });
        }
      } catch (err) {
        errors.push({ name: iconName, error: err.message || 'Unknown error' });
      }
    }

    return res.json({ results, errors });
  });
}

/**
 * @param {import('express').Request} req
 * @returns {string}
 */
function _buildBaseUrl(req) {
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${resolveOrbitPort()}`;
  return `${proto}://${host}`;
}
