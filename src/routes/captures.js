// ── Captures + mobile setup routes (Phase 2h-2 modular split) ────────────
// Extracted from src/server.js — see context/audits/audit-1792-server-split.md
// §41 (Screenshots / Captures Routes) and §53 (Captures / Mobile Setup Routes).
//
// Mounts ~24 routes from 3 originally-non-contiguous regions.
//
// Region A — Capture thumbnails + screenshots (formerly server.js ~15879-16014):
//   • GET  /api/captures/thumb/:filename       — public thumb (tunnel-accessible)
//   • GET  /screenshots/thumbs/:filename       — screenshot thumb
//   • GET  /screenshots/:filename              — screenshot file
//   • POST /screenshots/upload                 — mobile share-target multipart upload
//
// Region B — Capture API + middleware + /capture page (formerly ~17489-17862):
//   • POST /api/captures                       — register a pre-saved screenshot
//   • GET  /api/captures/token                 — return upload token for mobile clients
//   • POST /api/captures/upload                — mobile multipart capture upload
//   • GET  /api/captures                       — list captures (filterable)
//   • GET  /api/captures/storage               — storage usage stats
//   • GET  /api/captures/:captureId            — capture metadata
//   • GET  /api/captures/:captureId/file       — capture file
//   • GET  /api/captures/:captureId/thumbnail  — capture thumbnail
//   • GET  /api/captures/:captureId/thumb      — capture thumbnail alias
//   • PATCH /api/captures/:captureId           — update label/notes
//   • DELETE /api/captures/:captureId          — delete a capture
//   • GET  /capture                            — mobile capture-app HTML
//
// Region C — Mobile setup + capture-setup + mobile PWA serving (~17864-18298):
//   • GET  /api/mobile-setup-data              — JSON for mobile setup drawer
//   • POST /api/mobile-token/generate          — issue a mobile bearer token
//   • POST /api/mobile-token/regenerate        — rotate the mobile token
//   • GET  /capture-setup                      — capture-setup HTML
//   • GET  /capture-setup/download             — download iOS shortcut
//   • GET  /capture-setup/test                 — test endpoint
//   • GET  /mobile/manifest.json               — mobile PWA manifest
//   • GET  /mobile, /mobile/*path              — dashboard-backed mobile PWA shell
//
// Inline middleware/helpers also moved (defined inside the cluster):
//   • _captureUpload (multer instance)
//   • _captureAuthMiddleware
//   • _mobileUploadRateLimit (express-rate-limit)
//   • _mobileTokenMiddleware
//   • getLocalIP (helper for /api/mobile-setup-data)
//
// No closure-bound state from createApp is needed — all dependencies arrive
// either via factory params (app, config, requireLocalhost) or via direct
// imports from peer modules. No late-init traps. No dynamic-import path
// rewrites needed (the only dynamic imports are 'node:fs' and 'sharp', both
// of which resolve identically from src/routes/ as from src/).

