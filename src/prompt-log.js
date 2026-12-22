import { createWriteStream, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as nodeFsSync from 'node:fs';
import { open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { log } from './logger.js';
import { promptLogsDir } from './paths.js';
import { getDb } from './queue.js';
import { _stripCodexPtyControls } from './codex-stream.js';
import { redactVaultSecrets } from './vault-redaction.js';
import {
  appendPtyGeometryEvent,
  normalizePtySize,
  ptyGeometrySidecarPath,
} from './pty-capture-geometry.js';

const PROMPT_LOG_RETENTION_PER_PROJECT = 40;
const PROMPT_LOG_TRUNCATE_BYTES = 100 * 1024;
const PROMPT_LOG_SLICE_BYTES = 50 * 1024;
const PROMPT_LOG_MAX_FILE_BYTES = 5 * 1024 * 1024;
const PROMPT_LOG_MAX_BYTES_PER_PROJECT = 60 * 1024 * 1024;
const PROMPT_LOG_MAX_TOTAL_BYTES = 1024 * 1024 * 1024;
const PROMPT_LOG_PER_PROJECT_FLOOR = 10;
export const PROMPT_LOG_ARTIFACT_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;
export const PROMPT_LOG_ARTIFACT_MAX_TOTAL_BYTES = 500 * 1024 * 1024;
const PROMPT_LOG_TZ = 'America/New_York';
const PROMPT_LOG_QUEUE_ID_RE = /--q(\d+)/;
const PROMPT_LOG_CLEAN_SUFFIX = '.clean.log';
const PROMPT_LOG_STATUS_REPEAT_MS = 30 * 1000;
const PROMPT_LOG_FINAL_VERBATIM_LINES = 200;
export const PROMPT_LOG_CLEAN_RECORD_HIGH_WATER = 4_096;
export const PROMPT_LOG_CLEAN_RECORD_TARGET = 2_048;
export const PROMPT_LOG_CLEAN_BUFFER_HIGH_WATER_BYTES = 4 * 1024 * 1024;
export const PROMPT_LOG_CLEAN_BUFFER_TARGET_BYTES = 2 * 1024 * 1024;
const PROMPT_LOG_CLEAN_HEAD_RECORDS = 256;
const PROMPT_LOG_CLEAN_MAX_LINE_BYTES = 64 * 1024;
const PROMPT_LOG_CLEAN_RECORD_OVERHEAD_BYTES = 96;
const TIME_FORMATTER = new Intl.DateTimeFormat('en-US', {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
  timeZone: PROMPT_LOG_TZ,
});

function _bufferValue(source, existing, sourceLength, index) {
  if (index < sourceLength) return source[index];
  if (index === sourceLength) return -1;
  return existing[index - sourceLength - 1];
}

// Return the part of source that was not already written at the end of existing.
// The PTY scrollback snapshot is a bounded tail, while the replay file normally
// contains the full stream. KMP keeps the one-time final merge linear in both
// buffers and avoids duplicating the tail during finalization.
function _unseenBufferSuffix(existing, source) {
  if (!source.length || existing.includes(source)) return Buffer.alloc(0);
  const sourceLength = source.length;
  const totalLength = sourceLength + 1 + existing.length;
  const prefix = new Uint32Array(totalLength);
  let matched = 0;
  for (let index = 1; index < totalLength; index += 1) {
    const value = _bufferValue(source, existing, sourceLength, index);
    while (matched > 0 && value !== _bufferValue(source, existing, sourceLength, matched)) {
      matched = prefix[matched - 1];
    }
    if (value === _bufferValue(source, existing, sourceLength, matched)) matched += 1;
    prefix[index] = matched;
  }
  return source.subarray(Math.min(matched, sourceLength));
}

function _lastCompleteReportBytes(source) {
  const open = Buffer.from('<completion_report>');
  const close = Buffer.from('</completion_report>');
  const start = source.lastIndexOf(open);
  if (start < 0) return Buffer.alloc(0);
  const end = source.indexOf(close, start + open.length);
  if (end < 0) return Buffer.alloc(0);
  return source.subarray(start, end + close.length);
}

function _safeSegment(value, fallback) {
  const text = String(value ?? '').trim();
  const cleaned = text.replace(/[<>:"/\\|?*\u0000-\u001F]/g, '_');
  return cleaned || fallback;
}

function _formatTime(date = new Date()) {
  return TIME_FORMATTER.format(date);
}

function _resolveLogsDir(logsRoot = promptLogsDir) {
  return join(logsRoot, 'prompts');
}

function _resolvePromptLogPath(promptNumber, queueId, logsRoot = promptLogsDir) {
  const dir = _resolveLogsDir(logsRoot);
  return join(
    dir,
    `${_safeSegment(promptNumber, 'unknown')}-${_safeSegment(queueId, `queue-${Date.now()}`)}.log`
  );
}

function _resolvePromptCleanLogPath(promptNumber, queueId, logsRoot = promptLogsDir) {
  return _resolvePromptLogPath(promptNumber, queueId, logsRoot).replace(/\.log$/i, PROMPT_LOG_CLEAN_SUFFIX);
}

function _stripPromptCleanNoise(text) {
  const cleaned = _stripCodexPtyControls(String(text || ''))
    .replace(/^\s*\S+ (?:low|medium|high) · .*$/gm, '')
    .replace(/\n{3,}/g, '\n\n');
  const trimmed = cleaned.trim();
  if (!trimmed) return '';
  if (/^[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏◦•]+$/.test(trimmed)) return '';
  if (/^\[0\s*q(?:\s*)?$/i.test(trimmed)) return '';
  return cleaned;
}

function _isVerbatimPromptLogLine(line, inCompletionReport) {
  return inCompletionReport
    || /<\/?completion_report>/i.test(line)
    || /\b(?:ERROR|FAILED|Exception)\b|^\s*at\s+.+\(.+?:\d+:\d+\)|^\s*at\s+\S+/i.test(line)
    || /(?:^|\s)(?:git\s|git\.exe\s|\$\s*git\s)/i.test(line);
}

function _statusKey(line) {
  const compact = String(line || '').replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|m|h)\b/gi, '#').trim();
  return /^(?:working|thinking|running|processing|waiting|loading)(?:\b|\s|\()/i.test(compact) ? compact : null;
}

function _boundedPromptLogLine(value) {
  const line = String(value ?? '');
  const source = Buffer.from(line, 'utf8');
  if (source.byteLength <= PROMPT_LOG_CLEAN_MAX_LINE_BYTES) {
    return { line, clippedBytes: 0 };
  }
  const suffix = Buffer.from(' [clean-log line clipped; full timestamped log remains on disk]', 'utf8');
  const prefixBytes = Math.max(0, PROMPT_LOG_CLEAN_MAX_LINE_BYTES - suffix.byteLength);
  let prefix = source.subarray(0, prefixBytes).toString('utf8');
  if (prefix.endsWith('\uFFFD')) prefix = prefix.slice(0, -1);
  return {
    line: `${prefix}${suffix.toString('utf8')}`,
    clippedBytes: source.byteLength - prefixBytes,
  };
}

function _promptLogRecordBytes(record) {
  return Buffer.byteLength(String(record?.line ?? ''), 'utf8') + PROMPT_LOG_CLEAN_RECORD_OVERHEAD_BYTES;
}

function _compactPromptLogRecords(records) {
  const head = [];
  const tail = [];
  let retainedBytes = 0;
  const headByteBudget = Math.floor(PROMPT_LOG_CLEAN_BUFFER_TARGET_BYTES / 4);

  for (let index = 0; index < records.length && head.length < PROMPT_LOG_CLEAN_HEAD_RECORDS; index += 1) {
    const record = records[index];
    const bytes = _promptLogRecordBytes(record);
    if (head.length > 0 && retainedBytes + bytes > headByteBudget) break;
    head.push(record);
    retainedBytes += bytes;
  }

  for (let index = records.length - 1; index >= head.length; index -= 1) {
    if (head.length + tail.length >= PROMPT_LOG_CLEAN_RECORD_TARGET) break;
    const record = records[index];
    const bytes = _promptLogRecordBytes(record);
    if (retainedBytes + bytes > PROMPT_LOG_CLEAN_BUFFER_TARGET_BYTES) continue;
    tail.push(record);
    retainedBytes += bytes;
  }
  tail.reverse();
  const compacted = [...head, ...tail];
  return {
    records: compacted,
    bytes: retainedBytes,
    omitted: Math.max(0, records.length - compacted.length),
  };
}

// The raw writer is intentionally separate from this formatter. Callers still hand
// the original PTY bytes to activity/acceptance before this code ever sees them.
export function coalescePromptLogLines(records, { repeatWindowMs = PROMPT_LOG_STATUS_REPEAT_MS } = {}) {
  const entries = [];
  let inCompletionReport = false;
  let lastRepaint = null;
  const recentStatus = new Map();

  for (const record of records) {
    const line = _stripPromptCleanNoise(record?.line);
    if (!line) continue;
    const at = Number(record?.at) || Date.now();
    const protectedLine = _isVerbatimPromptLogLine(line, inCompletionReport);
    const entry = { line, at, protectedLine, repaint: !!record?.repaint };
    entries.push(entry);
    const index = entries.length - 1;

    if (!protectedLine && entry.repaint && lastRepaint !== null && entries[lastRepaint] && Math.floor(entries[lastRepaint].at / 1000) === Math.floor(at / 1000)) {
      entries[lastRepaint] = entry;
      entries.pop();
    } else {
      lastRepaint = entry.repaint && !protectedLine ? index : null;
    }

    const key = protectedLine ? null : _statusKey(line);
    if (key) {
      const prior = recentStatus.get(key);
      if (prior && at - prior.at < repeatWindowMs && entries[prior.index]) {
        prior.count += 1;
        prior.at = at;
        entries[prior.index].line = `${line} (repeated x${prior.count})`;
        entries[index] = null;
        if (lastRepaint === index) lastRepaint = prior.index;
      } else {
        recentStatus.set(key, { index, at, count: 1 });
      }
    }
    if (/<completion_report>/i.test(line)) inCompletionReport = true;
    if (/<\/completion_report>/i.test(line)) inCompletionReport = false;
  }

  // The tail is diagnostic evidence. Re-add it as received (after ANSI removal),
  // even when it is a repaint/status line that the normal view would collapse.
  const tail = records.slice(-PROMPT_LOG_FINAL_VERBATIM_LINES)
    .map(record => _stripPromptCleanNoise(record?.line))
    .filter(Boolean);
  const result = entries.filter(Boolean).map(entry => entry.line);
  if (tail.length) {
    const tailStart = Math.max(0, records.length - PROMPT_LOG_FINAL_VERBATIM_LINES);
    const alreadyTail = records.slice(tailStart).every((record, index) => result.includes(tail[index]));
    if (!alreadyTail) result.push(...tail);
  }
  return result;
}

function _bytesLabel(byteCount) {
  if (!Number.isFinite(byteCount)) return 'unknown size';
  if (byteCount < 1024) return `${byteCount}B`;
  if (byteCount < 1024 * 1024) return `${Math.round(byteCount / 1024)}KB`;
  return `${(byteCount / (1024 * 1024)).toFixed(1)}MB`;
}

function _getRunningPromptIds() {
  try {
    return new Set(
      getDb()
        .prepare(`SELECT id FROM prompts WHERE status = 'running'`)
        .all()
        .map(r => String(r.id)),
    );
  } catch (err) {
    log(`[prompt-log] failed to read running prompts: ${err.message}`);
    return new Set();
  }
}

function _parsePromptLogFilename(name) {
  const firstDash = name.indexOf('-');
  const queueMarker = name.indexOf('--q', firstDash + 1);
  const queueIdMatch = name.match(PROMPT_LOG_QUEUE_ID_RE);
  if (firstDash <= 0 || queueMarker <= firstDash + 1) {
    return { promptNumber: null, project: 'unknown', queueId: queueIdMatch?.[1] ?? null };
  }

  const promptNumber = name.slice(0, firstDash).trim() || null;
  const project = name.slice(firstDash + 1, queueMarker).trim() || 'unknown';
  return { promptNumber, project, queueId: queueIdMatch?.[1] ?? null };
}

async function _listPromptLogFiles(promptNumber, { projectSlug = null, logsRoot = promptLogsDir } = {}) {
  const dir = _resolveLogsDir(logsRoot);
  const prefix = `${String(promptNumber).trim()}-`;
  const projectPrefix = projectSlug ? `${prefix}${projectSlug}--q` : null;
  let dirents = [];
  try {
    dirents = await readdir(dir, { withFileTypes: true });
  } catch {
    return [];
  }

  const names = dirents
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => (
      name.startsWith(prefix)
      && name.endsWith('.log')
      && !name.endsWith(PROMPT_LOG_CLEAN_SUFFIX)
    ));

  const preferred = projectPrefix ? names.filter((name) => name.startsWith(projectPrefix)) : [];
  const pool = preferred.length > 0 ? preferred : names;
  const withStats = await Promise.all(pool.map(async (name) => {
    const path = join(dir, name);
    try {
      return { name, path, stat: await stat(path) };
    } catch {
      return { name, path, stat: null };
    }
  }));

  withStats.sort((a, b) => {
    const aTime = a.stat?.mtimeMs ?? 0;
    const bTime = b.stat?.mtimeMs ?? 0;
    if (bTime !== aTime) return bTime - aTime;
    return a.name.localeCompare(b.name);
  });

  return withStats;
}

export async function buildPromptLogAvailabilityIndex({ logsRoot = promptLogsDir } = {}) {
  const dir = _resolveLogsDir(logsRoot);
  let dirents = [];
  try {
    dirents = await readdir(dir, { withFileTypes: true });
  } catch {
    return { byPromptProject: new Map(), absolutePaths: new Set(), dir };
  }

  const byPromptProject = new Map();
  const absolutePaths = new Set();
  for (const entry of dirents) {
    if (!entry.isFile() || !entry.name.endsWith('.log')) continue;
    const parsed = _parsePromptLogFilename(entry.name);
    const path = join(dir, entry.name);
    absolutePaths.add(path);
    if (!parsed.promptNumber || !parsed.project || !parsed.queueId) continue;
    const key = `${parsed.promptNumber}-${parsed.project}`;
    if (!byPromptProject.has(key)) byPromptProject.set(key, []);
    byPromptProject.get(key).push(path);
  }

  return { byPromptProject, absolutePaths, dir };
}

export async function resolveNewestPromptLogPath(promptNumber, projectSlug, { logsRoot = promptLogsDir } = {}) {
  const matches = await _listPromptLogFiles(promptNumber, { projectSlug, logsRoot });
  return matches[0]?.path || null;
}

export async function resolveNewestPromptCleanLogPath(promptNumber, projectSlug, { logsRoot = promptLogsDir } = {}) {
  const rawPath = await resolveNewestPromptLogPath(promptNumber, projectSlug, { logsRoot });
  return rawPath ? rawPath.replace(/\.log$/i, PROMPT_LOG_CLEAN_SUFFIX) : null;
}

/**
 * GET /logs/clean/:project/:promptNumber's read. #8518 — shared with
 * orbit_completion_run_log. Reads only. `tailBytes` > 0 reads just the last
 * that many bytes of the file (the result then says how big the file is).
 */
export async function readNewestPromptCleanLog(promptNumber, projectSlug, { logsRoot = promptLogsDir, tailBytes = 0 } = {}) {
  const path = await resolveNewestPromptCleanLogPath(promptNumber, projectSlug, { logsRoot });
  if (!path) return { found: false, path: null, content: '' };
  if (!(Number(tailBytes) > 0)) {
    try {
      return { found: true, path, content: readFileSync(path, 'utf8') };
    } catch (err) {
      return { found: false, path, content: '', error: err.message };
    }
  }
  let handle = null;
  try {
    handle = await open(path, 'r');
    const { size, mtimeMs } = await handle.stat();
    const length = Math.min(size, Math.floor(Number(tailBytes)));
    const buffer = Buffer.alloc(length);
    if (length > 0) await handle.read(buffer, 0, length, size - length);
    let content = buffer.toString('utf8');
    // A cut through a multi-byte character leaves a replacement mark first.
    if (length < size) content = content.replace(/^�+/, '');
    return { found: true, path, content, sizeBytes: size, truncated: length < size, modifiedAt: new Date(mtimeMs).toISOString() };
  } catch (err) {
    return { found: false, path, content: '', error: err.message };
  } finally {
    await handle?.close().catch(() => {});
  }
}

/**
 * Find a replayable artifact even after plain-log retention has compacted or
 * removed the base .log. PTY recordings take precedence because xterm can
 * reproduce their cursor-addressed output; clean logs are a readable fallback.
 */
export async function resolveNewestPromptReplayArtifact(promptNumber, projectSlug, { logsRoot = promptLogsDir } = {}) {
  const dir = _resolveLogsDir(logsRoot);
  const prefix = `${String(promptNumber).trim()}-`;
  const projectPrefix = projectSlug ? `${prefix}${projectSlug}--q` : null;
  let dirents = [];
  try {
    dirents = await readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }

  const candidates = await Promise.all(dirents
    .filter((entry) => entry.isFile() && entry.name.startsWith(prefix))
    .map(async (entry) => {
      const source = entry.name.endsWith('.log.pty.raw')
        ? 'pty.raw'
        : (entry.name.endsWith(PROMPT_LOG_CLEAN_SUFFIX) ? 'clean.log' : null);
      if (!source) return null;
      if (projectPrefix && !entry.name.startsWith(projectPrefix)) return null;
      const path = join(dir, entry.name);
      try {
        return { path, source, stat: await stat(path) };
      } catch {
        return null;
      }
    }));

  const artifacts = candidates.filter(Boolean);
  for (const source of ['pty.raw', 'clean.log']) {
    const newest = artifacts
      .filter((artifact) => artifact.source === source)
      .sort((a, b) => (b.stat?.mtimeMs ?? 0) - (a.stat?.mtimeMs ?? 0))[0];
    if (newest) return newest;
  }
  return null;
}

export function createPromptLogWriter({ promptNumber, queueId, logsRoot = promptLogsDir } = {}) {
  const dir = _resolveLogsDir(logsRoot);
  mkdirSync(dir, { recursive: true });
  const filePath = _resolvePromptLogPath(promptNumber, queueId, logsRoot);
  const cleanPath = _resolvePromptCleanLogPath(promptNumber, queueId, logsRoot);
  // PTY repaint streams must be retained separately from the human-readable
  // timestamped log: replaying the latter into xterm loses cursor/ANSI context.
  const rawPtyPath = `${filePath}.pty.raw`;
  // Written only after the final scrollback merge lands. Completed replay uses
  // this sidecar as a commit marker rather than serving a mid-flush snapshot.
  const rawPtyCompletePath = `${rawPtyPath}.complete`;
  const rawPtyGeometryPath = ptyGeometrySidecarPath(rawPtyPath);

  let stream = null;
  let cleanStream = null;
  let rawPtyStream = null;
  let rawPtyWritePromise = Promise.resolve();
  let rawPtyBytesQueued = 0;
  try { rawPtyBytesQueued = nodeFsSync.statSync(rawPtyPath).size; } catch { rawPtyBytesQueued = 0; }
  let closed = false;
  let closing = false;
  let disabled = false;
  const decoders = {
    stdout: new StringDecoder('utf8'),
    stderr: new StringDecoder('utf8'),
  };
  const buffers = { stdout: '', stderr: '' };
  let cleanRecords = [];
  let cleanRecordBytes = 0;
  let cleanRecordsOmitted = 0;
  let cleanBytesClipped = 0;
  let cleanChunk = '';

  const logWriteError = (err) => {
    if (disabled) return;
    disabled = true;
    try {
      console.error(`[prompt-log] ${filePath}: ${err?.message || err}`);
    } catch {
      /* ignore */
    }
  };

  try {
    stream = createWriteStream(filePath, { flags: 'a' });
    cleanStream = createWriteStream(cleanPath, { flags: 'a' });
    rawPtyStream = createWriteStream(rawPtyPath, { flags: 'a' });
  } catch (err) {
    logWriteError(err);
  }

  if (stream) {
    stream.on('error', logWriteError);
  }
  if (cleanStream) {
    cleanStream.on('error', logWriteError);
  }
  if (rawPtyStream) rawPtyStream.on('error', logWriteError);

  const writeLine = (streamName, line) => {
    if (disabled || !stream || closed) return;
    const stamped = `[${_formatTime()}] [${streamName}] ${redactVaultSecrets(line)}\n`;
    try {
      stream.write(stamped);
    } catch (err) {
      logWriteError(err);
    }
  };

  const writeCleanLine = (line, repaint = false) => {
    const bounded = _boundedPromptLogLine(redactVaultSecrets(line));
    const record = { line: bounded.line, repaint, at: Date.now() };
    cleanRecords.push(record);
    cleanRecordBytes += _promptLogRecordBytes(record);
    cleanBytesClipped += bounded.clippedBytes;
    if (
      cleanRecords.length > PROMPT_LOG_CLEAN_RECORD_HIGH_WATER
      || cleanRecordBytes > PROMPT_LOG_CLEAN_BUFFER_HIGH_WATER_BYTES
    ) {
      const compacted = _compactPromptLogRecords(cleanRecords);
      cleanRecords = compacted.records;
      cleanRecordBytes = compacted.bytes;
      cleanRecordsOmitted += compacted.omitted;
    }
  };

  const appendCleanChunk = (text, final = false) => {
    cleanChunk += text;
    let start = 0;
    for (let i = 0; i < cleanChunk.length; i += 1) {
      const ch = cleanChunk[i];
      if (ch !== '\r' && ch !== '\n') continue;
      if (ch === '\r' && cleanChunk[i + 1] === '\n') i += 1;
      writeCleanLine(cleanChunk.slice(start, i), ch === '\r' && cleanChunk[i + 1] !== '\n');
      start = i + 1;
    }
    cleanChunk = cleanChunk.slice(start);
    if (final && cleanChunk) {
      writeCleanLine(cleanChunk);
      cleanChunk = '';
    }
  };

  const drainBuffer = (streamName, final = false) => {
    if (disabled) return;
    const decoder = decoders[streamName];
    let text = final ? decoder.end() : '';
    if (!final && text) {
      buffers[streamName] += text;
      text = '';
    }
    if (!final) {
      const chunk = buffers[streamName];
      if (!chunk) return;
      const parts = chunk.split(/\r?\n/);
      buffers[streamName] = parts.pop() ?? '';
      for (const line of parts) {
        writeLine(streamName, line);
        appendCleanChunk(`${line}\n`);
      }
      return;
    }

    const remaining = `${buffers[streamName]}${text}`;
    buffers[streamName] = '';
    if (remaining.length > 0) {
      writeLine(streamName, remaining);
      appendCleanChunk(remaining, true);
    }
  };

  const append = (streamName, chunk) => {
    if (disabled || closing || closed || !stream) return;
    let text = '';
    try {
      text = typeof chunk === 'string' ? chunk : decoders[streamName].write(chunk);
    } catch (err) {
      logWriteError(err);
      return;
    }
    if (!text) return;
    buffers[streamName] += text;
    const lines = buffers[streamName].split(/\r?\n/);
    buffers[streamName] = lines.pop() ?? '';
    for (const line of lines) {
      writeLine(streamName, line);
      appendCleanChunk(`${line}\n`);
    }
  };

  // Deliberately bypass decoding, line splitting, timestamps, and redaction.
  // This is an xterm replay artifact, so its bytes must remain identical to the
  // PTY data delivered to the live terminal.
  const appendRawPty = (chunk) => {
    if (disabled || closing || closed || !rawPtyStream || chunk == null) return;
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    rawPtyBytesQueued += data.length;
    try {
      rawPtyWritePromise = rawPtyWritePromise.then(() => new Promise((resolve) => {
        try { rawPtyStream.write(data, resolve); } catch (err) { logWriteError(err); resolve(); }
      }));
    } catch (err) {
      logWriteError(err);
    }
  };

  const appendPtyGeometry = ({ cols, rows, offset } = {}) => {
    if (disabled || closing || closed) return;
    const size = normalizePtySize(cols, rows);
    const at = Number.isSafeInteger(offset) && offset >= 0 ? offset : rawPtyBytesQueued;
    try {
      appendPtyGeometryEvent(rawPtyPath, { offset: at, cols: size.cols, rows: size.rows });
    } catch (err) {
      logWriteError(err);
    }
  };

  // Finalization and report recovery read the same complete PTY scrollback. The
  // stdout listener can close the durable writer before the PTY's last frames
  // reach that listener, so merge the final scrollback snapshot into the raw
  // replay after all queued raw writes have flushed. Preserve the full existing
  // capture and append only bytes not already present at its tail.
  const appendRawPtySnapshot = async ({ complete, raw } = {}) => {
    if (disabled || closing || closed || !rawPtyStream) return;
    const completeBytes = Buffer.isBuffer(complete) ? complete : Buffer.from(String(complete || ''), 'utf8');
    const rawBytes = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw || ''), 'utf8');
    if (!completeBytes.length && !rawBytes.length) return;
    await rawPtyWritePromise;
    let existing = Buffer.alloc(0);
    try { existing = readFileSync(rawPtyPath); } catch { /* the stream may be empty */ }
    const reportBytes = _lastCompleteReportBytes(completeBytes);
    const source = reportBytes.length && !existing.includes(reportBytes)
      ? completeBytes
      : (rawBytes.length ? rawBytes : completeBytes);
    const unseen = _unseenBufferSuffix(existing, source);
    if (!unseen.length) return;
    rawPtyBytesQueued += unseen.length;
    rawPtyWritePromise = rawPtyWritePromise.then(() => new Promise((resolve) => {
      try { rawPtyStream.write(unseen, resolve); } catch (err) { logWriteError(err); resolve(); }
    }));
    await rawPtyWritePromise;
  };

  // The raw PTY sidecar is the replay authority. This companion accepts text
  // already resolved by the live PTY screen mirror, so report/evidence readers
  // never have to delete cursor-positioning CSI sequences and guess at the
  // document the agent actually drew.
  const appendResolvedPtySnapshot = (text) => {
    const resolved = String(text || '').trim();
    if (!resolved || disabled || closing || closed) return;
    appendCleanChunk(`\n${resolved}\n`, true);
  };

  const markRawPtyCaptureComplete = async () => {
    if (disabled || !rawPtyStream) return false;
    await rawPtyWritePromise;
    try {
      writeFileSync(rawPtyCompletePath, 'complete\n', 'utf8');
      return true;
    } catch (err) {
      logWriteError(err);
      return false;
    }
  };

  const close = async () => {
    if (closed) return;
    closing = true;
    try {
      drainBuffer('stdout', true);
      drainBuffer('stderr', true);
      if (cleanStream) {
        const cleanLines = coalescePromptLogLines(cleanRecords);
        if (cleanRecordsOmitted > 0) {
          cleanLines.splice(
            Math.min(PROMPT_LOG_CLEAN_HEAD_RECORDS, cleanLines.length),
            0,
            `[Orbit] ${cleanRecordsOmitted} intermediate clean-log records omitted from memory; the full timestamped and PTY replay logs remain on disk.`,
          );
        }
        for (const line of cleanLines) {
          cleanStream.write(`[${_formatTime()}] ${line}\n`);
        }
      }
    } catch (err) {
      logWriteError(err);
    }

    if (!stream) {
      cleanRecords.length = 0;
      cleanRecordBytes = 0;
      cleanChunk = '';
      closed = true;
      return;
    }

    await new Promise((resolve) => {
      try {
        rawPtyWritePromise.then(() => {
          const pending = [];
          if (stream) pending.push(stream);
          if (cleanStream) pending.push(cleanStream);
          if (rawPtyStream) pending.push(rawPtyStream);
          let remaining = pending.length;
          const done = () => {
            remaining -= 1;
            if (remaining <= 0) resolve();
          };
          for (const s of pending) {
            s.end(() => done());
          }
          if (!pending.length) resolve();
        }).catch(() => resolve());
      } catch (err) {
        logWriteError(err);
        resolve();
      }
    });
    cleanRecords.length = 0;
    cleanRecordBytes = 0;
    cleanChunk = '';
    closed = true;
  };

  return {
    path: filePath,
    cleanPath,
    rawPtyPath,
    rawPtyCompletePath,
    rawPtyGeometryPath,
    append,
    appendRawPty,
    appendPtyGeometry,
    appendRawPtySnapshot,
    appendResolvedPtySnapshot,
    markRawPtyCaptureComplete,
    close,
    get cleanBufferStats() {
      return {
        records: cleanRecords.length,
        bytes: cleanRecordBytes,
        omitted: cleanRecordsOmitted,
        clippedBytes: cleanBytesClipped,
      };
    },
    get rawPtyBytesQueued() {
      return rawPtyBytesQueued;
    },
    get disabled() {
      return disabled;
    },
  };
}

function _oversizedLogMarker(omittedBytes) {
  return Buffer.from(`\n[Orbit] Prompt log retention truncated this file: ${omittedBytes} bytes omitted from the middle.\n`, 'utf8');
}

async function _truncateOversizedPromptLog(filePath, sourceBytes, maxBytes) {
  // Keep the text artifact itself useful. The raw PTY and clean sidecars are
  // deliberately untouched: this acts only on the retention-managed .log.
  let marker = _oversizedLogMarker(sourceBytes);
  let retainedBytes = Math.max(0, maxBytes - marker.byteLength);
  let headBytes = Math.ceil(retainedBytes / 2);
  let tailBytes = retainedBytes - headBytes;
  let omittedBytes = Math.max(0, sourceBytes - headBytes - tailBytes);

  // The decimal omitted-byte count can change the marker width. Recalculate
  // until the final artifact is within the requested per-file limit.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    marker = _oversizedLogMarker(omittedBytes);
    retainedBytes = Math.max(0, maxBytes - marker.byteLength);
    headBytes = Math.ceil(retainedBytes / 2);
    tailBytes = retainedBytes - headBytes;
    const nextOmittedBytes = Math.max(0, sourceBytes - headBytes - tailBytes);
    if (nextOmittedBytes === omittedBytes) break;
    omittedBytes = nextOmittedBytes;
  }

  // A configured cap smaller than the visible marker cannot retain both the
  // requested evidence notice and the exact cap. Production caps are megabytes;
  // retain the marker rather than silently creating an empty artifact.
  if (marker.byteLength > maxBytes) {
    marker = Buffer.from('[Orbit] Log truncated.\n', 'utf8');
    headBytes = 0;
    tailBytes = 0;
  }

  const file = await open(filePath, 'r');
  let head;
  let tail;
  try {
    head = Buffer.alloc(headBytes);
    tail = Buffer.alloc(tailBytes);
    if (headBytes) await file.read(head, 0, headBytes, 0);
    if (tailBytes) await file.read(tail, 0, tailBytes, Math.max(headBytes, sourceBytes - tailBytes));
  } finally {
    await file.close();
  }
  const replacement = Buffer.concat([head, marker, tail]);
  const tempPath = `${filePath}.retention-${process.pid}-${Math.random().toString(36).slice(2)}`;
  try {
    await writeFile(tempPath, replacement);
    await rename(tempPath, filePath);
  } catch (err) {
    try { await unlink(tempPath); } catch { /* best-effort cleanup */ }
    throw err;
  }
  return { truncated: true, omittedBytes, retainedBytes: replacement.byteLength };
}

