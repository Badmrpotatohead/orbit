// #7620 — "Claude Code exited with code null" is not a diagnosis.
//
// 2026-09-17, q12278: the agent process ended and the only thing Orbit recorded
// on the row was `Claude Code exited with code null`. The operator had to
// reconstruct how it died by reading ~/.orbit/logs/kill-audit.log and
// broker-termination-evidence.jsonl by hand, and the answer was that neither
// Orbit nor the broker had terminated anything they could name.
//
// This module turns the exit seam's OWN observations into a bounded, honest
// record: the exit code, the signal, which actor (if any) Orbit OBSERVED
// terminating the process, and a UTF-8-safe, redacted tail of the agent's
// output. An exit nobody can explain is recorded as `unexplained`; it is never
// attributed to a killer that did not act.
//
// Authorization: the record is written onto the run's own queue row, which is
// the surface the run's readers already hold (`error`, `notes`, verdict). It
// adds no new reader, and the tail is redacted BEFORE it is persisted, so no
// credential reaches a second sink.

import { closeSync, fstatSync, openSync, readSync } from 'node:fs';

import { redact } from './redact.js';

/**
 * The explicit, single bound for BOTH the stored and the displayed tail. Any
 * change here changes both, deliberately: a stored tail an operator cannot
 * display is a leak with extra steps, and a displayed tail longer than the
 * stored one cannot exist.
 */
export const RUN_PROCESS_EXIT_TAIL_MAX_BYTES = 4096;

/**
 * How much of broker-termination-evidence.jsonl is inspected per exit. The file
 * is append-only and grows for the life of the install, so the read is a
 * bounded TAIL, never the whole file. 64 KiB of JSONL holds hundreds of control
 * records — far more than the interval between a run's launch and its exit.
 */
export const BROKER_EVIDENCE_TAIL_MAX_BYTES = 64 * 1024;

export const TERMINATION_ACTORS = Object.freeze({ ORBIT: 'orbit', BROKER: 'broker', AGENT: 'agent', UNKNOWN: 'unknown' });

/**
 * Bound a string to `maxBytes` of UTF-8, keeping the TAIL (the end of a stream
 * is what says how it ended) and never splitting a code point. Decoding through
 * Buffer guarantees the result is well-formed: replacement characters are what
 * an invalid byte becomes, so the stored value is always valid UTF-8 text and
 * always within the bound.
 */
export function boundUtf8Tail(value, maxBytes = RUN_PROCESS_EXIT_TAIL_MAX_BYTES) {
  const text = typeof value === 'string' ? value : String(value ?? '');
  const limit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Math.floor(Number(maxBytes)) : RUN_PROCESS_EXIT_TAIL_MAX_BYTES;
  if (!text) return { text: '', bytes: 0, truncated: false };
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.length <= limit) return { text, bytes: buffer.length, truncated: false };
  const tail = buffer.subarray(buffer.length - limit);
  // Drop a leading partial sequence: continuation bytes (10xxxxxx) cannot start
  // a code point, so the first byte that is not one begins the first whole one.
  let start = 0;
  while (start < tail.length && (tail[start] & 0xC0) === 0x80) start += 1;
  let bounded = tail.subarray(start).toString('utf8');
  // A truncated multi-byte sequence at the very start decodes as U+FFFD; that
  // replacement is an artifact of the bound, not the agent's output, so it is
  // not presented as output. Interior replacements are real bytes and stay.
  while (bounded.startsWith('\uFFFD')) bounded = bounded.slice(1);
  if (typeof bounded.isWellFormed === 'function' && !bounded.isWellFormed()) {
    bounded = bounded.replace(/[\uD800-\uDFFF]/g, '\uFFFD');
  }
  // Redaction markers are longer than what they replace, so re-bound the result.
  const bytes = Buffer.byteLength(bounded, 'utf8');
  if (bytes > limit) {
    const tightened = Buffer.from(bounded, 'utf8').subarray(bytes - limit).toString('utf8').replace(/^\uFFFD+/, '');
    return { text: tightened, bytes: Buffer.byteLength(tightened, 'utf8'), truncated: true };
  }
  return { text: bounded, bytes, truncated: true };
}

/**
 * Redact first, then bound: a marker that pushes the value past the bound is
 * worse than a slightly shorter tail, and redaction must see the whole value.
 */
export function sanitizeProcessExitTail(value, maxBytes = RUN_PROCESS_EXIT_TAIL_MAX_BYTES) {
  return boundUtf8Tail(redact(typeof value === 'string' ? value : String(value ?? '')), maxBytes);
}

