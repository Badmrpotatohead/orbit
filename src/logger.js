// ============================================================
// Orbit — File Logger
// ============================================================
// Writes to the canonical Orbit log file in append mode.
// All writes are synchronous to avoid interleaving under load.

import { randomUUID } from 'node:crypto';
import { appendFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { orbitDir, orbitLog, logsDir, coordinatorLog } from './paths.js';
import { redact } from './redact.js';

const mcpOpsLog = join(orbitDir, 'mcp-operations.log');
const mcpTraceMaxEvents = 200;
const mcpTraceEvents = [];

const LOG_MAX_BYTES = 15 * 1024 * 1024; // 15 MB
const LOG_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
// Retain enough rotated main-log history to investigate a same-day incident,
// while bounding disk use even during a burst.  Age is deliberately longer
// than 24h so a line from the previous day is not pruned at its exact boundary.
const ORBIT_LOG_ROTATED_KEEP = 48;
const ORBIT_LOG_ROTATED_MAX_AGE_MS = 30 * 60 * 60 * 1000; // 30 hours
const ORBIT_LOG_PREVIOUS_BOOT = `${orbitLog}.1`;
let _ageCheckDone = false;
let _mcpAgeCheckDone = false;

function pruneOldLogs(logPath, keep = 1, maxAgeMs = null, now = Date.now()) {
  try {
    const dir = dirname(logPath);
    const baseName = basename(logPath);
    const pattern = new RegExp(`^${baseName.replace(/\./g, '\\.')}\\.\\d{4}-\\d{2}-\\d{2}T\\d{2}-\\d{2}-\\d{2}-\\d+Z\\.old$`);
    const old = readdirSync(dir).filter(f => pattern.test(f)).sort(); // ISO timestamps sort lexically — oldest first
    const expired = Number.isFinite(maxAgeMs)
      ? old.filter((file) => {
        try { return now - statSync(join(dir, file)).mtimeMs > maxAgeMs; }
        catch { return false; }
      })
      : [];
    const retained = old.filter((file) => !expired.includes(file));
    const toDelete = [...new Set([...expired, ...retained.slice(0, Math.max(0, retained.length - keep))])];
    for (const f of toDelete) {
      try { unlinkSync(join(dir, f)); } catch { /* swallow — non-fatal */ }
    }
  } catch {
    /* swallow — pruning failure must never crash logging */
  }
}

export function pruneOrbitLogFamilies(keep = ORBIT_LOG_ROTATED_KEEP) {
  pruneOldLogs(orbitLog, keep, ORBIT_LOG_ROTATED_MAX_AGE_MS);
  pruneOldLogs(mcpOpsLog, keep);
}

/**
 * Returns the absolute path to the Orbit log file.
 * @returns {string}
 */
export function getLogPath() {
  return orbitLog;
}

/**
 * Start each desktop boot with a fresh active log without destroying the last
 * boot's comparison evidence. The active file is independently capped at
 * 15 MiB by log(); exactly one boot generation is retained as orbit.log.1.
 */
export function rotateOrbitLogForBoot() {
  try {
    if (!existsSync(orbitLog) || statSync(orbitLog).size === 0) {
      return { rotated: false, active: orbitLog, previous: ORBIT_LOG_PREVIOUS_BOOT };
    }
    if (existsSync(ORBIT_LOG_PREVIOUS_BOOT)) unlinkSync(ORBIT_LOG_PREVIOUS_BOOT);
    renameSync(orbitLog, ORBIT_LOG_PREVIOUS_BOOT);
    return { rotated: true, active: orbitLog, previous: ORBIT_LOG_PREVIOUS_BOOT };
  } catch (error) {
    return {
      rotated: false,
      active: orbitLog,
      previous: ORBIT_LOG_PREVIOUS_BOOT,
      error: error?.message || String(error),
    };
  }
}

/**
 * Append a line to the log file.
 * Creates the Orbit data directory and orbit.log if they don't exist.
 * Timestamps every line as [YYYY-MM-DD HH:mm:ss].
 * Never throws — logging failures are silently swallowed.
 *
 * @param {string} message
 */
export function describeRouteException(error) {
  if (error instanceof Error) {
    return {
      message: String(error.message || error.name || 'unknown error'),
      stack: error.stack ? String(error.stack) : null,
    };
  }
  if (typeof error === 'string' && error.trim()) {
    return { message: error, stack: null };
  }
  return { message: 'unknown error', stack: null };
}

export function logRouteException(route, error, { rowId = null } = {}) {
  const diagnosticId = `rte-${randomUUID()}`;
  const { message, stack } = describeRouteException(error);
  const rowPart = rowId == null || rowId === '' ? '' : ` row=${rowId}`;
  log(`[${route}] diagnostic=${diagnosticId}${rowPart} ${message}${stack ? `\n${stack}` : ''}`);
  return { diagnosticId, message, stack };
}

export function log(message) {
  try {
    if (!_ageCheckDone) {
      _ageCheckDone = true;
      try {
        const stat = statSync(orbitLog);
        if (Date.now() - stat.mtimeMs > LOG_MAX_AGE_MS) {
          const ts = new Date().toISOString().replace(/[:.]/g, '-');
          renameSync(orbitLog, `${orbitLog}.${ts}.old`);
          pruneOldLogs(orbitLog, ORBIT_LOG_ROTATED_KEEP, ORBIT_LOG_ROTATED_MAX_AGE_MS);
        }
      } catch { /* file may not exist or stat failed — skip */ }
    }
    const safe = redact(typeof message === 'string' ? message : String(message));
    const now = new Date();
    const ts = now.getFullYear()
      + '-' + String(now.getMonth() + 1).padStart(2, '0')
      + '-' + String(now.getDate()).padStart(2, '0')
      + ' ' + String(now.getHours()).padStart(2, '0')
      + ':' + String(now.getMinutes()).padStart(2, '0')
      + ':' + String(now.getSeconds()).padStart(2, '0');
    mkdirSync(orbitDir, { recursive: true });
    try {
      const { size } = statSync(orbitLog);
      if (size >= LOG_MAX_BYTES) {
        const ts = new Date().toISOString().replace(/[:.]/g, '-');
        renameSync(orbitLog, `${orbitLog}.${ts}.old`);
        pruneOldLogs(orbitLog, ORBIT_LOG_ROTATED_KEEP, ORBIT_LOG_ROTATED_MAX_AGE_MS);
      }
    } catch {
      // File doesn't exist yet or stat/rename failed — fall through and append
    }
    appendFileSync(orbitLog, `[${ts}] ${safe}\n`, 'utf8');
  } catch {
    // Never crash the server because of a logging failure
  }
}

/**
 * Returns the current log file size.
 * @returns {{ bytes: number, mb: number }}
 */
export function getLogSize() {
  try {
    const { size } = statSync(orbitLog);
    return { bytes: size, mb: Math.round((size / (1024 * 1024)) * 10) / 10 };
  } catch {
    return { bytes: 0, mb: 0 };
  }
}

/**
 * Truncate the log file (orbit logs --clear).
 */
export function clearLog() {
  try {
    mkdirSync(orbitDir, { recursive: true });
    writeFileSync(orbitLog, '', 'utf8');
  } catch {
    // ignore
  }
}

/**
 * Append a structured line to the MCP operations log file.
 * @param {string} toolName  e.g. 'orbit_write_file'
 * @param {string} scope     e.g. 'project:orbit' or 'global'
 * @param {string} filepath  absolute or relative path written to
 * @param {number} sizeBytes byte length of content written
 * @param {string} source    e.g. 'session:local' or 'mcp'
 */
export function logMcpOp(toolName, scope, filepath, sizeBytes, source) {
  try {
    if (!_mcpAgeCheckDone) {
      _mcpAgeCheckDone = true;
      try {
        const stat = statSync(mcpOpsLog);
        if (Date.now() - stat.mtimeMs > LOG_MAX_AGE_MS) {
          const ts = new Date().toISOString().replace(/[:.]/g, '-');
          renameSync(mcpOpsLog, `${mcpOpsLog}.${ts}.old`);
          pruneOldLogs(mcpOpsLog, 1);
        }
      } catch { /* skip */ }
    }
    const safeFilepath = redact(filepath);
    mkdirSync(orbitDir, { recursive: true });
    try {
      const { size } = statSync(mcpOpsLog);
      if (size >= LOG_MAX_BYTES) {
        const ts = new Date().toISOString().replace(/[:.]/g, '-');
        renameSync(mcpOpsLog, `${mcpOpsLog}.${ts}.old`);
        pruneOldLogs(mcpOpsLog, 1);
      }
    } catch { /* skip */ }
    const ts = new Date().toISOString();
    appendFileSync(mcpOpsLog, `[${ts}] [${toolName}] [${scope}] [${safeFilepath}] [${sizeBytes}] [${source}]\n`, 'utf8');
  } catch {
    // Never crash on logging failure
  }
}

/**
 * Returns the absolute path to the MCP operations log.
 * @returns {string}
 */
export function getMcpOpsLogPath() {
  return mcpOpsLog;
}

// ── Coordinator log (F1) ─────────────────────────────────────────────────────
// Dual-write: coordinator.log (5 MB rotation, 2 kept) + main orbit.log.

const COORD_LOG_MAX_BYTES = 5 * 1024 * 1024;
const COORD_LOG_KEEP = 2;

/**
 * Log a coordinator event to both ~/.orbit/logs/coordinator.log (with rotation)
 * and the main orbit.log with a [coordinator] prefix.
 * Never throws.
 * @param {string} message
 */
export function logCoordinator(message) {
  try {
    mkdirSync(logsDir, { recursive: true });
    const safe = redact(typeof message === 'string' ? message : String(message));
    const now = new Date();
    const ts = now.getFullYear()
      + '-' + String(now.getMonth() + 1).padStart(2, '0')
      + '-' + String(now.getDate()).padStart(2, '0')
      + ' ' + String(now.getHours()).padStart(2, '0')
      + ':' + String(now.getMinutes()).padStart(2, '0')
      + ':' + String(now.getSeconds()).padStart(2, '0');
    try {
      const { size } = statSync(coordinatorLog);
      if (size >= COORD_LOG_MAX_BYTES) {
        const rotTs = new Date().toISOString().replace(/[:.]/g, '-');
        renameSync(coordinatorLog, `${coordinatorLog}.${rotTs}.old`);
        pruneOldLogs(coordinatorLog, COORD_LOG_KEEP);
      }
    } catch { /* file doesn't exist yet — skip */ }
    appendFileSync(coordinatorLog, `[${ts}] ${safe}\n`, 'utf8');
  } catch { /* never crash on logging failure */ }
  log(`[coordinator] ${message}`);
}

// ── Server log pruning (F3) ───────────────────────────────────────────────────
// Retain a full incident window in the active file.  Rotation bounds its size;
// this pass only removes entries older than the retention window.  It also
// recognizes Electron's ISO-T timestamps so [main-crash]/[main-exit] evidence
// appended directly by electron/main.js is never discarded as malformed.

const PRUNE_WINDOW_MS = 30 * 60 * 60 * 1000;      // 30 hours (upper bound on age)
const PRUNE_OOM_GUARD = 500 * 1024 * 1024;        // 500 MB — skip if larger
const PRUNE_TMP_SUFFIX = '.prune-tmp';

/**
 * Prune orbit.log to the last 30 hours of entries.
 * Runs asynchronously; never crashes the caller.
 * @returns {Promise<void>}
 */
export async function pruneOrbitLogByAge() {
  const tmpPath = orbitLog + PRUNE_TMP_SUFFIX;
  try {
    let stat;
    try { stat = statSync(orbitLog); } catch { return; } // file absent
    if (stat.size === 0) return;
    if (stat.size > PRUNE_OOM_GUARD) {
      process.stderr.write(`[orbit-prune] orbit.log is ${Math.round(stat.size / 1024 / 1024)}MB — exceeds OOM guard, skipping\n`);
      return;
    }

    const cutoff = Date.now() - PRUNE_WINDOW_MS;
    let writeStream;
    try {
      writeStream = createWriteStream(tmpPath, { encoding: 'utf8' });
    } catch (err) {
      process.stderr.write(`[orbit-prune] cannot create temp file: ${err.message}\n`);
      return;
    }

    let readStream;
    try {
      readStream = createReadStream(orbitLog, { encoding: 'utf8' });
    } catch (err) {
      try { writeStream.destroy(); } catch { /* ignore */ }
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
      process.stderr.write(`[orbit-prune] cannot read orbit.log (locked?): ${err.message}\n`);
      return;
    }

    readStream.on('error', (err) => {
      process.stderr.write(`[orbit-prune] read stream error (contention?): ${err.message} — aborting cycle\n`);
    });

    const rl = createInterface({ input: readStream, crlfDelay: Infinity });
    let within = [];        // lines inside the time window, in file order
    let droppedOld = 0;     // discarded: no timestamp or older than the window

    try {
      for await (const line of rl) {
        const m = line.match(/^\[(\d{4}-\d{2}-\d{2})([ T])(\d{2}:\d{2}:\d{2})/);
        if (!m) { droppedOld++; continue; } // no valid timestamp — discard (handles partial lines)
        const [yr, mo, dy] = m[1].split('-').map(Number);
        const [hr, mn, sc] = m[3].split(':').map(Number);
        // log() writes local timestamps with a space; Electron writes direct
        // crash/exit evidence in UTC ISO form with T and Z.
        const lineMs = m[2] === 'T'
          ? Date.UTC(yr, mo - 1, dy, hr, mn, sc)
          : new Date(yr, mo - 1, dy, hr, mn, sc).getTime();
        if (lineMs < cutoff) { droppedOld++; continue; }
        within.push(line);
      }
    } catch (readErr) {
      try { writeStream.destroy(); } catch { /* ignore */ }
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
      process.stderr.write(`[orbit-prune] read error: ${readErr.message}\n`);
      return;
    }

    const keptLines = within;
    const kept = keptLines.length;
    const dropped = droppedOld + (within.length - kept);

    try {
      await new Promise((resolve, reject) => {
        writeStream.write(keptLines.length ? keptLines.join('\n') + '\n' : '');
        writeStream.end((err) => (err ? reject(err) : resolve()));
      });
    } catch (writeErr) {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
      process.stderr.write(`[orbit-prune] write error (disk full?): ${writeErr.message}\n`);
      return;
    }

    try {
      renameSync(tmpPath, orbitLog);
    } catch (renameErr) {
      try { unlinkSync(tmpPath); } catch { /* ignore */ }
      process.stderr.write(`[orbit-prune] rename failed (locked?): ${renameErr.message} — aborting cycle\n`);
      return;
    }

    log(`[orbit-prune] pruned orbit.log — kept=${kept} dropped=${dropped} (30-hour window)`);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* ignore */ }
    process.stderr.write(`[orbit-prune] unexpected error: ${err.message}\n`);
  }
}

function normalizeMcpTraceSessionId(sessionId) {
  const value = typeof sessionId === 'string' ? sessionId.trim() : String(sessionId ?? '').trim();
  return value || 'none';
}

function normalizeMcpTraceMethod(method) {
  const value = typeof method === 'string' ? method.trim() : '';
  if (value === 'initialize') return 'initialize';
  if (value === 'notifications/initialized') return 'notifications/initialized';
  if (value === 'resources/list') return 'resources/list';
  if (value === 'tools/list') return 'tools/list';
  if (value === 'tools/call') return 'tools/call';
  if (value === 'ping') return 'ping';
  if (!value) return 'other';
  if (value.startsWith('notifications/')) return 'notifications/other';
  return 'other';
}

function normalizeMcpTraceText(value, maxLen = 48) {
  const text = typeof value === 'string' ? value.trim() : String(value ?? '').trim();
  if (!text) return null;
  return text.length > maxLen ? `${text.slice(0, maxLen - 1)}…` : text;
}

function normalizeMcpTraceAuth(auth) {
  const value = typeof auth === 'string' ? auth.trim() : '';
  if (value === 'oauth-jwt-accepted') return value;
  if (value === 'orbit-bearer-accepted') return value;
  if (value === 'dev-bypass-accepted') return value;
  if (value === 'pending') return value;
  if (value === 'unauthenticated') return value;
  if (value === 'rejected') return value;
  return value || 'unknown';
}

function formatMcpTraceLine(event) {
  const parts = [
    `[mcp-trace] remote phase=${event.phase}`,
    `session=${event.sessionId}`,
    `method=${event.method}`,
    `auth=${event.auth}`,
    `status=${event.status}`,
  ];
  if (event.wwwAuthenticate) parts.push('www-authenticate=present');
  if (event.clientName) parts.push(`client=${event.clientName}`);
  if (event.clientVersion) parts.push(`version=${event.clientVersion}`);
  if (event.requestId) parts.push(`requestId=${event.requestId}`);
  if (event.query) parts.push(`query=${event.query}`);
  if (event.filter) parts.push(`filter=${event.filter}`);
  if (typeof event.toolCount === 'number') parts.push(`toolCount=${event.toolCount}`);
  if (event.toolName) parts.push(`tool=${event.toolName}`);
  if (event.errorCode) parts.push(`errorCode=${event.errorCode}`);
  if (event.errorShape) parts.push(`errorShape=${event.errorShape}`);
  if (event.note) parts.push(`note=${event.note}`);
  return parts.join(' ');
}

export function recordMcpTraceEvent(event) {
  try {
    const normalized = {
      timestamp: new Date().toISOString(),
      phase: normalizeMcpTraceText(event?.phase, 16) || 'unknown',
      sessionId: normalizeMcpTraceSessionId(event?.sessionId),
      method: normalizeMcpTraceMethod(event?.method),
      auth: normalizeMcpTraceAuth(event?.auth),
      status: Number.isFinite(event?.status) ? event.status : Number.parseInt(event?.status, 10) || 0,
      wwwAuthenticate: event?.wwwAuthenticate === true,
      clientName: normalizeMcpTraceText(event?.clientName, 32),
      clientVersion: normalizeMcpTraceText(event?.clientVersion, 24),
      requestId: normalizeMcpTraceText(event?.requestId, 32),
      query: normalizeMcpTraceText(event?.query, 64),
      filter: normalizeMcpTraceText(event?.filter, 96),
      toolCount: Number.isFinite(event?.toolCount) ? event.toolCount : null,
      toolName: normalizeMcpTraceText(event?.toolName, 48),
      errorCode: normalizeMcpTraceText(event?.errorCode, 32),
      errorShape: normalizeMcpTraceText(event?.errorShape, 96),
      note: normalizeMcpTraceText(event?.note, 48),
    };

    mcpTraceEvents.push(normalized);
    if (mcpTraceEvents.length > mcpTraceMaxEvents) {
      mcpTraceEvents.splice(0, mcpTraceEvents.length - mcpTraceMaxEvents);
    }

    log(formatMcpTraceLine(normalized));
  } catch {
    // Never crash on trace logging failure.
  }
}

export function getRecentMcpTraceEvents(limit = 100) {
  const count = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.trunc(limit))) : 100;
  return mcpTraceEvents.slice(-count);
}