export async function cleanupOldPromptLogs(maxCount = PROMPT_LOG_RETENTION_PER_PROJECT, {
  logsRoot = promptLogsDir,
  maxBytesPerProject = PROMPT_LOG_MAX_BYTES_PER_PROJECT,
  maxTotalBytes = PROMPT_LOG_MAX_TOTAL_BYTES,
  perProjectFloor = PROMPT_LOG_PER_PROJECT_FLOOR,
  maxFileBytes = PROMPT_LOG_MAX_FILE_BYTES,
} = {}) {
  const keepCount = Number.isFinite(Number(maxCount)) ? Math.max(1, Math.trunc(Number(maxCount))) : PROMPT_LOG_RETENTION_PER_PROJECT;
  const projectByteLimit = Number.isFinite(Number(maxBytesPerProject)) ? Math.max(1, Math.trunc(Number(maxBytesPerProject))) : PROMPT_LOG_MAX_BYTES_PER_PROJECT;
  const globalByteLimit = Number.isFinite(Number(maxTotalBytes)) ? Math.max(1, Math.trunc(Number(maxTotalBytes))) : PROMPT_LOG_MAX_TOTAL_BYTES;
  const projectFloor = Number.isFinite(Number(perProjectFloor)) ? Math.max(0, Math.trunc(Number(perProjectFloor))) : PROMPT_LOG_PER_PROJECT_FLOOR;
  const fileByteLimit = Number.isFinite(Number(maxFileBytes)) ? Math.max(1, Math.trunc(Number(maxFileBytes))) : PROMPT_LOG_MAX_FILE_BYTES;
  const dir = _resolveLogsDir(logsRoot);
  let dirents = [];
  try {
    dirents = await readdir(dir, { withFileTypes: true });
  } catch {
    return { total: 0, kept: 0, deleted: 0, deletedFiles: [], retention: keepCount };
  }

  const runningPromptIds = _getRunningPromptIds();
  const files = await Promise.all(dirents
    .filter((entry) => entry.isFile() && entry.name.endsWith('.log') && !entry.name.endsWith(PROMPT_LOG_CLEAN_SUFFIX))
    .map(async (entry) => {
      const path = join(dir, entry.name);
      try {
        const parsed = _parsePromptLogFilename(entry.name);
        return {
          name: entry.name,
          path,
          stat: await stat(path),
          project: parsed.project,
          queueId: parsed.queueId,
          running: parsed.queueId ? runningPromptIds.has(parsed.queueId) : false,
        };
      } catch {
        return null;
      }
    }));

  const validFiles = files.filter(Boolean);
  const truncatedFiles = [];
  for (const file of validFiles) {
    if (file.running || (file.stat?.size ?? 0) <= fileByteLimit) continue;
    try {
      const result = await _truncateOversizedPromptLog(file.path, file.stat.size, fileByteLimit);
      file.stat = await stat(file.path);
      truncatedFiles.push({ path: file.path, ...result });
    } catch (err) {
      // Retention must never turn a readable file into a deletion candidate when
      // compaction fails (for example, an antivirus lock on Windows).
      log(`[prompt-log] failed to compact oversized log ${file.path}: ${err.message}`);
    }
  }
  const newestFirst = (a, b) => {
    const aTime = a.stat?.mtimeMs ?? 0;
    const bTime = b.stat?.mtimeMs ?? 0;
    if (bTime !== aTime) return bTime - aTime;
    return a.name.localeCompare(b.name);
  };
  const oldestFirst = (a, b) => {
    const aTime = a.stat?.mtimeMs ?? 0;
    const bTime = b.stat?.mtimeMs ?? 0;
    if (aTime !== bTime) return aTime - bTime;
    return a.name.localeCompare(b.name);
  };
  validFiles.sort(newestFirst);

  const deleteByPath = new Map();
  const byProject = new Map();
  for (const file of validFiles) {
    if (!byProject.has(file.project)) byProject.set(file.project, []);
    byProject.get(file.project).push(file);
  }

  for (const group of byProject.values()) {
    group.sort(newestFirst);
    const deletableGroup = group.filter(file => !file.running);

    for (const file of group.slice(keepCount)) {
      if (!file.running) deleteByPath.set(file.path, file);
    }

    let groupBytes = group
      .filter(file => !deleteByPath.has(file.path))
      .reduce((sum, file) => sum + (file.stat?.size ?? 0), 0);
    for (const file of deletableGroup.sort(oldestFirst)) {
      if (groupBytes <= projectByteLimit) break;
      if (deleteByPath.has(file.path)) continue;
      deleteByPath.set(file.path, file);
      groupBytes -= file.stat?.size ?? 0;
    }
  }

  let totalBytes = validFiles
    .filter(file => !deleteByPath.has(file.path))
    .reduce((sum, file) => sum + (file.stat?.size ?? 0), 0);

  const remainingByProject = new Map();
  for (const file of validFiles) {
    if (deleteByPath.has(file.path)) continue;
    remainingByProject.set(file.project, (remainingByProject.get(file.project) ?? 0) + 1);
  }

  const globalCandidates = validFiles
    .filter(file => !file.running && !deleteByPath.has(file.path))
    .sort(oldestFirst);
  for (const file of globalCandidates) {
    if (totalBytes <= globalByteLimit) break;
    const projectRemaining = remainingByProject.get(file.project) ?? 0;
    if (projectRemaining <= projectFloor) continue;
    deleteByPath.set(file.path, file);
    totalBytes -= file.stat?.size ?? 0;
    remainingByProject.set(file.project, projectRemaining - 1);
  }

  if (totalBytes > globalByteLimit) {
    log(`[prompt-log] global prompt log ceiling remains above ${_bytesLabel(globalByteLimit)} after honoring per-project floor ${projectFloor}; kept ${_bytesLabel(totalBytes)}.`);
  }

  const toDelete = [...deleteByPath.values()];
  const deletedFiles = [];
  for (const file of toDelete) {
    try {
      await unlink(file.path);
      deletedFiles.push(file.path);
    } catch {
      /* ignore retention failures */
    }
  }

  return {
    total: validFiles.length,
    kept: Math.max(0, validFiles.length - deletedFiles.length),
    deleted: deletedFiles.length,
    deletedFiles,
    truncated: truncatedFiles.length,
    truncatedFiles,
    retention: keepCount,
    maxFileBytes: fileByteLimit,
    maxBytesPerProject: projectByteLimit,
    maxTotalBytes: globalByteLimit,
    perProjectFloor: projectFloor,
    remainingBytes: Math.max(0, totalBytes),
  };
}