import express from 'express';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import { readFileSync, writeFileSync, mkdirSync, existsSync, unlinkSync, statSync, renameSync, readdirSync } from 'node:fs';
import { access, mkdir, readFile } from 'node:fs/promises';
import { join, dirname, basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { networkInterfaces } from 'node:os';
import { randomBytes, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { log } from '../logger.js';
import { loadConfig, saveConfig, getCaptureConfig } from '../config.js';
import { resolveOrbitPort } from '../orbit-port.js';
import { modelRegistryBrowserPayload } from '../model-registry.js';
import { getSecret, setSecret, isVaultInitialized } from '../vault.js';
import {
  screenshotsDir, screenshotThumbsDir, capturesDir,
  capturePath, captureThumbPath, captureThumbsDir, captureMetaPath,
} from '../paths.js';
import { generateQRCode, generateShortcutFile } from '../shortcut-generator.js';
import {
  saveCapture, enforceRetention,
  getCaptureMetadata, listCaptures, deleteCapture,
  updateCaptureMetadata, getCaptureStorageStats,
} from '../capture-utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

// Core logic for POST /api/mobile/regenerate-token (#3948). Extracted to module
// scope so it can be unit-tested without standing up an Express app or the vault.
// Generates a fresh 32-byte upload token, persists it as the
// ORBIT_MOBILE_UPLOAD_TOKEN vault secret, and computes the desktop tunnel URL the
// same way /api/mobile-setup-data does. Dependencies are injectable for testing.
export async function regenerateMobileUploadToken({
  loadConfig: lc = loadConfig,
  setSecret: ss = setSecret,
  getLocalIP,
} = {}) {
  const newToken = randomBytes(32).toString('hex');
  await ss('ORBIT_MOBILE_UPLOAD_TOKEN', newToken, 'Orbit Mobile Upload Token', []);
  const cfg        = lc();
  const port       = resolveOrbitPort({ configuredPort: cfg.port });
  const tunnelBase = cfg.tunnel?.url || cfg.publicUrl || null;
  const hasTunnel  = !!(tunnelBase && tunnelBase.trim());
  const baseUrl    = hasTunnel
    ? tunnelBase.replace(/\/$/, '')
    : `http://${typeof getLocalIP === 'function' ? getLocalIP() : 'localhost'}:${port}`;
  const desktopUrl = hasTunnel ? baseUrl : '';
  return { token: newToken, desktopUrl };
}

export function mountCapturesRoutes({
  app,
  config,
  requireLocalhost,
  broadcastDeployEvent,
}) {

  // ── Region A: lines 15878-16014 of pre-extraction server.js (Capture thumbnails + screenshots) ──
  // Serve capture thumbnails (no auth — must be publicly accessible via tunnel)
  app.get('/api/captures/thumb/:filename', (req, res) => {
    const filename = req.params.filename;
    if (!/^cap_[\w-]+\.jpg$/i.test(filename)) return res.sendStatus(400);
    const thumbPath = join(captureThumbsDir, filename);
    res.sendFile(thumbPath, (err) => { if (err && !res.headersSent) res.sendStatus(404); });
  });

  // Serve screenshot thumbnails
  app.get('/screenshots/thumbs/:filename', (req, res) => {
    const filename = req.params.filename;
    if (!/^screenshot-[\w-]+\.png$/i.test(filename)) return res.sendStatus(400);
    const thumbPath = join(screenshotThumbsDir, filename);
    res.sendFile(thumbPath, (err) => { if (err && !res.headersSent) res.sendStatus(404); });
  });

  // Serve full screenshots
  app.get('/screenshots/:filename', (req, res) => {
    const filename = req.params.filename;
    if (!/^screenshot-[\w-]+\.png$/i.test(filename)) return res.sendStatus(400);
    const filePath = join(screenshotsDir, filename);
    res.sendFile(filePath, (err) => { if (err && !res.headersSent) res.sendStatus(404); });
  });

  // POST /screenshots/upload — mobile share target
  app.post('/screenshots/upload', async (req, res) => {
    // Check if mobile screenshots are enabled
    const cfg = loadConfig();
    if (cfg.settings?.receiveScreenshots === false) {
      return res.status(403).json({ error: 'Mobile screenshots are disabled' });
    }

    // We need to handle multipart/form-data manually since we use express.json()
    // Use a simple approach: raw body parsing with boundary detection
    try {
      const contentType = req.headers['content-type'] || '';
      if (!contentType.includes('multipart/form-data')) {
        return res.status(400).json({ error: 'Expected multipart/form-data' });
      }

      // Dynamic import multer-like handling
      const { promises: fsp } = await import('node:fs');
      const sharp = (await import('sharp')).default;

      // Collect raw body with 10MB limit
      const chunks = [];
      let totalSize = 0;
      const MAX_SIZE = 10 * 1024 * 1024; // 10MB

      await new Promise((resolve, reject) => {
        req.on('data', (chunk) => {
          totalSize += chunk.length;
          if (totalSize > MAX_SIZE) {
            reject(new Error('FILE_TOO_LARGE'));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        req.on('end', resolve);
        req.on('error', reject);
      });

      const body = Buffer.concat(chunks);

      // Parse multipart boundary
      const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^\s;]+))/);
      if (!boundaryMatch) return res.status(400).json({ error: 'Missing boundary' });
      const boundary = boundaryMatch[1] || boundaryMatch[2];
      const boundaryBuf = Buffer.from(`--${boundary}`);

      // Find file data between boundaries
      let fileData = null;
      let start = body.indexOf(boundaryBuf);
      if (start === -1) return res.status(400).json({ error: 'Invalid multipart body' });

      start = body.indexOf(Buffer.from('\r\n\r\n'), start);
      if (start === -1) return res.status(400).json({ error: 'Invalid multipart body' });
      start += 4; // skip \r\n\r\n

      const end = body.indexOf(boundaryBuf, start);
      if (end === -1) return res.status(400).json({ error: 'Invalid multipart body' });
      fileData = body.slice(start, end - 2); // -2 for trailing \r\n

      if (!fileData || fileData.length === 0) {
        return res.status(400).json({ error: 'No file data' });
      }

      // Validate magic bytes — PNG (89 50 4E 47) or JPEG (FF D8 FF)
      const isPng = fileData[0] === 0x89 && fileData[1] === 0x50 && fileData[2] === 0x4E && fileData[3] === 0x47;
      const isJpeg = fileData[0] === 0xFF && fileData[1] === 0xD8 && fileData[2] === 0xFF;
      if (!isPng && !isJpeg) {
        return res.status(400).json({ error: 'File is not a valid PNG or JPEG image' });
      }

      // Generate filename with milliseconds
      const now = new Date();
      const pad = (n, len = 2) => String(n).padStart(len, '0');
      const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${pad(now.getMilliseconds(), 3)}`;
      const filename = `screenshot-${ts}-mobile.png`;
      const savePath = join(screenshotsDir, filename);

      // Convert JPEG to PNG if needed, or just save
      let pngBuffer;
      if (isJpeg) {
        pngBuffer = await sharp(fileData).png().toBuffer();
      } else {
        pngBuffer = fileData;
      }

      await fsp.mkdir(screenshotsDir, { recursive: true });
      await fsp.writeFile(savePath, pngBuffer);

      // Generate thumbnail
      const thumbPath = join(screenshotThumbsDir, filename);
      await fsp.mkdir(screenshotThumbsDir, { recursive: true });
      await sharp(pngBuffer).resize(200, null, { fit: 'inside' }).png().toFile(thumbPath);

      // Broadcast SSE
      broadcastDeployEvent({
        type: 'screenshot:new',
        filename,
        path: savePath,
        timestamp: now.toISOString(),
        source: 'mobile',
      });

      log(`[screenshots] Mobile upload: ${filename}`);
      res.json({ ok: true, filename, path: savePath });
    } catch (err) {
      if (err.message === 'FILE_TOO_LARGE') {
        return res.status(413).json({ error: 'File exceeds 10MB limit' });
      }
      log(`[screenshots] Upload error: ${err.message}`);
      res.status(500).json({ error: err.message });
    }
  });


  // ── Region B: lines 17489-17862 of pre-extraction server.js (Capture API + middleware + /capture) ──
  // ==========================================================================
  // Capture API — mobile photo/image capture endpoints
  // ==========================================================================

  const _captureUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 50 * 1024 * 1024 } });

  async function _captureAuthMiddleware(req, res, next) {
    const cfg = getCaptureConfig();
    if (!cfg.uploadToken) return next(); // no token set — allow unauthenticated (local use)
    const authHeader = req.headers['authorization'] || '';
    const queryToken = req.query.token || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : queryToken;
    if (token !== cfg.uploadToken) {
      // The paired PWA has an Orbit token; the capture-only token is a separate
      // credential. Validate through the shared authority, without widening scope.
      const result = await app._validateIncomingToken?.(token, { recordUsage: true, req });
      if (!result?.ok || result.entry?.label !== 'Mobile' || (result.entry?.scope || 'full') !== 'full') {
        return res.status(401).json({ error: 'Unauthorized' });
      }
    }
    next();
  }

  // POST /api/captures — register a pre-saved screenshot as a capture (used by clipboard auto-capture)
  app.post('/api/captures', express.json(), async (req, res) => {
    try {
      const { filename, timestamp, source } = req.body || {};
      if (!filename) return res.status(400).json({ error: 'filename required' });
      const filePath = join(screenshotsDir, filename);
      if (!existsSync(filePath)) return res.status(404).json({ error: 'file not found' });
      const { readFileSync: _rfs } = await import('node:fs');
      const buffer = _rfs(filePath);
      const meta = await saveCapture(buffer, filename, {
        source: source || 'clipboard',
        capturedAt: timestamp ? new Date(timestamp).toISOString() : undefined,
      });
      res.status(201).json(meta);
      setImmediate(() => { try { enforceRetention(); } catch { /* best-effort */ } });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // GET /api/captures/token — return ORBIT_MOBILE_UPLOAD_TOKEN for mobile PWA clients (#1343)
  app.get('/api/captures/token', _captureAuthMiddleware, (req, res) => {
    try {
      if (!isVaultInitialized()) return res.status(503).json({ error: 'Vault not initialized' });
      const token = getSecret('ORBIT_MOBILE_UPLOAD_TOKEN');
      if (!token) return res.status(404).json({ error: 'Upload token not found' });
      res.json({ token });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  const _mobileUploadRateLimit = rateLimit({
    windowMs: 60 * 1000,
    max: 10,
    standardHeaders: true,
    legacyHeaders: false,
    handler: (_req, res) => res.status(429).json({ error: 'Rate limit exceeded' }),
  });

  function _mobileTokenMiddleware(req, res, next) {
    const provided = req.headers['x-upload-token'] || '';
    let expected = null;
    try { if (isVaultInitialized()) expected = getSecret('ORBIT_MOBILE_UPLOAD_TOKEN'); } catch { /* ignore */ }
    if (!expected || (!req.tokenEntry?.delegatedMobile && provided !== expected)) return res.status(401).json({ error: 'Unauthorized' });
    next();
  }

  // POST /api/captures/upload — upload a capture from mobile (X-Upload-Token, 10 req/min) (#1343)
  app.post('/api/captures/upload', _mobileUploadRateLimit, _mobileTokenMiddleware, _captureUpload.single('image'), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
      const { mimetype } = req.file;
      if (mimetype !== 'image/jpeg' && mimetype !== 'image/png') {
        return res.status(415).json({ error: 'Unsupported media type. JPEG or PNG required.' });
      }
      const timestamp = Date.now();
      const filename = `capture-${timestamp}.jpg`;
      const thumbFilename = `capture-${timestamp}-thumb.jpg`;
      mkdirSync(screenshotThumbsDir, { recursive: true });
      const filePath = join(screenshotsDir, filename);
      const thumbPath = join(screenshotThumbsDir, thumbFilename);
      let buf = req.file.buffer;
      let thumbBuf = buf;
      try {
        const sharp = (await import('sharp')).default;
        buf = await sharp(req.file.buffer).jpeg({ quality: 90 }).toBuffer();
        thumbBuf = await sharp(req.file.buffer).resize({ width: 300 }).jpeg({ quality: 85 }).toBuffer();
      } catch { /* sharp unavailable — save as-is */ }
      await fs.writeFile(filePath, buf);
      await fs.writeFile(thumbPath, thumbBuf);
      await saveCapture(buf, filename, { source: 'mobile', capturedAt: new Date().toISOString() });
      res.json({ success: true, filename, thumbFilename });
      setImmediate(() => { try { enforceRetention(); } catch { /* best-effort */ } });
    } catch (err) {
      if (err.code === 'ENOSPC') return res.status(507).json({ error: 'Disk full' });
      res.status(500).json({ error: err.message });
    }
  });

  // POST /share-target/save — receives shared images from the PWA service worker (no token required)
  // Called by sw.js after intercepting the Web Share Target POST from the Android share sheet.
  app.post('/share-target/save', _captureUpload.single('file'), async (req, res) => {
    try {
      if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
      const meta = await saveCapture(req.file.buffer, req.file.originalname, {
        source:     'share',
        notes:      '',
        tags:       [],
      });
      res.status(201).json(meta);
      setImmediate(() => { try { enforceRetention(); } catch { /* best-effort */ } });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // GET /api/captures — list captures
  app.get('/api/captures', _captureAuthMiddleware, (req, res) => {
    try {
      const { tag, limit, offset, sort } = req.query;
      const result = listCaptures({
        tag:    tag    || undefined,
        limit:  limit  ? Number(limit)  : 50,
        offset: offset ? Number(offset) : 0,
        sort:   ['asc', 'desc'].includes(sort) ? sort : 'desc',
      });
      res.json(result);
    } catch (err) { res.status(500).json({ error: err.message }); }
  });

  // GET /api/captures/storage — disk usage stats (must be before /:captureId)
  app.get('/api/captures/storage', _captureAuthMiddleware, (req, res) => {
    try { res.json(getCaptureStorageStats()); }
    catch (err) { res.status(500).json({ error: err.message }); }
  });

  app.get('/api/captures/folder', _captureAuthMiddleware, async (req, res) => {
    try {
      await mkdir(capturesDir, { recursive: true });
      res.json({ ok: true, path: capturesDir });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // GET /api/captures/:captureId — single capture metadata
  app.get('/api/captures/:captureId', _captureAuthMiddleware, (req, res) => {
    try {
      const meta = getCaptureMetadata(req.params.captureId);
      res.json(meta);
    } catch (err) { res.status(404).json({ error: err.message }); }
  });

  // GET /api/captures/:captureId/file — stream the original image file
  app.get('/api/captures/:captureId/file', _captureAuthMiddleware, async (req, res) => {
    try {
      const meta = getCaptureMetadata(req.params.captureId);
      const filePath = meta.storagePath || capturePath(meta.id, meta.ext || 'jpg');
      const mimeMap = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
                        gif: 'image/gif', webp: 'image/webp', avif: 'image/avif' };
      const ext = (meta.ext || extname(filePath).replace('.', '')).toLowerCase();
      const fileBuffer = await readFile(filePath);
      res.setHeader('Content-Type', mimeMap[ext] || 'application/octet-stream');
      res.send(fileBuffer);
    } catch (err) { res.status(404).json({ error: err.message }); }
  });

  // GET /api/captures/:captureId/thumb — stream 200px thumbnail
  const CAPTURE_ID_RE = /^cap_\d+_[a-f0-9]{4}$/i;
  const THUMBNAIL_PLACEHOLDER_SVG = Buffer.from(`
    <svg xmlns="http://www.w3.org/2000/svg" width="320" height="240" viewBox="0 0 320 240" role="img" aria-label="Capture thumbnail unavailable">
      <rect width="320" height="240" fill="#e7ddd3"/>
      <rect x="24" y="24" width="272" height="192" rx="20" fill="#f7f2eb" stroke="#d4c2b0"/>
      <path d="M104 154l34-38 28 30 20-22 30 30" fill="none" stroke="#a07d63" stroke-width="10" stroke-linecap="round" stroke-linejoin="round"/>
      <circle cx="132" cy="102" r="16" fill="#a07d63" opacity="0.35"/>
      <text x="160" y="202" text-anchor="middle" font-family="system-ui, sans-serif" font-size="16" fill="#8d6e5a">Thumbnail unavailable</text>
    </svg>
  `, 'utf8');

  async function _sendCaptureThumbnail(req, res) {
    try {
      const captureId = req.params.captureId;
      if (!CAPTURE_ID_RE.test(captureId)) throw new Error('Invalid capture ID');

      const metaPath = captureMetaPath(captureId);
      const thumbPath = captureThumbPath(captureId);
      await access(metaPath);

      const thumbBuffer = await readFile(thumbPath);
      if (!thumbBuffer.length) throw new Error('Thumbnail file is empty');

      try {
        const sharp = (await import('sharp')).default;
        await sharp(thumbBuffer).metadata();
      } catch {
        throw new Error('Thumbnail file is unreadable');
      }

      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=60');
      res.send(thumbBuffer);
    } catch {
      res.setHeader('Cache-Control', 'no-store');
      res.type('image/svg+xml').send(THUMBNAIL_PLACEHOLDER_SVG);
    }
  }

  app.get('/api/captures/:captureId/thumbnail', _captureAuthMiddleware, _sendCaptureThumbnail);
  app.get('/api/captures/:captureId/thumb', _captureAuthMiddleware, _sendCaptureThumbnail);

  // PATCH /api/captures/:captureId — update tags/notes
  app.patch('/api/captures/:captureId', _captureAuthMiddleware, (req, res) => {
    try {
      const updated = updateCaptureMetadata(req.params.captureId, {
        tags:  req.body.tags,
        notes: req.body.notes,
      });
      res.json(updated);
    } catch (err) { res.status(404).json({ error: err.message }); }
  });

  // DELETE /api/captures/:captureId — delete capture
  app.delete('/api/captures/:captureId', _captureAuthMiddleware, (req, res) => {
    try {
      getCaptureMetadata(req.params.captureId); // validates existence
      deleteCapture(req.params.captureId);
      res.status(204).end();
    } catch (err) { res.status(404).json({ error: err.message }); }
  });

  // GET /capture — mobile-optimized photo upload page (fully self-contained HTML)
  app.get('/capture', (req, res) => {
    const cfg = getCaptureConfig();
    const tokenRequired = !!cfg.uploadToken;
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1">
<meta name="apple-mobile-web-app-capable" content="yes">
<title>Orbit Capture</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif; background: #111; color: #e8e8e8; min-height: 100dvh; display: flex; flex-direction: column; }
  header { background: #1a1a2e; padding: 12px 16px; display: flex; align-items: center; gap: 10px; border-bottom: 1px solid rgba(255,255,255,0.08); flex-shrink: 0; }
  header svg { flex-shrink: 0; }
  header h1 { font-size: 17px; font-weight: 700; color: #c4a882; letter-spacing: 0.02em; }
  main { flex: 1; padding: 16px; display: flex; flex-direction: column; gap: 14px; max-width: 480px; width: 100%; margin: 0 auto; }
  .field label { display: block; font-size: 12px; font-weight: 600; color: rgba(255,255,255,0.5); margin-bottom: 5px; text-transform: uppercase; letter-spacing: 0.04em; }
  input[type=text], input[type=password], textarea { width: 100%; background: rgba(255,255,255,0.06); border: 1px solid rgba(255,255,255,0.12); border-radius: 8px; padding: 11px 13px; font-size: 15px; color: #e8e8e8; outline: none; transition: border-color 0.15s; -webkit-appearance: none; }
  input:focus, textarea:focus { border-color: rgba(196,168,130,0.5); }
  textarea { resize: vertical; min-height: 70px; }
  .file-zone { border: 2px dashed rgba(196,168,130,0.25); border-radius: 12px; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px; padding: 24px; cursor: pointer; transition: border-color 0.15s; min-height: 140px; position: relative; }
  .file-zone:active { border-color: rgba(196,168,130,0.6); }
  .file-zone input[type=file] { position: absolute; inset: 0; opacity: 0; cursor: pointer; font-size: 0; }
  .file-zone .icon { font-size: 36px; }
  .file-zone .hint { font-size: 13px; color: rgba(255,255,255,0.4); text-align: center; }
  .preview-wrap { border-radius: 10px; overflow: hidden; background: #000; max-height: 280px; display: flex; align-items: center; justify-content: center; }
  .preview-wrap img { width: 100%; max-height: 280px; object-fit: contain; display: block; }
  .btn { width: 100%; padding: 14px; border-radius: 10px; border: none; font-size: 16px; font-weight: 700; cursor: pointer; transition: background 0.15s, opacity 0.15s; -webkit-appearance: none; }
  .btn-primary { background: #c4a882; color: #111; }
  .btn-primary:active { background: #b09060; }
  .btn-primary:disabled { opacity: 0.4; cursor: not-allowed; }
  .btn-secondary { background: rgba(255,255,255,0.06); color: rgba(255,255,255,0.6); border: 1px solid rgba(255,255,255,0.12); font-size: 14px; padding: 11px; }
  .progress-bar { background: rgba(255,255,255,0.08); border-radius: 99px; height: 6px; overflow: hidden; display: none; }
  .progress-fill { height: 100%; background: #c4a882; border-radius: 99px; transition: width 0.15s; }
  .status { font-size: 13px; text-align: center; min-height: 20px; }
  .status.error { color: #f87171; }
  .status.success { color: #4ade80; }
  .thumb-result { border-radius: 8px; overflow: hidden; max-height: 160px; display: flex; align-items: center; justify-content: center; background: #000; display: none; }
  .thumb-result img { max-height: 160px; object-fit: contain; }
  footer { text-align: center; font-size: 11px; color: rgba(255,255,255,0.2); padding: 12px; flex-shrink: 0; }
</style>
</head>
<body>
<header>
  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#c4a882" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="4"/><line x1="12" y1="2" x2="12" y2="4"/><line x1="12" y1="20" x2="12" y2="22"/><line x1="2" y1="12" x2="4" y2="12"/><line x1="20" y1="12" x2="22" y2="12"/>
  </svg>
  <h1>Orbit Capture</h1>
</header>
<main>
  ${tokenRequired ? `<div class="field">
    <label>Access Token</label>
    <input type="password" id="token" placeholder="Enter token…" value="">
  </div>` : ''}
  <div class="field">
    <label>Photo</label>
    <div class="file-zone" id="file-zone">
      <input type="file" id="file-input" accept="image/*" capture="environment">
      <span class="icon">📷</span>
      <span class="hint">Tap to take a photo or choose from library</span>
    </div>
    <div class="preview-wrap" id="preview-wrap" style="display:none;margin-top:10px">
      <img id="preview-img" alt="Preview">
    </div>
  </div>
  <div class="field">
    <label>Tags</label>
    <input type="text" id="tags" placeholder="bug, ui, mobile (comma-separated)">
  </div>
  <div class="field">
    <label>Notes</label>
    <textarea id="notes" placeholder="What is this? What's broken?"></textarea>
  </div>
  <div class="progress-bar" id="progress-bar"><div class="progress-fill" id="progress-fill" style="width:0%"></div></div>
  <p class="status" id="status"></p>
  <div class="thumb-result" id="thumb-result"><img id="thumb-img" alt="Uploaded thumbnail"></div>
  <button class="btn btn-primary" id="upload-btn" disabled onclick="doUpload()">Upload</button>
  <button class="btn btn-secondary" id="another-btn" style="display:none" onclick="resetForm()">Upload Another</button>
</main>
<footer>Orbit Capture — local only</footer>
<script>
(function() {
  const fileInput  = document.getElementById('file-input');
  const previewWrap = document.getElementById('preview-wrap');
  const previewImg = document.getElementById('preview-img');
  const uploadBtn  = document.getElementById('upload-btn');
  const anotherBtn = document.getElementById('another-btn');
  const statusEl   = document.getElementById('status');
  const progressBar = document.getElementById('progress-bar');
  const progressFill = document.getElementById('progress-fill');
  const thumbResult = document.getElementById('thumb-result');
  const thumbImg   = document.getElementById('thumb-img');
  const tokenInput = document.getElementById('token');

  // Restore saved token
  if (tokenInput) {
    const saved = localStorage.getItem('orbit_capture_token');
    if (saved) tokenInput.value = saved;
    tokenInput.addEventListener('input', () => localStorage.setItem('orbit_capture_token', tokenInput.value));
  }

  fileInput.addEventListener('change', () => {
    const file = fileInput.files[0];
    if (!file) { uploadBtn.disabled = true; return; }
    const url = URL.createObjectURL(file);
    previewImg.src = url;
    previewWrap.style.display = 'flex';
    uploadBtn.disabled = false;
    setStatus('', '');
    thumbResult.style.display = 'none';
    anotherBtn.style.display = 'none';
  });

  function setStatus(msg, type) {
    statusEl.textContent = msg;
    statusEl.className = 'status' + (type ? ' ' + type : '');
  }

  window.doUpload = function() {
    const file = fileInput.files[0];
    if (!file) return;
    const formData = new FormData();
    formData.append('file', file);
    const tags  = document.getElementById('tags')?.value || '';
    const notes = document.getElementById('notes')?.value || '';
    if (tags)  formData.append('tags',  tags);
    if (notes) formData.append('notes', notes);

    uploadBtn.disabled = true;
    progressBar.style.display = 'block';
    progressFill.style.width = '0%';
    setStatus('Uploading…', '');
    thumbResult.style.display = 'none';

    const xhr = new XMLHttpRequest();
    const token = tokenInput?.value || '';
    if (token) xhr.setRequestHeader ? void 0 : void 0; // set below after open
    xhr.open('POST', '/api/captures/upload');
    if (token) xhr.setRequestHeader('Authorization', 'Bearer ' + token);

    xhr.upload.addEventListener('progress', e => {
      if (e.lengthComputable) {
        progressFill.style.width = Math.round(e.loaded / e.total * 100) + '%';
      }
    });

    xhr.addEventListener('load', () => {
      progressFill.style.width = '100%';
      if (xhr.status === 201) {
        const data = JSON.parse(xhr.responseText);
        setStatus('Uploaded! ID: ' + data.id, 'success');
        thumbImg.src = '/api/captures/' + data.id + '/thumbnail' + (token ? '?token=' + encodeURIComponent(token) : '');
        thumbResult.style.display = 'flex';
        anotherBtn.style.display = 'block';
        uploadBtn.style.display = 'none';
      } else {
        let msg = 'Upload failed (HTTP ' + xhr.status + ')';
        try { msg = JSON.parse(xhr.responseText).error || msg; } catch {}
        setStatus(msg, 'error');
        uploadBtn.disabled = false;
      }
      progressBar.style.display = 'none';
    });

    xhr.addEventListener('error', () => {
      setStatus('Network error — is Orbit running?', 'error');
      uploadBtn.disabled = false;
      progressBar.style.display = 'none';
    });

    xhr.send(formData);
  };

  window.resetForm = function() {
    fileInput.value = '';
    previewWrap.style.display = 'none';
    previewImg.src = '';
    document.getElementById('tags').value = '';
    document.getElementById('notes').value = '';
    thumbResult.style.display = 'none';
    uploadBtn.disabled = true;
    uploadBtn.style.display = 'block';
    anotherBtn.style.display = 'none';
    setStatus('', '');
    progressFill.style.width = '0%';
  };
})();
</script>
<script>document.querySelectorAll('[data-src]').forEach(img => { img.src = img.getAttribute('data-src'); });</script>
</body>
</html>`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  });


  // ── Region C: lines 17864-18298 of pre-extraction server.js (Mobile setup + /capture-setup + /mobile/* PWA serving) ──
  // ==========================================================================
  // Mobile Setup — /capture-setup
  // ==========================================================================

  /** Return the first non-loopback IPv4 address on the local network. */
  function getLocalIP() {
    const ifaces = networkInterfaces();
    for (const name of Object.keys(ifaces)) {
      for (const iface of ifaces[name]) {
        if (iface.family === 'IPv4' && !iface.internal) return iface.address;
      }
    }
    return 'localhost';
  }

  // GET /api/mobile-setup-data — JSON data for the mobile setup drawer
  app.get('/api/mobile-setup-data', requireLocalhost, async (req, res) => {
    const cfg        = loadConfig();
  const port       = resolveOrbitPort({ configuredPort: cfg.port });
    const tunnelBase = cfg.tunnel?.url || cfg.publicUrl || null;
    const configuredTunnel = cfg.tunnel && typeof cfg.tunnel === 'object' && !Array.isArray(cfg.tunnel)
      ? cfg.tunnel
      : null;
    const hasTunnel  = !!(tunnelBase && tunnelBase.trim());
    const baseUrl    = hasTunnel ? tunnelBase.replace(/\/$/, '') : `http://${getLocalIP()}:${port}`;
    const mobileUrl  = `${baseUrl}/mobile`;
    const desktopUrl = hasTunnel ? baseUrl : '';
    const tokens = config.tokens || [];   // _plaintext restored from disk at startup; must read in-memory config
    const mobileToken = tokens.find(t => t.label === 'Mobile');
    const hasToken = !!mobileToken;
    const uploadToken = mobileToken ? mobileToken.prefix : '';
    const mobileTokenPlaintext = mobileToken && typeof cfg.mobileTokenPlaintext === 'string'
      ? cfg.mobileTokenPlaintext
      : '';
    // QR URL embeds the full plaintext token for auto-auth on scan
    const qrToken = mobileToken ? (mobileToken._plaintext || mobileTokenPlaintext) : '';
    const mobileQrUrl = qrToken
      ? `${mobileUrl}?token=${encodeURIComponent(qrToken)}`
      : mobileUrl;
    let mobileQrDataUrl = '';
    if (hasTunnel) {
      try { mobileQrDataUrl = await generateQRCode(mobileQrUrl); } catch { /* best-effort */ }
    }
    res.json({
      mobileUrl,        // clean URL for copy/display
      desktopUrl,       // tunnel base URL for desktop access
      mobileQrDataUrl,  // QR encodes token-embedded URL
      uploadToken,
      mobileTokenPlaintext,
      pairedDevices: [],
      hasToken,
      hasTunnel,
      qrHasToken: !!qrToken,
      tunnel: configuredTunnel
        ? {
            url: typeof configuredTunnel.url === 'string' ? configuredTunnel.url : '',
            status: configuredTunnel.status || null,
          }
        : null,
    });
  });

  // POST /api/mobile-token/generate — create a new "Mobile" token (local-only)
  app.post('/api/mobile-token/generate', requireLocalhost, async (req, res) => {
    try {
      const tokenValue = 'tok_' + randomBytes(16).toString('hex');
      const prefix = tokenValue.slice(0, 12);
      const hash = await bcrypt.hash(tokenValue, 10);
      const id = 'tok_' + hash.slice(7, 15);
      const entry = {
        id,
        prefix,
        hash,
        label: 'Mobile',
        scope: 'full',
        createdAt: new Date().toISOString(),
        lastUsedAt: null,
      };
      if (!config.tokens) config.tokens = [];
      config.tokens.push(entry);
      const diskConfig = loadConfig();
      if (!diskConfig.tokens) diskConfig.tokens = [];
      diskConfig.tokens.push(entry);
      diskConfig.mobileTokenPlaintext = tokenValue;
      saveConfig(diskConfig);
      entry._plaintext = tokenValue;
      res.json({ token: tokenValue, prefix });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/mobile-token/regenerate — remove existing Mobile token and create a new one
  app.post('/api/mobile-token/regenerate', requireLocalhost, async (req, res) => {
    try {
      // Remove existing Mobile token(s) from in-memory config
      if (config.tokens) {
        config.tokens = config.tokens.filter(t => t.label !== 'Mobile');
      }
      // Generate new token
      const tokenValue = 'tok_' + randomBytes(16).toString('hex');
      const prefix = tokenValue.slice(0, 12);
      const hash = await bcrypt.hash(tokenValue, 10);
      const id = 'tok_' + hash.slice(7, 15);
      const entry = {
        id,
        prefix,
        hash,
        label: 'Mobile',
        scope: 'full',
        createdAt: new Date().toISOString(),
        lastUsedAt: null,
      };
      if (!config.tokens) config.tokens = [];
      config.tokens.push(entry);
      // Persist to disk
      const diskConfig = loadConfig();
      diskConfig.tokens = (diskConfig.tokens || []).filter(t => t.label !== 'Mobile');
      diskConfig.tokens.push(entry);
      diskConfig.mobileTokenPlaintext = tokenValue;
      saveConfig(diskConfig);
      entry._plaintext = tokenValue;
      res.json({ token: tokenValue, prefix });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // POST /api/mobile/regenerate-token — rotate the ORBIT_MOBILE_UPLOAD_TOKEN vault
  // secret (#3948). Guarded by requireLocalhost, the same auth/CSRF protection used
  // by /api/mobile-setup-data, so remote callers are rejected. Returns the new
  // token plus the desktop tunnel URL.
  app.post('/api/mobile/regenerate-token', requireLocalhost, async (req, res) => {
    try {
      const result = await regenerateMobileUploadToken({ getLocalIP });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // GET /capture-setup — setup page with QR code + shortcut download
  app.get('/capture-setup', requireLocalhost, async (req, res) => {
    const cfg        = getCaptureConfig();
    const localIP    = getLocalIP();
  const port       = resolveOrbitPort({ configuredPort: loadConfig().port });
    const captureUrl = `http://${localIP}:${port}/capture`;
    const mobileUrl  = `http://${localIP}:${port}/mobile`;
    const token      = cfg.uploadToken || '';

    let qrDataUrl = '';
    try { qrDataUrl = await generateQRCode(captureUrl); } catch { /* best-effort */ }

    let mobileQrDataUrl = '';
    try { mobileQrDataUrl = await generateQRCode(mobileUrl); } catch { /* best-effort */ }

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Orbit — Mobile Setup</title>
<style>
  *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
  body { font-family: -apple-system, 'Plus Jakarta Sans', BlinkMacSystemFont, sans-serif; background: #fbf9f4; color: #1b1c19; min-height: 100vh; }
  .header { background: #1b1c19; padding: 16px 24px; display: flex; align-items: center; gap: 12px; }
  .header h1 { font-size: 18px; font-weight: 700; color: #fbf9f4; letter-spacing: 0.01em; }
  .header .badge { background: #8d4b00; color: #fff; font-size: 10px; font-weight: 700; padding: 2px 8px; border-radius: 99px; text-transform: uppercase; letter-spacing: 0.08em; }
  .container { max-width: 680px; margin: 0 auto; padding: 32px 24px; }
  .card { background: #fff; border: 1px solid #dbc2b0; border-radius: 16px; padding: 28px; margin-bottom: 20px; }
  .card h2 { font-size: 15px; font-weight: 700; color: #8d4b00; margin-bottom: 4px; text-transform: uppercase; letter-spacing: 0.06em; }
  .card .subtitle { font-size: 13px; color: #887364; margin-bottom: 20px; }
  .qr-wrap { display: flex; flex-direction: column; align-items: center; gap: 16px; }
  .qr-wrap img { width: 200px; height: 200px; border-radius: 12px; border: 1px solid #dbc2b0; }
  .qr-wrap .url-pill { background: #f0eee9; border: 1px solid #dbc2b0; border-radius: 8px; padding: 10px 16px; font-family: monospace; font-size: 13px; color: #1b1c19; word-break: break-all; text-align: center; width: 100%; }
  .btn { display: inline-flex; align-items: center; gap: 8px; padding: 10px 20px; border-radius: 8px; border: none; font-size: 14px; font-weight: 600; cursor: pointer; text-decoration: none; transition: opacity 0.15s; }
  .btn-primary { background: #8d4b00; color: #fff; }
  .btn-primary:hover { opacity: 0.85; }
  .btn-secondary { background: #f0eee9; color: #554336; border: 1px solid #dbc2b0; }
  .btn-secondary:hover { background: #eae8e3; }
  .btn-row { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 16px; }
  .step { display: flex; gap: 14px; align-items: flex-start; margin-bottom: 14px; }
  .step-num { width: 26px; height: 26px; border-radius: 50%; background: #8d4b00; color: #fff; font-size: 12px; font-weight: 700; display: flex; align-items: center; justify-content: center; flex-shrink: 0; }
  .step-text { font-size: 14px; line-height: 1.5; color: #554336; padding-top: 3px; }
  .step-text strong { color: #1b1c19; }
  .code-block { background: #f0eee9; border: 1px solid #dbc2b0; border-radius: 8px; padding: 12px 16px; font-family: monospace; font-size: 13px; color: #1b1c19; word-break: break-all; margin-top: 8px; position: relative; }
  .copy-btn { position: absolute; top: 8px; right: 8px; background: #dbc2b0; border: none; border-radius: 5px; padding: 3px 8px; font-size: 11px; font-weight: 600; cursor: pointer; color: #554336; }
  .copy-btn:hover { background: #c4a882; }
  .status-badge { display: inline-flex; align-items: center; gap: 6px; padding: 4px 12px; border-radius: 99px; font-size: 12px; font-weight: 600; }
  .status-ok { background: #dcfce7; color: #166534; }
  .status-err { background: #fee2e2; color: #991b1b; }
  #test-result { margin-top: 12px; min-height: 28px; }
  .token-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .token-pill { background: #f0eee9; border: 1px solid #dbc2b0; border-radius: 8px; padding: 8px 14px; font-family: monospace; font-size: 13px; color: #1b1c19; flex: 1; min-width: 0; word-break: break-all; }
  .no-token { font-size: 13px; color: #887364; font-style: italic; }
</style>
</head>
<body>
<div class="header">
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#c4a882" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="4"/><line x1="12" y1="2" x2="12" y2="4"/><line x1="12" y1="20" x2="12" y2="22"/><line x1="2" y1="12" x2="4" y2="12"/><line x1="20" y1="12" x2="22" y2="12"/></svg>
  <h1>Orbit</h1>
  <span class="badge">Mobile Setup</span>
</div>

<div class="container">

  <!-- Orbit Mobile PWA -->
  <div class="card" style="border-color:#8d4b00;background:#fff8f3;">
    <h2 style="color:#8d4b00;">Orbit Mobile App</h2>
    <p class="subtitle">The full Orbit mobile experience — AI chat, captures, and more. Scan or tap to open on your phone.</p>
    <div class="qr-wrap">
      ${mobileQrDataUrl ? `<img data-src="${mobileQrDataUrl}" alt="QR code for ${mobileUrl}">` : '<p style="color:#887364;font-size:13px">QR code unavailable</p>'}
      <div class="url-pill">${mobileUrl}</div>
    </div>
    <div class="btn-row">
      <button class="btn btn-primary" onclick="copyMobileUrl()">Copy URL</button>
    </div>
    <p style="font-size:12px;color:#887364;margin-top:14px;">On Android: install via Chrome → <em>Add to Home Screen</em> for the best experience. On iOS: open in Safari and tap Share → Add to Home Screen.</p>
  </div>

  <!-- Step 1: Scan QR -->
  <div class="card">
    <h2>Step 1 — Open on your iPhone</h2>
    <p class="subtitle">Scan the QR code to open the Orbit capture page on your phone. Make sure your phone is on the same Wi-Fi network.</p>
    <div class="qr-wrap">
      ${qrDataUrl ? `<img data-src="${qrDataUrl}" alt="QR code for ${captureUrl}">` : '<p style="color:#887364;font-size:13px">QR code unavailable</p>'}
      <div class="url-pill">${captureUrl}</div>
    </div>
    <div class="btn-row">
      <button class="btn btn-secondary" onclick="copyUrl()">Copy URL</button>
      <a class="btn btn-secondary" href="${captureUrl}" target="_blank">Open in Browser</a>
      <button class="btn btn-secondary" onclick="testConnection()">Test Connection</button>
    </div>
    <div id="test-result"></div>
  </div>

  <!-- Step 2: Add to Home Screen -->
  <div class="card">
    <h2>Step 2 — Add to Home Screen (optional)</h2>
    <p class="subtitle">Install Orbit Capture as a home screen icon so it launches like a native app.</p>
    <div class="step">
      <div class="step-num">1</div>
      <div class="step-text">Open the Orbit capture URL in <strong>Safari</strong> on your iPhone.</div>
    </div>
    <div class="step">
      <div class="step-num">2</div>
      <div class="step-text">Tap the <strong>Share button</strong> (box with arrow) in Safari's toolbar.</div>
    </div>
    <div class="step">
      <div class="step-num">3</div>
      <div class="step-text">Scroll down and tap <strong>"Add to Home Screen"</strong>, then tap <strong>Add</strong>.</div>
    </div>
    <div class="step">
      <div class="step-num">4</div>
      <div class="step-text">The <strong>Orbit Capture</strong> icon will appear on your home screen. Tap it to upload photos directly to Orbit.</div>
    </div>
  </div>

  <!-- Android Share Sheet / iOS Limitation -->
  <div class="card">
    <h2>Share Photos Directly to Orbit</h2>
    <p class="subtitle">Send photos to Orbit's Captures pipeline from your phone's native share sheet.</p>
    <div style="margin-bottom:18px">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px">
        <span style="background:#dcfce7;color:#166534;font-size:11px;font-weight:700;padding:2px 8px;border-radius:99px;text-transform:uppercase;letter-spacing:0.06em">Android</span>
        <span style="font-size:13px;font-weight:700;color:#1b1c19">Share sheet support via Chrome PWA</span>
      </div>
      <div class="step">
        <div class="step-num">1</div>
        <div class="step-text">Open the Orbit PWA in <strong>Chrome on Android</strong> and install it via <em>Add to Home Screen</em>.</div>
      </div>
      <div class="step">
        <div class="step-num">2</div>
        <div class="step-text">Open your <strong>Photos app</strong>, select a photo, and tap <strong>Share</strong>.</div>
      </div>
      <div class="step">
        <div class="step-num">3</div>
        <div class="step-text"><strong>Orbit</strong> will appear in the share sheet. Tap it — the photo lands directly in your Captures pipeline.</div>
      </div>
    </div>
    <div style="border-top:1px solid #dbc2b0;padding-top:16px">
      <div style="display:flex;align-items:center;gap:8px;margin-bottom:8px">
        <span style="background:#fee2e2;color:#991b1b;font-size:11px;font-weight:700;padding:2px 8px;border-radius:99px;text-transform:uppercase;letter-spacing:0.06em">iOS</span>
        <span style="font-size:13px;font-weight:700;color:#1b1c19">Share sheet not supported on iOS PWAs</span>
      </div>
      <p style="font-size:13px;color:#554336;line-height:1.5">iOS Safari does not support the Web Share Target API for installed PWAs — this is an Android/Chrome-only feature. On iPhone, use the <strong>Camera tab</strong> in Orbit to upload photos directly, or use the iOS Shortcut below.</p>
    </div>
  </div>

  <!-- Step 3: iOS Shortcut -->
  <div class="card">
    <h2>Step 3 — iOS Shortcut (optional)</h2>
    <p class="subtitle">Download a Shortcuts file that adds "Open Orbit Capture" to your iPhone. Import it in the Shortcuts app.</p>
    <div class="btn-row">
      <a class="btn btn-primary" href="/capture-setup/download">⬇ Download Shortcut</a>
    </div>
    <div style="margin-top:16px">
      <div class="step">
        <div class="step-num">1</div>
        <div class="step-text">Tap <strong>Download Shortcut</strong> above and open the file in the <strong>Shortcuts app</strong> when prompted.</div>
      </div>
      <div class="step">
        <div class="step-num">2</div>
        <div class="step-text">Tap <strong>Add Shortcut</strong> to install it.</div>
      </div>
      <div class="step">
        <div class="step-num">3</div>
        <div class="step-text">Run the shortcut anytime to open Orbit Capture instantly.</div>
      </div>
    </div>
  </div>

  <!-- Upload Token -->
  <div class="card">
    <h2>Upload Token</h2>
    <p class="subtitle">If your Orbit capture endpoint requires authentication, include this token in requests.</p>
    ${token
      ? `<div class="token-row">
           <div class="token-pill">${token}</div>
           <button class="btn btn-secondary" onclick="copyToken()">Copy</button>
         </div>
         <p style="font-size:12px;color:#887364;margin-top:8px">Set via Settings → Capture → Upload Token. Enter this token in the Orbit Capture page when prompted.</p>`
      : `<p class="no-token">No upload token configured — the capture endpoint is open. Set a token in Settings → Capture if you want to restrict access.</p>`
    }
  </div>

  <!-- Manual URL fallback -->
  <div class="card">
    <h2>Manual Entry</h2>
    <p class="subtitle">Can't scan the QR code? Type this URL directly in Safari on your iPhone.</p>
    <div class="code-block">
      ${captureUrl}
      <button class="copy-btn" onclick="copyUrl()">Copy</button>
    </div>
  </div>

</div>

<script>
const CAPTURE_URL = ${JSON.stringify(captureUrl)};
const MOBILE_URL  = ${JSON.stringify(mobileUrl)};
const TOKEN       = ${JSON.stringify(token)};

function copyMobileUrl() {
  navigator.clipboard.writeText(MOBILE_URL).then(() => showToast('URL copied — paste it in your phone\'s browser')).catch(() => {
    const el = document.createElement('textarea');
    el.value = MOBILE_URL;
    document.body.appendChild(el);
    el.select();
    document.execCommand('copy');
    el.remove();
    showToast('URL copied — paste it in your phone\'s browser');
  });
}

function copyUrl() {
  navigator.clipboard.writeText(CAPTURE_URL).then(() => showToast('Copied!')).catch(() => {
    const el = document.createElement('textarea');
    el.value = CAPTURE_URL;
    document.body.appendChild(el);
    el.select();
    document.execCommand('copy');
    el.remove();
    showToast('Copied!');
  });
}

function copyToken() {
  navigator.clipboard.writeText(TOKEN).then(() => showToast('Token copied!')).catch(() => {
    const el = document.createElement('textarea');
    el.value = TOKEN;
    document.body.appendChild(el);
    el.select();
    document.execCommand('copy');
    el.remove();
    showToast('Token copied!');
  });
}

function showToast(msg) {
  const sharedToast = window.orbitNotifications?.pushToast;
  if (typeof sharedToast === 'function') {
    try {
      sharedToast.call(window.orbitNotifications, msg, 'success');
      return;
    } catch (err) {
      console.warn('[captures] Shared toast API failed', err);
    }
  }

  const publishToast = window.orbitNotificationBus?.publishToast;
  if (typeof publishToast === 'function') {
    try {
      publishToast.call(window.orbitNotificationBus, {
        message: msg,
        type: 'success',
        source: 'toast',
        category: 'toast',
      });
      return;
    } catch (err) {
      console.warn('[captures] Notification bus publish failed', err);
    }
  }

  const t = document.createElement('div');
  t.textContent = msg;
  t.style.cssText = 'position:fixed;bottom:24px;left:50%;transform:translateX(-50%);background:#1b1c19;color:#fbf9f4;padding:8px 18px;border-radius:8px;font-size:13px;font-weight:600;z-index:9999;pointer-events:none;';
  document.body.appendChild(t);
  setTimeout(() => t.remove(), 2000);
}

function testConnection() {
  const el = document.getElementById('test-result');
  el.innerHTML = '<span style="color:#887364;font-size:13px">Testing...</span>';
  fetch('/capture-setup/test')
    .then(r => r.json())
    .then(d => {
      el.innerHTML = d.ok
        ? '<span class="status-badge status-ok">✓ Connected — capture endpoint is reachable</span>'
        : '<span class="status-badge status-err">✗ ' + (d.error || 'Error') + '</span>';
    })
    .catch(() => {
      el.innerHTML = '<span class="status-badge status-err">✗ Could not reach Orbit server</span>';
    });
}
</script>
<script>document.querySelectorAll('[data-src]').forEach(img => { img.src = img.getAttribute('data-src'); });</script>
</body>
</html>`;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.send(html);
  });

  // GET /capture-setup/download — download the iOS .shortcut file
  app.get('/capture-setup/download', requireLocalhost, (req, res) => {
    const cfg        = getCaptureConfig();
    const localIP    = getLocalIP();
    const port       = resolveOrbitPort({ configuredPort: config._port || config.port });
    const captureUrl = `http://${localIP}:${port}/capture`;
    const token      = cfg.uploadToken || '';
    try {
      const buf = generateShortcutFile(captureUrl, token);
      res.setHeader('Content-Type', 'application/octet-stream');
      res.setHeader('Content-Disposition', 'attachment; filename="Open Orbit Capture.shortcut"');
      res.send(buf);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // GET /capture-setup/test — connectivity check for the capture endpoint
  app.get('/capture-setup/test', requireLocalhost, (req, res) => {
    const cfg        = getCaptureConfig();
    const localIP    = getLocalIP();
    const port       = resolveOrbitPort({ configuredPort: config._port || config.port });
    const captureUrl = `http://${localIP}:${port}/capture`;
    res.json({
      ok:             true,
      captureUrl,
      uploadEndpoint: `http://${localIP}:${port}/api/captures/upload`,
      tokenRequired:  !!cfg.uploadToken,
    });
  });

  // ==========================================================================
  // Mobile PWA — serve dashboard.html (MobileShell activates on narrow viewports
  // or when ?mobile=1 is present in the URL)
  // ==========================================================================

  const orbitRoot = join(__dirname, '..', '..');
  const dashboardHtml = join(orbitRoot, 'src', 'dashboard.html');
  function sendDashboardWithModelRegistry(res) {
    const html = readFileSync(dashboardHtml, 'utf8').replace('/*__ORBIT_MODEL_REGISTRY__*/ null', modelRegistryBrowserPayload());
    res.type('html').send(html);
  }

  app.get('/mobile/manifest.json', (_req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({
      name: 'Orbit',
      short_name: 'Orbit',
      version: '1.0.1',
      start_url: '/mobile',
      display: 'standalone',
      background_color: '#F5F0E8',
      theme_color: '#7B4F1E',
      icons: [
        { src: '/mobile/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
        { src: '/mobile/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
        { src: '/mobile/icons/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ]
    });
  });

  app.get('/mobile', (_req, res) => {
    try { sendDashboardWithModelRegistry(res); } catch { res.status(500).send('Dashboard not found'); }
  });

  app.get('/mobile/*path', (_req, res) => {
    try { sendDashboardWithModelRegistry(res); } catch { res.status(500).send('Dashboard not found'); }
  });
}
