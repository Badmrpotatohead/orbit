// #7592 — ONE persisted record of dismissed quota warnings.
//
// Before this module every quota-warning dismissal lived in renderer memory:
// the alert popup removed its own element, the Gemini banner kept a page-scoped
// Set, the Claude auth-down card kept a boolean, and the rate-limited toast had
// no dismissal at all. A dashboard reload (or an Orbit restart) therefore
// resurrected every warning the operator had already dismissed, and the server
// re-armed non-Claude alerts 8h after they fired instead of at the window reset.
//
// The record lives next to quota-alert-fired.json in ~/.orbit and is keyed by
// warning identity + usage window:
//
//     <provider>|<limitType>|<windowKey>      e.g.  grok|weekly|resets:1789000000000
//
//   windowKey := 'resets:<epoch-ms>'  — the window is identified by when it ends
//              | 'period:<epoch-ms>'  — ... or by when it started (no reset time)
//
// A new usage window produces a new key, so a dismissal can never suppress the
// next window's warning; but the same key always maps to the same dismissal,
// across reloads and across restarts.
//
// Deliberately NOT memoized. Every query re-reads the file, so a "restart" (a
// new process, a new module instance, or a new store instance) cannot carry a
// dismissal in memory that the file does not have. The file is the state; the
// only writers are the dashboard dismissal endpoint and its prune pass.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { orbitDir } from './paths.js';

export const QUOTA_DISMISSAL_FILE_NAME = 'quota-alert-dismissals.json';
export const QUOTA_DISMISSAL_STORE_VERSION = 1;

// Closed vocabulary. The endpoint validates against these lists, so a malformed
// or invented provider/limit type is rejected before it can reach the file.
export const QUOTA_DISMISSAL_PROVIDERS = Object.freeze([
  'all_usage', 'agy', 'claude', 'codex', 'gemini', 'grok',
]);
export const QUOTA_DISMISSAL_LIMIT_TYPES = Object.freeze([
  'fiveHour', 'sevenDay', 'weekly', 'fable',
  'usage', 'remaining', 'daily', 'rateLimit', 'authDown',
]);
export const QUOTA_DISMISSAL_WINDOW_KINDS = Object.freeze(['resets', 'period']);

// Window keys are only accepted inside a plausible calendar range; this keeps a
// hand-edited or hostile key from minting a window that never expires.
const MIN_WINDOW_MS = Date.UTC(2000, 0, 1);
const MAX_WINDOW_MS = Date.UTC(2100, 0, 1);
const MAX_WINDOW_KEY_LENGTH = 40;
const MAX_PROVIDER_LENGTH = 32;
const MAX_LIMIT_TYPE_LENGTH = 32;
const MAX_SURFACE_LENGTH = 40;

// Housekeeping bounds (measurement: entries are ~180 bytes; 400 entries keeps
// the file under 75 KB, and the 60-day ceiling is longer than any quota window
// Orbit tracks — the Grok weekly window is 7 days, the Claude 7-day window is
// 7 days, AGY/Codex 5h + weekly).
export const MAX_QUOTA_DISMISSALS = 400;
const PERIOD_RETENTION_MS = 60 * 24 * 60 * 60 * 1000;
const RESET_RETENTION_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

export function quotaDismissalFilePath(baseDir = orbitDir) {
  return join(baseDir, QUOTA_DISMISSAL_FILE_NAME);
}

function _inWindowRange(ms) {
  return Number.isFinite(ms) && ms >= MIN_WINDOW_MS && ms <= MAX_WINDOW_MS;
}

/**
 * Accepts ISO strings, epoch seconds, epoch milliseconds, or a Date and returns
 * epoch milliseconds, or null when the value is absent or implausible. Provider
 * payloads disagree on units (Claude/Grok/Agy reset times arrive in seconds,
 * telemetry may send milliseconds), so this is the one place that decides.
 */