/**
 * Retain the replay sidecars independently from the human-readable .log
 * retention policy. These files are the unbounded PTY/raw producers that can
 * dominate ~/.orbit; active prompts remain protected from both age and size
 * pruning.
 */
export async function prunePromptLogArtifacts({
  logsRoot = promptLogsDir,
  now = Date.now(),
  maxAgeMs = PROMPT_LOG_ARTIFACT_RETENTION_MS,
  maxTotalBytes = PROMPT_LOG_ARTIFACT_MAX_TOTAL_BYTES,
  runningPromptIds = null,
} = {}) {
  const dir = _resolveLogsDir(logsRoot);
  let dirents;
  try {
    dirents = await readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT') return { scanned: 0, deleted: 0, expiredDeleted: 0, sizeDeleted: 0, remainingBytes: 0, deletedFiles: [] };
    throw error;
  }
  const active = runningPromptIds instanceof Set ? runningPromptIds : _getRunningPromptIds();
  const files = (await Promise.all(dirents
    .filter((entry) => entry.isFile() && (entry.name.endsWith('.log.pty.raw') || entry.name.endsWith(PROMPT_LOG_CLEAN_SUFFIX)))
    .map(async (entry) => {
      const path = join(dir, entry.name);
      try {
        const fileStat = await stat(path);
        const parsed = _parsePromptLogFilename(entry.name);
        return {
          name: entry.name,
          path,
          size: fileStat.size,
          mtimeMs: fileStat.mtimeMs,
          queueId: parsed.queueId,
          running: parsed.queueId ? active.has(parsed.queueId) : false,
        };
      } catch {
        return null;
      }
    }))).filter(Boolean);

  const deleted = new Set();
  const expired = files.filter((file) => !file.running && file.mtimeMs < Number(now) - Math.max(0, Number(maxAgeMs)));
  for (const file of expired) {
    try {
      await unlink(file.path);
      deleted.add(file.path);
    } catch {
      // Leave locked files for a later maintenance pass.
    }
  }

  const totalBytesBeforeSizePrune = files
    .filter((file) => !deleted.has(file.path))
    .reduce((sum, file) => sum + file.size, 0);
  let remainingBytes = totalBytesBeforeSizePrune;
  const eligibleByAge = files
    .filter((file) => !file.running && !deleted.has(file.path))
    .sort((left, right) => left.mtimeMs - right.mtimeMs || left.name.localeCompare(right.name));
  const sizeLimit = Math.max(1, Number.isFinite(Number(maxTotalBytes)) ? Math.floor(Number(maxTotalBytes)) : PROMPT_LOG_ARTIFACT_MAX_TOTAL_BYTES);
  const sizeDeleted = [];
  for (const file of eligibleByAge) {
    if (remainingBytes <= sizeLimit) break;
    try {
      await unlink(file.path);
      deleted.add(file.path);
      sizeDeleted.push(file.path);
      remainingBytes -= file.size;
    } catch {
      // Leave locked files for a later maintenance pass.
    }
  }

  return {
    scanned: files.length,
    deleted: deleted.size,
    expiredDeleted: expired.filter((file) => deleted.has(file.path)).length,
    sizeDeleted: sizeDeleted.length,
    remainingBytes: Math.max(0, remainingBytes),
    deletedFiles: [...deleted],
  };
}

