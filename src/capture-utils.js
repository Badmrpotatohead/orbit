// ============================================================
// Orbit — Capture Utilities
// ============================================================
// Server-side storage engine for Orbit Mobile captures.
//
// Capture ID format: cap_{timestamp}_{4hex}  e.g. cap_1703123456789_a3f2
// Images processed with 'sharp' for thumbnails; HEIC converted with
// 'heic-convert' before storage (sharp does not support HEIC reliably).
// Thumbnails are always 200px wide JPEG, stored separately in thumbs/.
//
// Exports:
//   generateCaptureId()                          — new unique ID
//   saveCapture(buffer, filename, metadata)       — persist file + thumb + meta
//   getCaptureMetadata(captureId)                 — read JSON metadata
//   listCaptures({ tag, limit, offset, sort })    — paginated listing
//   deleteCapture(captureId)                      — remove file + thumb + meta
//   enforceRetention()                            — apply retentionDays + storageLimit
//   updateCaptureMetadata(captureId, updates)     — patch tags/notes

import { randomBytes } from 'node:crypto';
import {
  readFileSync,
  writeFileSync,
  unlinkSync,
  readdirSync,
  existsSync,
  mkdirSync,
} from 'node:fs';
import { readFile as _readFileAsync } from 'node:fs/promises';
import { extname } from 'node:path';
import heicConvert from 'heic-convert';
import {
  capturesDir,
  captureThumbsDir,
  captureUnsortedDir,
  capturePath,
  captureThumbPath,
  captureMetaPath,
} from './paths.js';
import { getCaptureConfig } from './config.js';

// ---------------------------------------------------------------------------
// ID generation
// ---------------------------------------------------------------------------

/**
 * Generate a new capture ID in format cap_{timestamp}_{4hex}.
 * @returns {string}
 */