export function normalizeResetToMs(value) {
  if (value == null) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return _inWindowRange(ms) ? ms : null;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    // >= 1e11 can only be milliseconds this epoch (1e11 ms ≈ 1973-03; the same
    // instant in seconds would be 1e8, i.e. 1973 in the other reading).
    const ms = value > 1e11 ? value : value * 1000;
    return _inWindowRange(ms) ? Math.round(ms) : null;
  }
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return null;
    if (/^\d+(?:\.\d+)?$/.test(text)) return normalizeResetToMs(Number(text));
    const ms = new Date(text).getTime();
    return _inWindowRange(ms) ? ms : null;
  }
  return null;
}

export function parseWindowKey(windowKey) {
  if (typeof windowKey !== 'string') return null;
  const text = windowKey.trim();
  if (!text || text.length > MAX_WINDOW_KEY_LENGTH) return null;
  const match = /^(resets|period):(\d{1,15})$/.exec(text);
  if (!match) return null;
  const atMs = Number(match[2]);
  if (!_inWindowRange(atMs)) return null;
  return { kind: match[1], atMs };
}

export function buildWindowKey(kind, value) {
  if (!QUOTA_DISMISSAL_WINDOW_KINDS.includes(kind)) return null;
  const atMs = normalizeResetToMs(value);
  if (atMs === null) return null;
  return `${kind}:${atMs}`;
}

export function windowKeyFromReset(value) {
  return buildWindowKey('resets', value);
}

export function windowKeyFromPeriodStart(value) {
  return buildWindowKey('period', value);
}

function _normalizeProvider(provider) {
  if (typeof provider !== 'string') return null;
  const text = provider.trim().toLowerCase();
  if (!text || text.length > MAX_PROVIDER_LENGTH) return null;
  return QUOTA_DISMISSAL_PROVIDERS.includes(text) ? text : null;
}

function _normalizeLimitType(limitType) {
  if (typeof limitType !== 'string') return null;
  const text = limitType.trim();
  if (!text || text.length > MAX_LIMIT_TYPE_LENGTH) return null;
  return QUOTA_DISMISSAL_LIMIT_TYPES.includes(text) ? text : null;
}

function _normalizeSurface(surface) {
  if (typeof surface !== 'string') return null;
  const text = surface.trim();
  if (!text || text.length > MAX_SURFACE_LENGTH) return null;
  return text;
}

/**
 * The one composite key. Returns null when any part is missing or malformed, so
 * callers cannot accidentally write an unbounded or half-identified record.
 */
export function buildDismissalKey(input = {}) {
  const provider = _normalizeProvider(input.provider);
  const limitType = _normalizeLimitType(input.limitType);
  const window = parseWindowKey(input.windowKey);
  if (!provider || !limitType || !window) return null;
  return `${provider}|${limitType}|${window.kind}:${window.atMs}`;
}

/**
 * Server-side validation for the dismissal endpoint. Rejects malformed or
 * unauthorized requests before any file work happens.
 */
export function validateDismissalRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, status: 400, error: 'Invalid dismissal request body' };
  }
  const provider = _normalizeProvider(body.provider);
  if (!provider) return { ok: false, status: 400, error: 'Invalid provider' };
  const limitType = _normalizeLimitType(body.limitType);
  if (!limitType) return { ok: false, status: 400, error: 'Invalid limit type' };
  const window = parseWindowKey(body.windowKey);
  if (!window) return { ok: false, status: 400, error: 'Invalid usage-window key' };
  const windowKey = `${window.kind}:${window.atMs}`;
  return {
    ok: true,
    request: {
      provider,
      limitType,
      windowKey,
      key: buildDismissalKey({ provider, limitType, windowKey }),
      surface: _normalizeSurface(body.surface),
    },
  };
}