export async function readPromptLogByNumber(promptNumber, { projectSlug = null, logsRoot = promptLogsDir, maxBytes = null } = {}) {
  const matches = await _listPromptLogFiles(promptNumber, { projectSlug, logsRoot });
  const cleanPath = await resolveNewestPromptCleanLogPath(promptNumber, projectSlug, { logsRoot });
  let file = null;
  let buffer = null;

  if (cleanPath) {
    try {
      const cleanBuffer = await readFile(cleanPath);
      if (cleanBuffer.byteLength > 0) {
        file = { path: cleanPath };
        buffer = cleanBuffer;
      }
    } catch {
      // Fall back to the raw log below when the clean log is unreadable.
    }
  }

  if (!buffer && !matches.length) {
    return {
      found: false,
      promptNumber: String(promptNumber).trim(),
      path: null,
      content: '',
      truncated: false,
      byteLength: 0,
    };
  }

  if (!buffer) {
    file = matches[0];
    try {
      buffer = await readFile(file.path);
    } catch (err) {
      return {
        found: false,
        promptNumber: String(promptNumber).trim(),
        path: file.path,
        content: '',
        truncated: false,
        byteLength: 0,
        error: err.message,
      };
    }
  }

  const byteLength = buffer.byteLength;
  const numericLimit = Number.isFinite(Number(maxBytes)) ? Math.max(1, Math.trunc(Number(maxBytes))) : null;
  if (!numericLimit || byteLength <= numericLimit) {
    return {
      found: true,
      promptNumber: String(promptNumber).trim(),
      path: file.path,
      content: buffer.toString('utf8'),
      truncated: false,
      byteLength,
    };
  }

  const head = buffer.subarray(0, PROMPT_LOG_SLICE_BYTES).toString('utf8');
  const tail = buffer.subarray(Math.max(0, byteLength - PROMPT_LOG_SLICE_BYTES)).toString('utf8');
  const content = [
    `[Orbit] Prompt log truncated: showing first ${_bytesLabel(PROMPT_LOG_SLICE_BYTES)} and last ${_bytesLabel(PROMPT_LOG_SLICE_BYTES)} of ${_bytesLabel(byteLength)} total.`,
    '',
    '--- BEGIN LOG (first slice) ---',
    head,
    '--- END LOG (last slice) ---',
    tail,
  ].join('\n');

  return {
    found: true,
    promptNumber: String(promptNumber).trim(),
    path: file.path,
    content,
    truncated: true,
    byteLength,
  };
}