export function generateCaptureId() {
  const ts  = Date.now();
  const hex = randomBytes(2).toString('hex');  // 4 hex chars
  return `cap_${ts}_${hex}`;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const _captureIndex = {
  loaded: false,
  entries: new Map(),
  sortedAsc: null,
  sortedDesc: null,
  usedBytes: 0,
};

function _invalidateCaptureSorts() {
  _captureIndex.sortedAsc = null;
  _captureIndex.sortedDesc = null;
}

function _captureTime(meta) {
  const ts = new Date(meta?.capturedAt || 0).getTime();
  return Number.isFinite(ts) ? ts : 0;
}

function _entryBytes(meta, metaBytes = 0) {
  return (Number(meta?.fileSize) || 0) + (Number(metaBytes) || 0);
}

function _ensureCaptureIndex() {
  if (_captureIndex.loaded) return;
  _captureIndex.entries.clear();
  _captureIndex.usedBytes = 0;

  if (!existsSync(capturesDir)) {
    _captureIndex.loaded = true;
    _invalidateCaptureSorts();
    return;
  }

  try {
    const files = readdirSync(capturesDir);
    for (const file of files) {
      if (!file.endsWith('.json')) continue;
      try {
        const raw = readFileSync(`${capturesDir}/${file}`, 'utf8');
        const meta = JSON.parse(raw);
        if (!meta?.id) continue;
        const metaBytes = Buffer.byteLength(raw, 'utf8');
        const usedBytes = _entryBytes(meta, metaBytes);
        _captureIndex.entries.set(meta.id, { meta, metaBytes, usedBytes });
        _captureIndex.usedBytes += usedBytes;
      } catch {
        // Skip corrupt metadata files.
      }
    }
  } catch {
    _captureIndex.entries.clear();
    _captureIndex.usedBytes = 0;
  }

  _captureIndex.loaded = true;
  _invalidateCaptureSorts();
}

// Async twin of _ensureCaptureIndex, for the boot path only.
//
// The sync builder reads and JSON-parses EVERY capture file in one tight loop. On
// this machine that is 3,995 files / 228 MB, and a boot CPU profile measured it at
// ~17s of blocked event loop under storage retention — which starves the dashboard
// of its own JS/CSS (first paint measured at 21.9s while the HTML arrived in 0.6s).
//
// This variant does byte-for-byte the same work with awaited reads and a yield
// every 64 files, so the loop stays free to serve the renderer while the index
// warms. Once it sets loaded=true, the sync _ensureCaptureIndex() called from
// enforceRetention/listCaptures short-circuits immediately (line: `if (loaded) return`).
// It changes ONLY when the reads happen, never what is stored or what retention
// deletes. It fails open: any error leaves loaded=false so the sync path rebuilds.
let _captureIndexWarmInFlight = null;
export function prewarmCaptureIndex() {
  if (_captureIndex.loaded) return Promise.resolve();
  if (_captureIndexWarmInFlight) return _captureIndexWarmInFlight;
  _captureIndexWarmInFlight = (async () => {
    try {
      if (!existsSync(capturesDir)) return;
      let files;
      try { files = readdirSync(capturesDir).filter(f => f.endsWith('.json')); }
      catch { return; }
      // Build into a scratch map; a concurrent sync builder may win the race, in
      // which case we discard our work rather than clobber a completed index.
      const entries = new Map();
      let usedBytes = 0;
      for (let i = 0; i < files.length; i++) {
        if (_captureIndex.loaded) return; // sync path already finished — leave it alone
        try {
          const raw = await _readFileAsync(`${capturesDir}/${files[i]}`, 'utf8');
          const meta = JSON.parse(raw);
          if (!meta?.id) continue;
          const metaBytes = Buffer.byteLength(raw, 'utf8');
          const ub = _entryBytes(meta, metaBytes);
          entries.set(meta.id, { meta, metaBytes, usedBytes: ub });
          usedBytes += ub;
        } catch { /* skip corrupt metadata, exactly like the sync builder */ }
        if ((i & 63) === 63) await new Promise(setImmediate); // yield the loop
      }
      if (_captureIndex.loaded) return; // sync path won during the last read
      // Commit atomically within one tick — clear then fill the live map so any
      // reference held elsewhere still points at the right entries.
      _captureIndex.entries.clear();
      for (const [k, v] of entries) _captureIndex.entries.set(k, v);
      _captureIndex.usedBytes = usedBytes;
      _captureIndex.loaded = true;
      _invalidateCaptureSorts();
    } finally {
      _captureIndexWarmInFlight = null;
    }
  })();
  return _captureIndexWarmInFlight;
}

function _getSortedCaptureEntries(sort = 'desc') {
  _ensureCaptureIndex();
  const key = sort === 'asc' ? 'sortedAsc' : 'sortedDesc';
  if (!_captureIndex[key]) {
    const direction = sort === 'asc' ? 1 : -1;
    _captureIndex[key] = Array.from(_captureIndex.entries.values()).sort((a, b) => {
      const byTime = (_captureTime(a.meta) - _captureTime(b.meta)) * direction;
      if (byTime !== 0) return byTime;
      return String(a.meta.id || '').localeCompare(String(b.meta.id || '')) * direction;
    });
  }
  return _captureIndex[key];
}

function _upsertCaptureIndex(meta, metaBytes = 0) {
  if (!_captureIndex.loaded) return;
  const previous = _captureIndex.entries.get(meta.id);
  if (previous) _captureIndex.usedBytes -= previous.usedBytes;
  const usedBytes = _entryBytes(meta, metaBytes);
  _captureIndex.entries.set(meta.id, { meta, metaBytes, usedBytes });
  _captureIndex.usedBytes += usedBytes;
  _invalidateCaptureSorts();
}

function _removeCaptureFromIndex(captureId) {
  if (!_captureIndex.loaded) return;
  const previous = _captureIndex.entries.get(captureId);
  if (!previous) return;
  _captureIndex.usedBytes -= previous.usedBytes;
  _captureIndex.entries.delete(captureId);
  _invalidateCaptureSorts();
}

/** Detect MIME type from buffer magic bytes + filename. */
function detectMimeType(buffer, filename) {
  const ext = extname(filename).toLowerCase().replace('.', '');
  // Check magic bytes for common formats
  if (buffer[0] === 0xff && buffer[1] === 0xd8) return 'image/jpeg';
  if (buffer[0] === 0x89 && buffer[1] === 0x50) return 'image/png';
  if (buffer[0] === 0x47 && buffer[1] === 0x49) return 'image/gif';
  if (buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[8] === 0x57) return 'image/webp';
  // Fall back to extension
  const extMap = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png',
                   gif: 'image/gif', webp: 'image/webp', heic: 'image/heic',
                   heif: 'image/heif', avif: 'image/avif' };
  return extMap[ext] || 'application/octet-stream';
}

