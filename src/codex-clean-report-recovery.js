import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import { join } from 'node:path';

const CODEX_RUN_ANCHOR_PREFIX = 'ORBIT_CODEX_RUN_ANCHOR:';
const CODEX_RUN_ANCHOR_VALUE_RE = /^ORBIT_CODEX_RUN_ANCHOR:[A-Za-z0-9._-]+:\d+:[A-Za-z0-9._-]+(?::[A-Za-z0-9._-]+)?$/;
const CODEX_RUN_ANCHOR_RE = /<!--\s*(ORBIT_CODEX_RUN_ANCHOR:[A-Za-z0-9._-]+:\d+:[A-Za-z0-9._-]+(?::[A-Za-z0-9._-]+)?)\s*-->/g;

function rowMetadata(row) {
  const value = row?.metadata;
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function parseCodexRunAnchor(anchor) {
  const value = String(anchor || '').trim();
  if (!CODEX_RUN_ANCHOR_VALUE_RE.test(value)) {
    return { ok: false, reason: 'invalid Codex run anchor format' };
  }
  const parts = value.slice(CODEX_RUN_ANCHOR_PREFIX.length).split(':');
  const queueRowId = Number(parts[1]);
  if (parts.length < 3 || !parts[0] || !Number.isSafeInteger(queueRowId) || queueRowId <= 0 || !parts[2]) {
    return { ok: false, reason: 'invalid Codex run anchor identity' };
  }
  return {
    ok: true,
    anchor: value,
    slug: parts[0],
    queueRowId,
    sessionId: parts[2],
    nonce: parts.slice(3).join(':') || null,
  };
}

export function resolveCodexRunAnchorFromRow(row = {}) {
  const expectedRowId = Number(row?.id);
  const expectedSlug = String(row?.project || '').trim().toLowerCase();
  if (!Number.isSafeInteger(expectedRowId) || expectedRowId <= 0) {
    return { ok: false, reason: 'queue row id unavailable for Codex run anchor' };
  }

  const promptAnchors = [...String(row?.content || '').matchAll(CODEX_RUN_ANCHOR_RE)].map(match => match[1]);
  const metadata = rowMetadata(row);
  const composed = metadata?.agentPromptComposition;
  const metadataAnchors = [metadata?.codexRunAnchor, composed?.codexRunAnchor].filter(Boolean);
  const source = promptAnchors.length > 0 ? 'row-content' : 'row-metadata';
  const candidates = [...new Set(promptAnchors.length > 0 ? promptAnchors : metadataAnchors)];
  if (candidates.length === 0) return { ok: false, reason: 'queue row has no stored Codex run anchor' };

  const parsed = candidates.map(parseCodexRunAnchor);
  const matching = parsed.filter(candidate => candidate.ok
    && candidate.queueRowId === expectedRowId
    && (!expectedSlug || candidate.slug.toLowerCase() === expectedSlug));
  if (matching.length !== 1 || candidates.length !== 1) {
    const mismatch = parsed.find(candidate => candidate.ok && candidate.queueRowId !== expectedRowId);
    return {
      ok: false,
      reason: mismatch
        ? `Codex run anchor queue row ${mismatch.queueRowId} does not match queue row ${expectedRowId}`
        : `queue row has ${candidates.length} Codex run anchors; expected exactly one matching identity`,
    };
  }
  return { ...matching[0], source };
}

export function resolveCodexLastMessagePathFromRow(row = {}) {
  const metadata = rowMetadata(row);
  return String(metadata?.codexLastMessagePath
    || metadata?.agentPromptComposition?.codexLastMessagePath
    || '').trim() || null;
}

function validateExpectedAnchor(anchor, { expectedQueueRowId = null, expectedSlug = null } = {}) {
  if (expectedQueueRowId == null && !expectedSlug) return { ok: true };
  const parsed = parseCodexRunAnchor(anchor);
  if (!parsed.ok) return parsed;
  if (expectedQueueRowId != null && parsed.queueRowId !== Number(expectedQueueRowId)) {
    return { ok: false, reason: `anchor queue row ${parsed.queueRowId} does not match queue row ${expectedQueueRowId}` };
  }
  if (expectedSlug && parsed.slug.toLowerCase() !== String(expectedSlug).trim().toLowerCase()) {
    return { ok: false, reason: `anchor project ${parsed.slug} does not match project ${expectedSlug}` };
  }
  return parsed;
}

export function extractCodexMessageText(payload) {
  if (!payload || typeof payload !== 'object') return '';
  if (payload.type === 'agent_message' && typeof payload.message === 'string') return payload.message;
  if (payload.type !== 'message' || payload.role !== 'assistant') return '';
  if (typeof payload.text === 'string') return payload.text;
  if (!Array.isArray(payload.content)) return '';
  return payload.content
    .map(part => {
      if (!part || typeof part !== 'object') return '';
      return typeof part.text === 'string' ? part.text
        : typeof part.output_text === 'string' ? part.output_text
        : typeof part.input_text === 'string' ? part.input_text
        : '';
    })
    .filter(Boolean)
    .join('\n');
}

// Async twin of extractCodexFinalMessageFromJsonl: identical semantics, but
// yields to the event loop every parse batch so a multi-MB session file cannot
// hold the main thread for its whole parse.
export async function extractCodexFinalMessageFromJsonlAsync(raw, { timestampMs = Date.parse, yieldEveryLines = 2_000, includeTaskFailure = false } = {}) {
  let sessionId = null;
  let finalMessage = '';
  let startTimestampMs = null;
  let sinceYield = 0;
  let taskFailure = null;
  for (const line of String(raw || '').split(/\r?\n/)) {
    if (++sinceYield >= yieldEveryLines) { sinceYield = 0; await yieldToLoop(); }
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const eventTimestamp = event?.timestamp ?? event?.payload?.timestamp ?? event?.payload?.created_at ?? null;
    const parsedTimestamp = eventTimestamp == null ? NaN : timestampMs(eventTimestamp);
    if (Number.isFinite(parsedTimestamp) && (startTimestampMs === null || parsedTimestamp < startTimestampMs)) {
      startTimestampMs = parsedTimestamp;
    }
    if (event?.type === 'session_meta' && event.payload?.id) sessionId = String(event.payload.id);
    if (includeTaskFailure && event?.type === 'event_msg'
      && ['task_started', 'task_complete'].includes(event.payload?.type)) {
      // A new turn revokes the preceding failure. Assistant/tool quotations
      // never describe the runtime's state.
      taskFailure = event.payload.type === 'task_complete'
        && event.payload.error?.codex_error_info === 'server_overloaded'
        && Number.isFinite(parsedTimestamp)
        ? { code: 'server_overloaded', timestamp: eventTimestamp,
            turnId: event.payload.turn_id || null, message: event.payload.error.message || 'Model is at capacity.' }
        : null;
    }
    const text = extractCodexMessageText(event?.payload);
    if (text && text.includes('</completion_report>')) finalMessage = text;
  }
  return { sessionId, text: finalMessage || null, startTimestampMs, ...(includeTaskFailure ? { taskFailure } : {}) };
}

export function extractCodexFinalMessageFromJsonl(raw, { timestampMs = Date.parse } = {}) {
  let sessionId = null;
  let finalMessage = '';
  let startTimestampMs = null;
  for (const line of String(raw || '').split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    const eventTimestamp = event?.timestamp ?? event?.payload?.timestamp ?? event?.payload?.created_at ?? null;
    const parsedTimestamp = eventTimestamp == null ? NaN : timestampMs(eventTimestamp);
    if (Number.isFinite(parsedTimestamp) && (startTimestampMs === null || parsedTimestamp < startTimestampMs)) {
      startTimestampMs = parsedTimestamp;
    }
    if (event?.type === 'session_meta' && event.payload?.id) sessionId = String(event.payload.id);
    const text = extractCodexMessageText(event?.payload);
    if (text && text.includes('</completion_report>')) finalMessage = text;
  }
  return { sessionId, text: finalMessage || null, startTimestampMs };
}

export function readCodexLastMessageFile(filePath, {
  spawnTimeIso = null,
  timestampMs = Date.parse,
  freshnessToleranceMs = 5_000,
} = {}) {
  const path = String(filePath || '');
  if (!path) return { ok: false, reason: 'no output-last-message path' };
  try {
    if (!existsSync(path)) return { ok: false, reason: 'output-last-message file missing' };
    const stat = statSync(path);
    if (!stat || stat.size <= 0) return { ok: false, reason: 'output-last-message file empty' };
    const startedAtMs = spawnTimeIso ? timestampMs(spawnTimeIso) : NaN;
    if (Number.isFinite(startedAtMs) && stat.mtimeMs < startedAtMs - freshnessToleranceMs) {
      return { ok: false, reason: 'output-last-message file predates this run' };
    }
    const text = readFileSync(path, 'utf8');
    if (!text.includes('</completion_report>')) {
      return { ok: false, reason: 'output-last-message file missing close tag' };
    }
    return { ok: true, source: 'codex-output-last-message', path, sessionId: null, text };
  } catch (error) {
    return { ok: false, reason: `output-last-message read failed: ${error?.message || error}` };
  }
}

// Async, cached, mtime-filtered scanner. The sync scanner below froze the
// server: profiler captures 2026-08-28 showed 0.9-1.6s of readFileSync +
// JSON parse per hit, repeated by recoverCodexCleanCompletionReport's 250ms
// poll loop across EVERY rollout-*.jsonl in the session dirs. Three bounds:
//   • only files modified during this run (the anchor is injected into this
//     run's prompt, so an anchored file cannot predate the spawn);
//   • a scanCache carried across poll iterations skips unchanged files that
//     already failed the anchor test;
//   • reads are async and the parse yields, so nothing holds the main thread.
export async function findCodexSessionMessageByAnchorAsync(anchor, {
  sessionDirs = [],
  spawnTimeIso = null,
  endedAtIso = null,
  expectedQueueRowId = null,
  expectedSlug = null,
  timestampMs = Date.parse,
  selectNewestSessionInRun,
  freshnessToleranceMs = 60_000,
  scanCache = null,
  includeTaskFailure = false,
} = {}) {
  const token = String(anchor || '');
  if (!token) return { ok: false, reason: 'missing anchor' };
  const anchorIdentity = validateExpectedAnchor(token, { expectedQueueRowId, expectedSlug });
  if (!anchorIdentity.ok) return anchorIdentity;
  const startedAtMs = spawnTimeIso ? timestampMs(spawnTimeIso) : NaN;
  const mtimeFloor = Number.isFinite(startedAtMs) ? startedAtMs - freshnessToleranceMs : null;
  const matches = [];
  let sawCandidate = false;
  for (const dir of sessionDirs) {
    let entries = [];
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isFile() || !/^rollout-.*\.jsonl$/i.test(entry.name)) continue;
      const filePath = join(dir, entry.name);
      let fileStat;
      try { fileStat = await stat(filePath); } catch { continue; }
      if (mtimeFloor !== null && fileStat.mtimeMs < mtimeFloor) continue;
      sawCandidate = true;
      const cached = scanCache?.get(filePath);
      if (cached && cached.mtimeMs === fileStat.mtimeMs && cached.size === fileStat.size && !cached.matched) continue;
      let raw = '';
      try { raw = await readFile(filePath, 'utf8'); } catch { continue; }
      const matched = raw.includes(token);
      scanCache?.set(filePath, { mtimeMs: fileStat.mtimeMs, size: fileStat.size, matched });
      if (!matched) continue;
      const message = await extractCodexFinalMessageFromJsonlAsync(raw, { timestampMs, includeTaskFailure });
      matches.push({ filePath, ...message, fileVersion: { size: fileStat.size, mtimeMs: fileStat.mtimeMs } });
    }
  }
  if (matches.length === 0) {
    return { ok: false, reason: sawCandidate ? 'no anchored session jsonl found' : 'no session jsonl modified during this run' };
  }
  if (matches.length > 1) {
    return { ok: false, reason: `anchor matched ${matches.length} session jsonl files; refusing ambiguous unique anchor` };
  }
  const match = endedAtIso != null && typeof selectNewestSessionInRun === 'function'
    ? selectNewestSessionInRun(matches, { startedAt: spawnTimeIso, endedAt: endedAtIso, timestampMs })
    : matches[0];
  if (!match) {
    return { ok: false, reason: 'anchored session jsonl started outside the bounded run window' };
  }
  if (!match.text && !(includeTaskFailure && match.taskFailure)) return { ok: false, reason: 'anchored session jsonl has no complete final message' };
  return {
    ok: true,
    source: 'codex-session-jsonl',
    path: match.filePath,
    sessionId: match.sessionId || null,
    anchor: token,
    text: match.text,
    ...(includeTaskFailure ? { taskFailure: match.taskFailure, fileVersion: match.fileVersion } : {}),
  };
}