/**
 * Read the broker's own termination evidence for one queue row from a bounded
 * tail of its append-only log. Returns null when there is nothing to read — an
 * absent observation is not an observation of termination.
 */
export function readBrokerTerminationObservation({
  filePath, queueRowId, maxBytes = BROKER_EVIDENCE_TAIL_MAX_BYTES,
} = {}) {
  const path = String(filePath || '').trim();
  const rowId = Number(queueRowId);
  if (!path || !Number.isSafeInteger(rowId) || rowId <= 0) return null;
  let fd = null;
  try {
    fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const limit = Math.max(1, Math.floor(Number(maxBytes) || BROKER_EVIDENCE_TAIL_MAX_BYTES));
    const length = Math.min(size, limit);
    const buffer = Buffer.allocUnsafe(length);
    readSync(fd, buffer, 0, length, Math.max(0, size - length));
    const lines = buffer.toString('utf8').split('\n');
    // The first line is a partial record whenever the tail began mid-file.
    if (size > length) lines.shift();
    let observed = null;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let record = null;
      try { record = JSON.parse(trimmed); } catch { continue; }
      if (Number(record?.queueRowId) !== rowId) continue;
      observed = record;
    }
    if (!observed) return null;
    const reason = String(observed.reason || observed.source || '').trim() || null;
    // `durable-termination-grant-installed` and every *-mismatched / refused
    // outcome prove the broker did NOT signal the process. Only an accepted
    // signal is a broker termination.
    const signalled = typeof observed.signal === 'string' && observed.signal.trim() !== ''
      && observed.accepted === true
      && !/(-installed|-mismatched|refused|not-installed)$/.test(String(observed.reason || ''));
    return {
      actor: TERMINATION_ACTORS.BROKER,
      terminated: signalled,
      signal: signalled ? String(observed.signal).trim() : null,
      source: String(observed.source || 'broker-control').trim(),
      reason,
      accepted: observed.accepted === true,
      brokerPid: Number.isSafeInteger(Number(observed.brokerPid)) ? Number(observed.brokerPid) : null,
    };
  } catch {
    // An unreadable evidence file is an absent observation, never a claim.
    return null;
  } finally {
    if (fd !== null) try { closeSync(fd); } catch { /* the read already finished */ }
  }
}

/**
 * Which actor terminated the process, from facts Orbit OBSERVED. Order is
 * precedence, not preference: the first observed fact wins, and the fallback is
 * an honest "nobody recorded terminating this".
 */
export function classifyProcessTermination({
  code = null,
  signal = null,
  cancelledByUser = false,
  killedByLiveMonitor = false,
  plannedIdleTeardown = false,
  completionEvidenceClose = false,
  provenDeadAwaitingInput = false,
  brokerTermination = null,
  runnerInfrastructureFailure = null,
} = {}) {
  if (cancelledByUser === true) {
    return { source: 'orbit-operator-cancellation', actor: TERMINATION_ACTORS.ORBIT, detail: 'The operator cancelled this run and Orbit terminated the process.' };
  }
  if (killedByLiveMonitor === true) {
    return { source: 'orbit-live-monitor', actor: TERMINATION_ACTORS.ORBIT, detail: 'Orbit\'s live monitor decided to terminate this run.' };
  }
  if (plannedIdleTeardown === true) {
    return { source: 'orbit-planned-idle-teardown', actor: TERMINATION_ACTORS.ORBIT, detail: 'Orbit reaped its own parked PTY after the run had already reported.' };
  }
  if (runnerInfrastructureFailure || ['broker-error', 'broker-exit'].includes(signal)) {
    return { source: 'orbit-runner-infrastructure', actor: TERMINATION_ACTORS.ORBIT,
      detail: 'Orbit runner connection failed. The broker transport disconnected; this is not an agent or provider exit.' };
  }
  if (brokerTermination?.terminated === true) {
    return {
      source: 'broker-termination',
      actor: TERMINATION_ACTORS.BROKER,
      detail: `The PTY broker recorded accepting ${brokerTermination.signal || 'a signal'}${brokerTermination.reason ? ` (${brokerTermination.reason})` : ''}.`,
    };
  }
  if (completionEvidenceClose === true || provenDeadAwaitingInput === true) {
    return { source: 'orbit-completion-evidence-close', actor: TERMINATION_ACTORS.ORBIT, detail: 'Orbit closed a PTY whose completion evidence was already durable.' };
  }
  if (signal) {
    return {
      source: 'unattributed-signal',
      actor: TERMINATION_ACTORS.UNKNOWN,
      detail: `The process ended on signal ${signal}, which no termination Orbit or the broker recorded sent.`,
    };
  }
  if (code === null || code === undefined) {
    return {
      source: 'unexplained',
      actor: TERMINATION_ACTORS.UNKNOWN,
      detail: 'The process ended with no exit code and no signal, and neither Orbit nor the broker recorded terminating it.',
    };
  }
  if (Number(code) === 0) {
    return { source: 'agent-exit', actor: TERMINATION_ACTORS.AGENT, detail: 'The agent process exited 0 on its own.' };
  }
  return {
    source: 'agent-exit',
    actor: TERMINATION_ACTORS.AGENT,
    detail: `The agent process exited ${Number(code)} on its own; Orbit recorded no termination it performed.`,
  };
}