/** Map MIME type to file extension used for storage. */
function mimeToExt(mimeType) {
  const map = {
    'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif',
    'image/webp': 'webp', 'image/avif': 'avif',
    // HEIC/HEIF always converted to JPEG before storage
    'image/heic': 'jpg', 'image/heif': 'jpg',
  };
  return map[mimeType] || 'bin';
}

/** Ensure capture directories exist. */
function ensureCaptureDirs(unsortedDirName) {
  mkdirSync(capturesDir,      { recursive: true });
  mkdirSync(captureThumbsDir, { recursive: true });
  mkdirSync(captureUnsortedDir(unsortedDirName), { recursive: true });
}

// ---------------------------------------------------------------------------
// Core operations
// ---------------------------------------------------------------------------

/**
 * Save a capture from a raw buffer.
 *
 * @param {Buffer} fileBuffer        — raw file data (from multer memStorage)
 * @param {string} originalFilename  — original upload filename (for type detection)
 * @param {object} [metadata]        — optional extra fields
 * @param {string} [metadata.source='upload']
 * @param {string} [metadata.notes='']
 * @param {string[]} [metadata.tags=[]]
 * @param {string} [metadata.capturedAt]  — ISO string; defaults to now
 * @returns {Promise<object>}  capture metadata object
 */
export async function saveCapture(fileBuffer, originalFilename, metadata = {}) {
  const cfg   = getCaptureConfig();
  const id    = generateCaptureId();
  let   mimeType  = detectMimeType(fileBuffer, originalFilename);
  let   imgBuffer = fileBuffer;

  ensureCaptureDirs(cfg.unsortedDir);

  // Convert HEIC → JPEG
  if (mimeType === 'image/heic' || mimeType === 'image/heif') {
    imgBuffer = Buffer.from(
      await heicConvert({ buffer: fileBuffer, format: 'JPEG', quality: 0.92 })
    );
    mimeType  = 'image/jpeg';
  }

  const ext      = mimeToExt(mimeType);
  const filePath = capturePath(id, ext);

  // Save the image file into _unsorted/
  const unsortedPath = captureUnsortedDir(cfg.unsortedDir) + `/${id}.${ext}`;
  writeFileSync(unsortedPath, imgBuffer);

  // Generate 200px thumbnail (always JPEG)
  let width = null;
  let height = null;
  try {
    const sharpModule = await import('sharp');
    const sharp = sharpModule.default || sharpModule;
    const sharpImg = sharp(imgBuffer);
    const thumbBuf = await sharpImg
      .resize({ width: cfg.thumbWidth, withoutEnlargement: true })
      .jpeg({ quality: 85 })
      .toBuffer();
    writeFileSync(captureThumbPath(id), thumbBuf);

    const meta = await sharp(imgBuffer).metadata();
    width  = meta.width  || null;
    height = meta.height || null;
  } catch {
    // Thumbnail generation is best-effort; don't fail the whole save
  }

  // Build and write metadata
  const captureMeta = {
    id,
    originalFilename,
    mimeType,
    ext,
    capturedAt:  metadata.capturedAt || new Date().toISOString(),
    savedAt:     new Date().toISOString(),
    fileSize:    imgBuffer.length,
    width,
    height,
    tags:        Array.isArray(metadata.tags) ? metadata.tags : [],
    notes:       metadata.notes  || '',
    source:      metadata.source || 'desktop',
    storagePath: unsortedPath,
  };

  const metaJson = JSON.stringify(captureMeta, null, 2);
  writeFileSync(captureMetaPath(id), metaJson, 'utf8');
  _upsertCaptureIndex(captureMeta, Buffer.byteLength(metaJson, 'utf8'));

  return captureMeta;
}