function _readRawStore(filePath) {
  try {
    if (!existsSync(filePath)) return {};
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return {};
    const dismissals = parsed.dismissals;
    if (!dismissals || typeof dismissals !== 'object' || Array.isArray(dismissals)) return {};
    return dismissals;
  } catch {
    // A corrupt file must degrade to "nothing dismissed", never to a crash on
    // the alert path. The next dismissal rewrites it cleanly.
    return {};
  }
}

function _pruneRecord(record, now) {
  if (!record || typeof record !== 'object') return null;
  const key = buildDismissalKey(record);
  if (!key || key !== record.key) return null;
  const window = parseWindowKey(record.windowKey);
  if (!window) return null;
  const dismissedAtMs = new Date(record.dismissedAt || 0).getTime();
  if (!Number.isFinite(dismissedAtMs) || dismissedAtMs <= 0) return null;
  const retention = window.kind === 'resets'
    ? (window.atMs + RESET_RETENTION_GRACE_MS) - now
    : (window.atMs + PERIOD_RETENTION_MS) - now;
  if (retention <= 0) return null;
  if (now - dismissedAtMs > PERIOD_RETENTION_MS) return null;
  return {
    key,
    provider: record.provider,
    limitType: record.limitType,
    windowKey: record.windowKey,
    dismissedAt: new Date(dismissedAtMs).toISOString(),
    surface: _normalizeSurface(record.surface),
  };
}

function _prunedStore(dismissals, now) {
  const out = {};
  for (const [key, value] of Object.entries(dismissals)) {
    const record = _pruneRecord(value, now);
    if (!record) continue;
    if (record.key !== key) continue;
    out[key] = record;
  }
  return out;
}

function _capStore(dismissals) {
  const keys = Object.keys(dismissals);
  if (keys.length <= MAX_QUOTA_DISMISSALS) return dismissals;
  const ordered = keys
    .map(key => ({ key, at: new Date(dismissals[key].dismissedAt).getTime() }))
    .sort((a, b) => b.at - a.at)
    .slice(0, MAX_QUOTA_DISMISSALS);
  const capped = {};
  for (const entry of ordered) capped[entry.key] = dismissals[entry.key];
  return capped;
}

/**
 * Read-only view. Never writes: the file is pruned on the write path only, so a
 * GET can never mutate state (and the hot-path gate can keep treating this as a
 * read-shaped function reached by a GET route).
 */
export function readQuotaDismissals({ filePath = quotaDismissalFilePath(), now = Date.now() } = {}) {
  const pruned = _prunedStore(_readRawStore(filePath), now);
  return {
    records: Object.values(pruned).sort((a, b) => String(b.dismissedAt).localeCompare(String(a.dismissedAt))),
    byKey: pruned,
  };
}

export function isQuotaWarningDismissed(input = {}, { filePath = quotaDismissalFilePath(), now = Date.now() } = {}) {
  const key = buildDismissalKey(input);
  if (!key) return false;
  const store = _prunedStore(_readRawStore(filePath), now);
  return Object.prototype.hasOwnProperty.call(store, key);
}

/**
 * Write path. Merges the new record into the pruned store and rewrites the file
 * atomically (temp + rename) so a crash mid-write cannot leave a half record.
 */
export function recordQuotaDismissal(input = {}, { filePath = quotaDismissalFilePath(), now = Date.now(), surface = null } = {}) {
  const key = buildDismissalKey(input);
  if (!key) throw new Error('Invalid dismissal record');
  const record = _pruneRecord({
    key,
    provider: input.provider,
    limitType: input.limitType,
    windowKey: input.windowKey,
    dismissedAt: new Date(now).toISOString(),
    surface: surface || input.surface || null,
  }, now);
  if (!record) throw new Error('Invalid dismissal record');
  const store = _capStore({ ..._prunedStore(_readRawStore(filePath), now), [key]: record });
  const payload = JSON.stringify({ version: QUOTA_DISMISSAL_STORE_VERSION, dismissals: store }, null, 2);
  const dir = dirname(filePath);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const tempPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tempPath, payload);
  renameSync(tempPath, filePath);
  return record;
}