export const PTY_REPLAY_HEAD_BYTES = 128 * 1024;
export const PTY_REPLAY_TAIL_BYTES = 512 * 1024;

/**
 * Resolve the raw PTY sidecar path for a prompt log.
 *
 * The sidecar hangs off the BASE .log path. A caller holding the .clean.log
 * variant would otherwise look for `<name>.clean.log.pty.raw`, which never
 * exists, and silently conclude the run has no recording.
 */
export function resolvePtyReplayPath(logPath) {
  return `${String(logPath || '').replace(/\.clean\.log$/i, '.log')}.pty.raw`;
}

/**
 * Read head + tail slices of a PTY recording as raw bytes.
 *
 * Deliberately byte-exact: no decoding, no ANSI stripping, no line splitting.
 * Agents paint a full-screen TUI with absolute cursor addressing, so any text
 * normalisation destroys the stream (this is what turns "Working" into stranded
 * "or"/"rk"/"ki" fragments in the text views). The client replays these bytes
 * into xterm, which is the only thing that can render them faithfully.
 *
 * Slices never overlap: tailStart is floored at headLen, so a recording smaller
 * than head+tail returns the whole stream split across the two slices with
 * omittedBytes === 0 rather than repeating a region.
 */
export function readPtyReplaySlices(rawPath, {
  headBytes = PTY_REPLAY_HEAD_BYTES,
  tailBytes = PTY_REPLAY_TAIL_BYTES,
  fs = null,
} = {}) {
  const nodeFs = fs || nodeFsSync;
  const size = nodeFs.statSync(rawPath).size;
  const headLen = Math.min(headBytes, size);
  const tailStart = Math.max(headLen, size - tailBytes);
  const tailLen = Math.max(0, size - tailStart);
  const fd = nodeFs.openSync(rawPath, 'r');
  try {
    const head = Buffer.alloc(headLen);
    if (headLen > 0) nodeFs.readSync(fd, head, 0, headLen, 0);
    const tail = Buffer.alloc(tailLen);
    if (tailLen > 0) nodeFs.readSync(fd, tail, 0, tailLen, tailStart);
    return { head, tail, byteLength: size, omittedBytes: Math.max(0, tailStart - headLen) };
  } finally {
    try { nodeFs.closeSync(fd); } catch { /* best-effort */ }
  }
}