/**
 * Read and return the JSON metadata for a capture.
 * Throws if not found.
 * @param {string} captureId
 * @returns {object}
 */
export function getCaptureMetadata(captureId) {
  _ensureCaptureIndex();
  const indexed = _captureIndex.entries.get(captureId);
  if (indexed) return indexed.meta;

  const metaPath = captureMetaPath(captureId);
  if (!existsSync(metaPath)) {
    throw new Error(`Capture not found: ${captureId}`);
  }
  const raw = readFileSync(metaPath, 'utf8');
  const meta = JSON.parse(raw);
  _upsertCaptureIndex(meta, Buffer.byteLength(raw, 'utf8'));
  return meta;
}

/**
 * List all captures with optional filtering and pagination.
 * @param {object} [opts]
 * @param {string}   [opts.tag]      — filter to captures whose tags array contains this
 * @param {string}   [opts.source]   — filter to captures matching this source value
 * @param {number}   [opts.limit=50]
 * @param {number}   [opts.offset=0]
 * @param {'asc'|'desc'} [opts.sort='desc']  — sort by capturedAt
 * @returns {{ captures: object[], total: number }}
 */
export function listCaptures({ tag, source, limit = 50, offset = 0, sort = 'desc' } = {}) {
  const sorted = _getSortedCaptureEntries(sort);
  const filtered = tag || source
    ? sorted.filter(({ meta }) => {
        if (tag && !meta.tags?.includes(tag)) return false;
        if (source && meta.source !== source) return false;
        return true;
      })
    : sorted;
  const total = filtered.length;
  const captures = filtered.slice(offset, offset + limit).map(({ meta }) => meta);
  return { captures, total };
}

/**
 * Delete a capture's image file, thumbnail, and metadata.
 * @param {string} captureId
 */
export function deleteCapture(captureId) {
  let meta = null;
  try { meta = getCaptureMetadata(captureId); } catch { /* not found, still try to clean up */ }

  // Remove stored image (may be in _unsorted/ or at capturePath)
  if (meta?.storagePath && existsSync(meta.storagePath)) {
    try { unlinkSync(meta.storagePath); } catch { /* best-effort */ }
  } else {
    // Try common extensions
    for (const ext of ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bin']) {
      const p = capturePath(captureId, ext);
      if (existsSync(p)) { try { unlinkSync(p); } catch { /* */ } break; }
    }
  }

  // Remove thumbnail
  const thumbPath = captureThumbPath(captureId);
  if (existsSync(thumbPath)) try { unlinkSync(thumbPath); } catch { /* */ }

  // Remove metadata
  const metaPath = captureMetaPath(captureId);
  let metaRemoved = !existsSync(metaPath);
  if (!metaRemoved) {
    try {
      unlinkSync(metaPath);
      metaRemoved = true;
    } catch {
      metaRemoved = !existsSync(metaPath);
    }
  }
  if (metaRemoved) _removeCaptureFromIndex(captureId);
}

/**
 * Return disk usage stats for the captures directory (thumbs/ excluded).
 * @returns {{ usedBytes: number, usedMB: number, limitMB: number, percentUsed: number, warning: boolean }}
 */
export function getCaptureStorageStats() {
  const cfg     = getCaptureConfig();
  const limitMB = cfg.storageLimitMB || cfg.storageLimit;
  _ensureCaptureIndex();
  const usedBytes = Math.max(0, _captureIndex.usedBytes);

  const usedMB       = Math.round(usedBytes / 1024 / 1024 * 10) / 10;
  const percentUsed  = limitMB > 0 ? Math.round(usedBytes / (limitMB * 1024 * 1024) * 100) : 0;
  return { usedBytes, usedMB, limitMB, percentUsed, warning: percentUsed >= 80 };
}

