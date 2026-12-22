import { stat as statAsync } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { execGitInWorker } from './git-executor.js';

const AUDIT_TIME_ZONE = 'America/New_York';

const ET_PARTS_FORMATTER = new Intl.DateTimeFormat('en-CA', {
  timeZone: AUDIT_TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

const ET_OFFSET_FORMATTER = new Intl.DateTimeFormat('en-US', {
  timeZone: AUDIT_TIME_ZONE,
  timeZoneName: 'shortOffset',
});

const timestampCache = new Map();
const inflightTimestampRequests = new Map();

// ── git subprocess concurrency cap ───────────────────────────
// `git log` is spawned per audit file to read the commit time. The
// /audits list has many rows; without a cap, opening the Audit Center
// spawned one `git log` per audit ALL AT ONCE — a process storm that
// froze the machine (regression from prompt #2178). Every git spawn now
// goes through this 3-slot gate, so at most 3 run concurrently and the
// rest queue. The /audits list also no longer AWAITS git at all (it
// warms in the background) — see getAuditTimestampDisplay.
const GIT_MAX_CONCURRENT = 3;
let _gitActive = 0;
const _gitWaiters = [];

function _acquireGitSlot() {
  if (_gitActive < GIT_MAX_CONCURRENT) {
    _gitActive++;
    return Promise.resolve();
  }
  return new Promise((res) => _gitWaiters.push(res));
}

function _releaseGitSlot() {
  const next = _gitWaiters.shift();
  if (next) {
    next(); // hand the slot straight to the next waiter
  } else {
    _gitActive--;
  }
}

function _normalizeFilePath(filePath) {
  const text = String(filePath || '').trim();
  return text ? resolve(text) : '';
}

function _cacheKey(filePath, statInfo) {
  const normalized = _normalizeFilePath(filePath);
  const sig = statInfo?.fileMtimeMs != null || statInfo?.fileSize != null
    ? `${statInfo.fileMtimeMs ?? 'missing'}:${statInfo.fileSize ?? 'missing'}`
    : 'missing';
  return `${normalized}::${sig}`;
}

function _formatOffset(date) {
  try {
    const parts = ET_OFFSET_FORMATTER.formatToParts(date);
    const raw = parts.find(part => part.type === 'timeZoneName')?.value || '';
    const match = raw.match(/^(?:GMT|UTC)([+-])(\d{1,2})(?::?(\d{2}))?$/i);
    if (!match) return null;
    const hours = match[2].padStart(2, '0');
    const minutes = (match[3] || '00').padStart(2, '0');
    return `${match[1]}${hours}:${minutes}`;
  } catch {
    return null;
  }
}

function _formatEtIso(date) {
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) return null;
  try {
    const parts = ET_PARTS_FORMATTER.formatToParts(date);
    const values = {};
    for (const part of parts) {
      if (part.type !== 'literal') values[part.type] = part.value;
    }
    const offset = _formatOffset(date);
    if (!values.year || !values.month || !values.day || !values.hour || !values.minute || !values.second || !offset) {
      return null;
    }
    return `${values.year}-${values.month}-${values.day}T${values.hour}:${values.minute}:${values.second}${offset}`;
  } catch {
    return null;
  }
}

async function _readFileStat(filePath) {
  try {
    const stat = await statAsync(filePath);
    return {
      fileMtimeMs: Math.trunc(stat.mtimeMs),
      fileSize: stat.size,
    };
  } catch {
    return {
      fileMtimeMs: null,
      fileSize: null,
    };
  }
}

async function _readGitCommitIso(filePath, projectPath) {
  const normalizedFile = _normalizeFilePath(filePath);
  const normalizedProject = _normalizeFilePath(projectPath);
  if (!normalizedProject) return null;

  const rel = relative(normalizedProject, normalizedFile);
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return null;
  const gitPath = rel.split(sep).join('/');

  await _acquireGitSlot();
  try {
    const result = await execGitInWorker(normalizedProject, ['log', '-1', '--format=%aI', '--', gitPath], {
      encoding: 'utf8',
      timeout: 5_000,
      windowsHide: process.platform === 'win32',
      label: 'audit-timestamp',
    });
    const iso = String(result.stdout || '').trim();
    if (!iso) return null;
    const parsed = new Date(iso);
    return _formatEtIso(parsed);
  } catch {
    return null;
  } finally {
    _releaseGitSlot();
  }
}

/** mtime-based timestamp — cheap, no subprocess. */
function _mtimeFallback(statInfo) {
  if (statInfo?.fileMtimeMs != null) {
    const mtimeIso = _formatEtIso(new Date(statInfo.fileMtimeMs));
    if (mtimeIso) {
      return {
        timestampIso: mtimeIso,
        timestampSource: 'mtime',
        timestampMs: statInfo.fileMtimeMs,
      };
    }
  }
  return {
    timestampIso: 'Unknown time',
    timestampSource: 'unknown',
    timestampMs: null,
  };
}

/**
 * Full resolution: git commit time, falling back to mtime. Result is
 * cached keyed on path+mtime+size. Concurrent callers for the same key
 * share one in-flight promise.
 */
async function _resolveAuditTimestamp(filePath, projectPath, statInfo, key) {
  const cached = timestampCache.get(key);
  if (cached) return cached;

  const inflight = inflightTimestampRequests.get(key);
  if (inflight) return inflight;

  const promise = (async () => {
    const gitIso = await _readGitCommitIso(filePath, projectPath);
    if (gitIso) {
      return {
        timestampIso: gitIso,
        timestampSource: 'git',
        timestampMs: Date.parse(gitIso) || null,
      };
    }
    return _mtimeFallback(statInfo);
  })();

  inflightTimestampRequests.set(key, promise);
  try {
    const resolved = await promise;
    timestampCache.set(key, resolved);
    return resolved;
  } finally {
    inflightTimestampRequests.delete(key);
  }
}

/**
 * Resolve the display timestamp for an audit file.
 *
 * @param {string} filePath
 * @param {string} projectPath
 * @param {{ allowGit?: boolean }} [opts]
 *   allowGit (default true): when true, await the `git log` lookup.
 *   Set FALSE for the /audits LIST endpoint — it must never block on a
 *   per-row subprocess. With allowGit:false this returns the cached git
 *   value if one exists, otherwise the cheap mtime fallback immediately,
 *   and kicks off a background, concurrency-capped git warm so the next
 *   list load shows the accurate commit time.
 */
export async function getAuditTimestampDisplay(filePath, projectPath, opts = {}) {
  const { allowGit = true } = opts;
  const normalizedFile = _normalizeFilePath(filePath);
  if (!normalizedFile) {
    return { timestampIso: 'Unknown time', timestampSource: 'unknown', timestampMs: null };
  }

  const statInfo = await _readFileStat(normalizedFile);
  const key = _cacheKey(normalizedFile, statInfo);

  const cached = timestampCache.get(key);
  if (cached) return cached;

  if (allowGit) {
    return _resolveAuditTimestamp(normalizedFile, projectPath, statInfo, key);
  }

  // List path: never await git. Warm the cache in the background
  // (deduped via the in-flight map, throttled by the git slot gate).
  if (!inflightTimestampRequests.has(key)) {
    _resolveAuditTimestamp(normalizedFile, projectPath, statInfo, key)
      .catch(() => { /* background warm — failures are non-fatal */ });
  }
  return _mtimeFallback(statInfo);
}

export function invalidateAuditTimestampCache(filePath) {
  const normalized = _normalizeFilePath(filePath);
  if (!normalized) return;

  for (const key of timestampCache.keys()) {
    if (key.startsWith(`${normalized}::`)) timestampCache.delete(key);
  }

  for (const key of inflightTimestampRequests.keys()) {
    if (key.startsWith(`${normalized}::`)) inflightTimestampRequests.delete(key);
  }
}