export function findCodexSessionMessageByAnchor(anchor, {
  sessionDirs = [],
  spawnTimeIso = null,
  endedAtIso = null,
  expectedQueueRowId = null,
  expectedSlug = null,
  timestampMs = Date.parse,
  selectNewestSessionInRun,
} = {}) {
  const token = String(anchor || '');
  if (!token) return { ok: false, reason: 'missing anchor' };
  const anchorIdentity = validateExpectedAnchor(token, { expectedQueueRowId, expectedSlug });
  if (!anchorIdentity.ok) return anchorIdentity;
  const matches = [];
  for (const dir of sessionDirs) {
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const entry of entries) {
      if (!entry.isFile() || !/^rollout-.*\.jsonl$/i.test(entry.name)) continue;
      const filePath = join(dir, entry.name);
      let raw = '';
      try { raw = readFileSync(filePath, 'utf8'); } catch { continue; }
      if (!raw.includes(token)) continue;
      const message = extractCodexFinalMessageFromJsonl(raw, { timestampMs });
      matches.push({ filePath, ...message });
    }
  }
  if (matches.length === 0) return { ok: false, reason: 'no anchored session jsonl found' };
  if (matches.length > 1) {
    return { ok: false, reason: `anchor matched ${matches.length} session jsonl files; refusing ambiguous unique anchor` };
  }
  const match = endedAtIso != null && typeof selectNewestSessionInRun === 'function'
    ? selectNewestSessionInRun(matches, { startedAt: spawnTimeIso, endedAt: endedAtIso, timestampMs })
    : matches[0];
  if (!match) {
    return { ok: false, reason: 'anchored session jsonl started outside the bounded run window' };
  }
  if (!match.text) return { ok: false, reason: 'anchored session jsonl has no complete final message' };
  return {
    ok: true,
    source: 'codex-session-jsonl',
    path: match.filePath,
    sessionId: match.sessionId || null,
    anchor: token,
    text: match.text,
  };
}

