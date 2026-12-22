// ============================================================
// Orbit — Mobile Library Proxy  (GET /api/mobile/library)
// ============================================================
// Lists past Image Studio generations from the local output directory
// and serves them via Orbit's tunnel so mobile devices can fetch them.
//
// TODO: A proper Image Studio history API would be cleaner than walking
// the filesystem directly. This is a stopgap until IS adds that endpoint.

import fs from 'fs';
import path from 'path';
import { orbitDir } from './paths.js';
import { isAsarPathSegment } from './no-asar-fs.js';
import { localServiceUrl } from './local-origin.js';
import { resolveOrbitPort } from './orbit-port.js';

const DEFAULT_IS_PORT = 4854;
const OUTPUT_BASE = path.join(orbitDir, 'image-studio', 'output');
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov']);

/**
 * Mount mobile library routes.
 *
 * Routes registered:
 *   GET /api/mobile/library               — list recent generations
 *   GET /api/mobile/library-output/*filepath — proxy file bytes to mobile
 *
 * @param {import('express').Express} app
 * @param {{ config?: object }} opts
 */
export function mountMobileLibraryRoutes(app, { config } = {}) {
  const isPort = config?.imageStudio?.port || DEFAULT_IS_PORT;
  const IS_BASE = localServiceUrl(isPort);

  // ── GET /api/mobile/library ────────────────────────────────────────────────
  app.get('/api/mobile/library', async (req, res) => {
    const type = req.query.type || 'all';
    const limit = Math.min(200, parseInt(req.query.limit, 10) || 50);

    // Check Image Studio health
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

    try {
      const baseUrl = _buildBaseUrl(req);
      const items = _collectItems(OUTPUT_BASE, baseUrl, type, limit);
      return res.json({ items });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  });

  // ── GET /api/mobile/library-output/*filepath ───────────────────────────────
  // Proxy file bytes from Image Studio's /output/ endpoint to the mobile device.
  // Required because localhost:${isPort} is not reachable via the user's tunnel.
  app.get('/api/mobile/library-output/*filepath', async (req, res) => {
    const filepath = req.params.filepath;
    if (!filepath || filepath.includes('..')) {
      return res.status(400).json({ error: 'Invalid path' });
    }

    const url = `${IS_BASE}/output/${filepath}`;
    try {
      const imgRes = await fetch(url, { signal: AbortSignal.timeout(15_000) });
      if (!imgRes.ok) return res.status(404).end();
      const ct = imgRes.headers.get('content-type') || 'application/octet-stream';
      res.set('Content-Type', ct);
      res.set('Cache-Control', 'public, max-age=3600');
      const buf = Buffer.from(await imgRes.arrayBuffer());
      res.send(buf);
    } catch {
      res.status(502).end();
    }
  });
}

// ── Helpers ────────────────────────────────────────────────────────────────────

/**
 * Walk the IS output directory, collect and classify files, return items
 * sorted newest-first and filtered by type.
 */
function _collectItems(outputBase, baseUrl, typeFilter, limit) {
  if (!fs.existsSync(outputBase)) return [];

  const files = [];
  _walk(outputBase, outputBase, files);

  // Sort newest-first
  files.sort((a, b) => b.mtime - a.mtime);

  // Filter by type
  const filtered = typeFilter === 'all'
    ? files
    : files.filter(f => {
        if (typeFilter === 'images') return f.type === 'image';
        if (typeFilter === 'videos') return f.type === 'video';
        if (typeFilter === 'icons') return f.type === 'icon';
        return true;
      });

  // Sidecar metadata cache (keyed by parent dir)
  const metaCache = {};

  return filtered.slice(0, limit).map(({ relPath, type, mtime }) => {
    const parts = relPath.split('/');
    const project = parts[0] || 'unknown';
    const url = `${baseUrl}/api/mobile/library-output/${relPath}`;
    const basename = path.basename(relPath, path.extname(relPath));

    // Attempt to read sidecar metadata
    const parentDir = path.join(outputBase, ...parts.slice(0, -1));
    const { prompt, provider, model } = _readMeta(parentDir, relPath, metaCache, basename);

    return {
      id: `lib-${Buffer.from(relPath).toString('base64url').slice(0, 20)}`,
      type,
      url,
      thumbnail_url: url,
      prompt,
      provider,
      model,
      timestamp: new Date(mtime).toISOString(),
      project,
    };
  });
}

/** Recursively walk outputBase collecting image/video files (max depth 5). */
function _walk(dir, outputBase, files, depth = 0) {
  if (depth > 5) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }

  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory() && !isAsarPathSegment(fullPath)) {
      _walk(fullPath, outputBase, files, depth + 1);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      const isImage = IMAGE_EXTS.has(ext);
      const isVideo = VIDEO_EXTS.has(ext);
      if (!isImage && !isVideo) continue;

      let stat;
      try { stat = fs.statSync(fullPath); } catch { continue; }

      const relPath = path.relative(outputBase, fullPath).replace(/\\/g, '/');
      const pathLower = relPath.toLowerCase();

      let type = 'image';
      if (isVideo) type = 'video';
      else if (pathLower.split('/').some(p => p === 'icons')) type = 'icon';

      files.push({ relPath, type, mtime: stat.mtimeMs });
    }
  }
}

/**
 * Try to read sidecar metadata (passes.json or videos.json) from the parent dir.
 * Falls back gracefully to filename-based values.
 */
function _readMeta(parentDir, relPath, metaCache, fileBasename) {
  const defaults = { prompt: fileBasename, provider: 'unknown', model: 'unknown' };

  const ext = path.extname(relPath).toLowerCase();
  const isVideo = VIDEO_EXTS.has(ext);
  const sidecarName = isVideo ? 'videos.json' : 'passes.json';
  const sidecarPath = path.join(parentDir, sidecarName);

  if (!metaCache[sidecarPath]) {
    try {
      metaCache[sidecarPath] = JSON.parse(fs.readFileSync(sidecarPath, 'utf-8'));
    } catch {
      metaCache[sidecarPath] = null;
    }
  }

  const data = metaCache[sidecarPath];
  if (!data) return defaults;

  // passes.json is an array of pass metadata objects, newest first
  const entry = Array.isArray(data) ? data[0] : data;
  if (!entry) return defaults;

  return {
    prompt: entry.prompt || defaults.prompt,
    provider: entry.provider || defaults.provider,
    model: entry.model || entry.modelId || defaults.model,
  };
}

/**
 * Build the public-facing base URL for the current request.
 * Uses x-forwarded-* headers to handle tunnel/reverse-proxy scenarios.
 */
function _buildBaseUrl(req) {
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || `localhost:${resolveOrbitPort()}`;
  return `${proto}://${host}`;
}