// Per-source keep-last enforcement (only runs when user has enabled it per source).
function _enforceSourceRetention(cfg, all) {
  const { retention } = cfg;
  if (!retention) return 0;
  let deleted = 0;

  // Map config key → actual source values stored in metadata
  const sourceGroups = {
    desktop:   ['desktop'],
    clipboard: ['clipboard'],
    mobile:    ['mobile', 'share', 'upload'],
  };

  for (const [key, sources] of Object.entries(sourceGroups)) {
    const retCfg = retention[key];
    if (!retCfg?.enabled) continue;
    const keepLast = retCfg.keepLast || 0;
    if (keepLast <= 0) continue;

    const matching = all.filter(m => sources.includes(m.source));
    for (const meta of matching.slice(keepLast)) {
      try {
        deleteCapture(meta.id);
        console.log(`[captures] retention: deleted ${meta.id} (source=${meta.source}, key=${key})`);
        deleted++;
      } catch (e) {
        console.log(`[captures] retention: failed to delete ${meta.id}: ${e.message}`);
      }
    }
  }

  return deleted;
}

/**
 * Enforce retention policy: delete captures older than retentionDays,
 * then enforce storageLimit (MB) by deleting oldest first,
 * then enforce per-source keep-last limits (opt-in per source).
 * @returns {{ deleted: number, freedMB: number }}
 */
export function enforceRetention() {
  const cfg         = getCaptureConfig();
  const cutoff      = Date.now() - cfg.retentionDays * 24 * 60 * 60 * 1000;
  const limitBytes  = cfg.storageLimit * 1024 * 1024;

  const { captures: all } = listCaptures({ limit: 99999, sort: 'asc' });
  let deleted  = 0;
  let freedBytes = 0;
  const deletedIds = new Set();

  // Phase 1: delete by age
  for (const meta of all) {
    if (new Date(meta.capturedAt).getTime() < cutoff) {
      freedBytes += meta.fileSize || 0;
      deleteCapture(meta.id);
      deletedIds.add(meta.id);
      deleted++;
    }
  }

  // Phase 2: enforce storage limit (oldest first)
  const remaining = all.filter(m => new Date(m.capturedAt).getTime() >= cutoff);
  let totalBytes = remaining.reduce((s, m) => s + (m.fileSize || 0), 0);
  for (const meta of remaining) {
    if (totalBytes <= limitBytes) break;
    freedBytes += meta.fileSize || 0;
    totalBytes -= meta.fileSize || 0;
    deleteCapture(meta.id);
    deletedIds.add(meta.id);
    deleted++;
  }

  // Phase 3: per-source keep-last (only fires for sources the user enabled)
  const sourceOrdered = all
    .filter(meta => !deletedIds.has(meta.id))
    .sort((a, b) => {
      const byTime = _captureTime(b) - _captureTime(a);
      if (byTime !== 0) return byTime;
      return String(b.id || '').localeCompare(String(a.id || ''));
    });
  deleted += _enforceSourceRetention(cfg, sourceOrdered);

  return { deleted, freedMB: Math.round(freedBytes / 1024 / 1024 * 100) / 100 };
}

/**
 * Patch mutable fields on a capture's metadata.
 * Only tags and notes can be updated.
 * @param {string} captureId
 * @param {{ tags?: string[], notes?: string }} updates
 * @returns {object} updated metadata
 */
export function updateCaptureMetadata(captureId, updates) {
  const meta    = getCaptureMetadata(captureId);
  const allowed = {};
  if (updates.tags  !== undefined) allowed.tags  = updates.tags;
  if (updates.notes !== undefined) allowed.notes = updates.notes;
  const updated = { ...meta, ...allowed, updatedAt: new Date().toISOString() };
  const metaJson = JSON.stringify(updated, null, 2);
  writeFileSync(captureMetaPath(captureId), metaJson, 'utf8');
  _upsertCaptureIndex(updated, Buffer.byteLength(metaJson, 'utf8'));
  return updated;
}