/**
 * Build the durable record: exit code, signal, termination source, and the
 * bounded sanitized tail. `brokerEvidence` is the raw broker observation (or
 * null) so the unexplained case can say what the broker DID record without
 * claiming it terminated anything.
 */
export function buildRunProcessExitDiagnostic({
  code = null,
  signal = null,
  stderrTail = '',
  stdoutTail = '',
  observations = {},
  brokerTermination = null,
  capturedAt = new Date().toISOString(),
  maxBytes = RUN_PROCESS_EXIT_TAIL_MAX_BYTES,
} = {}) {
  const termination = classifyProcessTermination({ ...observations, code, signal, brokerTermination });
  const tail = sanitizeProcessExitTail(stderrTail || stdoutTail || '', maxBytes);
  return Object.freeze({
    exitCode: code === null || code === undefined || code === '' ? null : Number(code),
    signal: signal || null,
    terminationSource: termination.source,
    terminationActor: termination.actor,
    terminationDetail: termination.detail,
    tailSource: stderrTail ? 'stderr' : (stdoutTail ? 'stdout' : 'none'),
    tailText: tail.text,
    tailBytes: tail.bytes,
    tailTruncated: tail.truncated,
    tailMaxBytes: maxBytes,
    brokerObserved: brokerTermination
      ? { source: brokerTermination.source || null, reason: brokerTermination.reason || null, terminated: brokerTermination.terminated === true }
      : null,
    capturedAt,
  });
}

/**
 * One line the failed card can render. The tail is the same bounded, redacted
 * text that was stored — never a second, differently-sized rendering.
 */
export function processExitDiagnosticSummary(diagnostic) {
  if (!diagnostic) return null;
  const parts = [
    `exitCode=${diagnostic.exitCode === null ? 'null' : diagnostic.exitCode}`,
    `signal=${diagnostic.signal || 'none'}`,
    `termination=${diagnostic.terminationSource}`,
    `actor=${diagnostic.terminationActor}`,
  ];
  const tail = String(diagnostic.tailText || '').replace(/\s+/g, ' ').trim();
  return `${parts.join(' ')}${tail ? ` — last ${diagnostic.tailSource} output: ${tail}` : ''}`;
}

/**
 * Persist the diagnostic on the run's own queue row. Best effort by design:
 * failing to record a diagnosis must never fail the exit path, and a missing
 * record leaves the row saying less rather than something untrue.
 */
export function recordRunProcessExitDiagnostic(db, queueRowId, diagnostic) {
  if (!db?.prepare || !Number.isSafeInteger(Number(queueRowId)) || Number(queueRowId) <= 0 || !diagnostic) return null;
  try {
    const row = db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(Number(queueRowId));
    if (!row) return null;
    let metadata = {};
    try { metadata = row.metadata ? JSON.parse(row.metadata) || {} : {}; } catch { metadata = {}; }
    metadata.runProcessExitDiagnostic = {
      exitCode: diagnostic.exitCode,
      signal: diagnostic.signal,
      terminationSource: diagnostic.terminationSource,
      terminationActor: diagnostic.terminationActor,
      terminationDetail: diagnostic.terminationDetail,
      tailSource: diagnostic.tailSource,
      tailText: diagnostic.tailText,
      tailBytes: diagnostic.tailBytes,
      tailTruncated: diagnostic.tailTruncated,
      tailMaxBytes: diagnostic.tailMaxBytes,
      brokerObserved: diagnostic.brokerObserved,
      capturedAt: diagnostic.capturedAt,
    };
    db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), Number(queueRowId));
    return metadata.runProcessExitDiagnostic;
  } catch {
    return null;
  }
}