export async function recoverCodexCleanCompletionReport({
  slug,
  queueRowId,
  sessionId,
  anchor,
  spawnTimeIso,
  endedAtIso = null,
  outputLastMessagePath,
  sessionDirs = [],
  timestampMs = Date.parse,
  selectNewestSessionInRun,
  waitMs = 5_000,
  pollMs = 250,
  delay = ms => new Promise(resolve => setTimeout(resolve, ms)),
  log = () => {},
} = {}) {
  const anchorIdentity = validateExpectedAnchor(anchor, { expectedQueueRowId: queueRowId, expectedSlug: slug });
  if (!anchorIdentity.ok) {
    log(`[codex-report] ${slug}: rejected clean completion_report for queueRow=${queueRowId} (${anchorIdentity.reason})`);
    return anchorIdentity;
  }
  const deadline = Date.now() + Math.max(0, Number(waitMs) || 0);
  let lastReason = 'clean channel not checked';
  // Shared across poll iterations so unchanged non-matching session files are
  // read at most once per recovery, not once per 250ms tick.
  const scanCache = new Map();
  do {
    const fileResult = readCodexLastMessageFile(outputLastMessagePath, {
      spawnTimeIso,
      timestampMs,
    });
    if (fileResult.ok) {
      log(`[codex-report] ${slug}: recovered clean completion_report from ${fileResult.source} for queueRow=${queueRowId}`);
      return { ...fileResult, anchor: anchorIdentity.anchor };
    }
    lastReason = fileResult.reason;
    const sessionResult = await findCodexSessionMessageByAnchorAsync(anchor, {
      sessionDirs,
      spawnTimeIso,
      endedAtIso,
      expectedQueueRowId: queueRowId,
      expectedSlug: slug,
      timestampMs,
      selectNewestSessionInRun,
      scanCache,
    });
    if (sessionResult.ok) {
      log(`[codex-report] ${slug}: recovered clean completion_report from ${sessionResult.source} session=${sessionResult.sessionId || 'unknown'} queueRow=${queueRowId}`);
      return sessionResult;
    }
    lastReason = sessionResult.reason || lastReason;
    if (Date.now() < deadline) await delay(Math.max(0, Number(pollMs) || 0));
  } while (Date.now() < deadline);
  log(`[codex-report] ${slug}: clean channel unavailable for session=${sessionId} queueRow=${queueRowId} (${lastReason}); falling back to PTY scrollback`);
  return { ok: false, reason: lastReason };
}
