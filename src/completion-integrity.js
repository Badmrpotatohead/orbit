// ============================================================
// Orbit — Completion-Integrity Scanner (#3455)
// ============================================================
// Deterministic discrepancy DETECTOR for queue rows. Pure functions only —
// NO LLM, NO model calls, NO verdict mutation. The terminal-reason resolver
// (#3411) and the stuck-partial reconcile (#3453) stay authoritative for the
// VERDICT; this layer only DETECTS and FLAGS structural discrepancies between
// what a row CLAIMS (status / terminal_reason) and what git/process/db TRUTH
// actually shows.
//
// `scanRow(row, deps)` is a pure function of its inputs: git attribution, a
// scoped-dirty snapshot, declared outcome paths, and process-liveness probes
// are all fed in via `deps` (mirrors how resolveTerminalReason is wired). The
// caller gathers those facts using the SAME canonical attribution the rest of
// Orbit uses — buildProjection's ship-truth set + resolveAttributedCommit — so
// there is never a second, split-brain definition of "which commit ships #N".
//
// Attribution reuse (NEVER a fresh `git log --grep`):
//   - GHOST_SHIP / STALE_PARTIAL read `deps.attribution.nonLogHash`, which the
//     caller derives from buildProjection (the projection ship-truth set).
//   - MISATTRIBUTED reads `deps.attribution.attributed*`, which the caller
//     derives from resolveAttributedCommit.

import { parsePromptNumber, isChoreCommit } from './completion-projection.js';
import { TERMINAL_STATES } from './terminal-reason.js';

// ---------------------------------------------------------------------------
// Classes / severities
// ---------------------------------------------------------------------------

export const INTEGRITY_CLASS = Object.freeze({
  GHOST_SHIP: 'GHOST_SHIP',
  WORK_NOT_COMMITTED: 'WORK_NOT_COMMITTED',
  MISATTRIBUTED: 'MISATTRIBUTED',
  ORPHANED: 'ORPHANED',
  STUCK_PENDING: 'STUCK_PENDING',
  STALE_PARTIAL: 'STALE_PARTIAL',
});

export const SEVERITY = Object.freeze({ HIGH: 'high', MEDIUM: 'medium', LOW: 'low' });

// Cheap classes need only process/db/time facts (no git read) — safe to run on
// every sweep tick. Git classes need an attribution + scoped-dirty read and run
// on the heavier cadence (every Nth tick) and at finalize.
export const CHEAP_CLASSES = Object.freeze([
  INTEGRITY_CLASS.ORPHANED,
  INTEGRITY_CLASS.STUCK_PENDING,
]);
export const GIT_CLASSES = Object.freeze([
  INTEGRITY_CLASS.GHOST_SHIP,
  INTEGRITY_CLASS.WORK_NOT_COMMITTED,
  INTEGRITY_CLASS.MISATTRIBUTED,
  INTEGRITY_CLASS.STALE_PARTIAL,
]);
export const ALL_CLASSES = Object.freeze([...CHEAP_CLASSES, ...GIT_CLASSES]);

export const DEFAULT_STUCK_PENDING_MS = 30 * 60 * 1000; // 30 min

// ---------------------------------------------------------------------------
// Pure helpers (no I/O)
// ---------------------------------------------------------------------------

function firstLine(message) {
  return String(message || '').split(/\r?\n/, 1)[0].trim();
}

// Subject-line classifier only — mirrors queue-finalization's isRevertSubject.
// This is NOT an attribution definition; it classifies a message we were handed.
function isRevertSubject(message) {
  return firstLine(message).startsWith('Revert ');
}

function normPath(p) {
  return String(p || '').replace(/\\/g, '/').trim().replace(/^\.\//, '');
}

function isLogPath(p) {
  return /^COMPLETION_LOG(?:\.[^.]+)?(?:\.archive)?\.md$/i.test(normPath(p));
}

function samePath(a, b) {
  const x = normPath(a).toLowerCase();
  const y = normPath(b).toLowerCase();
  return !!x && (x === y || x.endsWith('/' + y) || y.endsWith('/' + x));
}

function parseTerminalReason(raw) {
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

function msTime(value) {
  const t = value ? new Date(value).getTime() : NaN;
  return Number.isFinite(t) ? t : NaN;
}

function rowPromptNumber(row, deps) {
  if (row.prompt_number != null && String(row.prompt_number).trim()) {
    return String(row.prompt_number).trim();
  }
  if (typeof deps.promptNumberFromRow === 'function') {
    try { return deps.promptNumberFromRow(row) || null; } catch { return null; }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Core scanner
// ---------------------------------------------------------------------------

/**
 * Scan a single queue row for completion-integrity discrepancies.
 *
 * @param {object} row  a prompts-table row (id, project, status, prompt_number,
 *   terminal_reason, started_at, completed_at, created_at, content, outcome_paths)
 * @param {object} deps  facts gathered by the caller:
 *   @param {object|null} deps.attribution  canonical attribution for this number:
 *     { nonLogHash, shareCount, attributedHash, attributedMessage, attributedSource, logOnlyCommits }
 *       - nonLogHash      buildProjection ship-truth commit (null = no substantive ship)
 *       - shareCount      # of distinct commits tagging this number (>=2 ⇒ collision)
 *       - attributedHash  resolveAttributedCommit hash (may be chore/run-window guess)
 *       - attributedMessage  subject of the attributed commit
 *   @param {{files:string[], diffStat?:string}|null} deps.dirty  run-window scoped `git status`
 *   @param {string[]} deps.outcomePaths  declared file_write outcome paths
 *   @param {string|null} deps.sessionId  row→sessionId ({slug}--q{id})
 *   @param {(sessionId:string)=>number|null} deps.getSessionPid  reads {sessionId}.pid lock
 *   @param {(pid:number)=>boolean} deps.isPidAlive  pid-utils canonical liveness probe
 *   @param {number|null} deps.rowPid  PID stored on the row (fallback)
 *   @param {number} deps.now  current time (ms)
 *   @param {number} deps.stuckPendingThresholdMs
 * @param {object} [options]
 *   @param {string[]} [options.classes]  which classes to evaluate (default ALL_CLASSES)
 * @returns {Promise<Array<{class,severity,detail,evidence}>>}
 */
export async function scanRow(row, deps = {}, options = {}) {
  const flags = [];
  if (!row || typeof row !== 'object') return flags;

  const classes = new Set(options.classes && options.classes.length ? options.classes : ALL_CLASSES);
  const status = String(row.status || '').toLowerCase();
  const promptNumber = rowPromptNumber(row, deps);
  const tr = parseTerminalReason(row.terminal_reason);
  const trState = tr?.state || null;
  const now = Number.isFinite(deps.now) ? deps.now : null;
  const manuallyResolved = String(row.verdict_source || row.verdictSource || '').toLowerCase() === 'manual'
    && trState === TERMINAL_STATES.SHIPPED;

  const isShipped = status === 'completed' || trState === TERMINAL_STATES.SHIPPED;
  const isPartialOrFailed = status === 'partial' || status === 'failed';
  const attribution = deps.attribution || null;

  // ── ORPHANED — 'running' row whose session process is dead, no verdict ──
  if (classes.has(INTEGRITY_CLASS.ORPHANED) && status === 'running' && !trState) {
    let pid = null;
    if (deps.sessionId && typeof deps.getSessionPid === 'function') {
      try { pid = await deps.getSessionPid(deps.sessionId); } catch { pid = null; }
    }
    if (pid == null && deps.rowPid != null) pid = Number(deps.rowPid) || null;
    let alive = false;
    if (pid != null && typeof deps.isPidAlive === 'function') {
      try { alive = !!(await deps.isPidAlive(pid)); } catch { alive = false; }
    }
    if (!alive) {
      flags.push({
        class: INTEGRITY_CLASS.ORPHANED,
        severity: SEVERITY.HIGH,
        detail: `Row is 'running' with no terminal reason, but its session process is not alive${pid != null ? ` (pid ${pid})` : ' (no live session PID found)'}. The run died mid-execution.`,
        evidence: {
          sessionId: deps.sessionId || null,
          pid: pid ?? null,
          status,
          startedAt: row.started_at || null,
        },
      });
    }
  }

  // ── STUCK_PENDING — 'pending' past threshold, never started running ──
  if (classes.has(INTEGRITY_CLASS.STUCK_PENDING) && status === 'pending' && !row.started_at) {
    const threshold = Number.isFinite(deps.stuckPendingThresholdMs)
      ? deps.stuckPendingThresholdMs
      : DEFAULT_STUCK_PENDING_MS;
    const createdMs = msTime(row.created_at);
    if (now != null && Number.isFinite(createdMs) && (now - createdMs) > threshold) {
      const ageMin = Math.round((now - createdMs) / 60000);
      flags.push({
        class: INTEGRITY_CLASS.STUCK_PENDING,
        severity: SEVERITY.MEDIUM,
        detail: `Row has been 'pending' for ${ageMin} min (threshold ${Math.round(threshold / 60000)} min) and never transitioned to 'running'. The queue may not be picking it up.`,
        evidence: {
          createdAt: row.created_at || null,
          ageMinutes: ageMin,
          thresholdMinutes: Math.round(threshold / 60000),
        },
      });
    }
  }

  // #5266 — a confirmed human override is an explicit integrity decision, not
  // inferred delivery evidence. Keep operational ORPHANED/STUCK_PENDING checks
  // above, but do not reopen completion-evidence flags the operator resolved.
  if (manuallyResolved) return flags;

  // ── GHOST_SHIP — marked shipped but the projection ship-truth set yields no
  //    commit touching a non-log file (only COMPLETION_LOG, or nothing). ──
  if (classes.has(INTEGRITY_CLASS.GHOST_SHIP) && isShipped && attribution) {
    if (!attribution.nonLogHash) {
      const logOnly = Array.isArray(attribution.logOnlyCommits) ? attribution.logOnlyCommits : [];
      flags.push({
        class: INTEGRITY_CLASS.GHOST_SHIP,
        severity: SEVERITY.HIGH,
        detail: logOnly.length
          ? `Marked shipped, but every commit tagged #${promptNumber} touches COMPLETION_LOG only — there is no code/work commit. Ghost ship.`
          : `Marked shipped, but no commit touching a non-log file is attributed to #${promptNumber} in the projection ship-truth set. Ghost ship.`,
        evidence: {
          promptNumber: promptNumber || null,
          attributedSource: attribution.attributedSource || 'none',
          logOnlyCommits: logOnly.slice(0, 10).map(c => ({
            hash: c?.hash || c?.shortHash || null,
            message: firstLine(c?.message),
          })),
        },
      });
    }
  }

  // ── WORK_NOT_COMMITTED — shipped/partial yet declared work is dirty on disk,
  //    never committed (the #3445/#3453 class). ──
  if (classes.has(INTEGRITY_CLASS.WORK_NOT_COMMITTED) && (isShipped || isPartialOrFailed) && attribution) {
    const hasCommit = !!attribution.nonLogHash;
    const dirtyFiles = Array.isArray(deps.dirty?.files) ? deps.dirty.files : [];
    const declared = (Array.isArray(deps.outcomePaths) ? deps.outcomePaths : [])
      .map(p => String(p || '').trim()).filter(Boolean);
    let offending;
    if (declared.length) {
      offending = dirtyFiles.filter(f => declared.some(d => samePath(d, f)));
    } else {
      offending = dirtyFiles.filter(f => !isLogPath(f));
    }
    if (!hasCommit && offending.length) {
      flags.push({
        class: INTEGRITY_CLASS.WORK_NOT_COMMITTED,
        severity: SEVERITY.HIGH,
        detail: declared.length
          ? `Row is '${status}' but declared outcome path(s) are dirty and uncommitted — work is on disk with no commit for #${promptNumber}.`
          : `Row is '${status}' but post-spawn changes are dirty and uncommitted — work is on disk with no commit for #${promptNumber}.`,
        evidence: {
          promptNumber: promptNumber || null,
          dirtyFiles: offending.slice(0, 20),
          declaredOutcomePaths: declared,
          diffStat: deps.dirty?.diffStat || '',
        },
      });
    }
  }

  // ── MISATTRIBUTED — resolveAttributedCommit picked a commit whose subject
  //    tags a DIFFERENT number, is a chore/Revert, or 2+ commits share #N. ──
  if (classes.has(INTEGRITY_CLASS.MISATTRIBUTED) && isShipped && attribution && attribution.attributedHash) {
    const msg = attribution.attributedMessage || '';
    const subjectNumber = parsePromptNumber(msg);
    const chore = isChoreCommit(msg);
    const revert = isRevertSubject(msg);
    const differentNumber = !!(subjectNumber && promptNumber
      && subjectNumber.toLowerCase() !== String(promptNumber).toLowerCase());
    const shareCount = Number(attribution.shareCount) || 0;
    const shared = shareCount >= 2;

    const reasons = [];
    if (differentNumber) reasons.push(`attributed commit subject tags #${subjectNumber}, not #${promptNumber}`);
    if (chore) reasons.push('attributed commit is a chore/bookkeeping commit');
    if (revert) reasons.push('attributed commit is a Revert');
    if (shared) reasons.push(`${shareCount} commits share tag #${promptNumber}`);

    if (reasons.length) {
      flags.push({
        class: INTEGRITY_CLASS.MISATTRIBUTED,
        severity: SEVERITY.MEDIUM,
        detail: `#${promptNumber} attribution is suspect: ${reasons.join('; ')}.`,
        evidence: {
          promptNumber: promptNumber || null,
          attributedCommit: attribution.attributedHash,
          attributedSubject: firstLine(msg),
          subjectNumber: subjectNumber || null,
          isChore: chore,
          isRevert: revert,
          shareCount: shareCount || 1,
        },
      });
    }
  }

  // ── STALE_PARTIAL — partial/failed but a real #N commit now exists (the
  //    #3453 reconcile should have promoted it; flag only if it hasn't). ──
  if (classes.has(INTEGRITY_CLASS.STALE_PARTIAL) && isPartialOrFailed && attribution && attribution.nonLogHash) {
    flags.push({
      class: INTEGRITY_CLASS.STALE_PARTIAL,
      severity: SEVERITY.MEDIUM,
      detail: `Row is '${status}' but a substantive commit for #${promptNumber} now exists in git — it should have been promoted to shipped by the reconcile.`,
      evidence: {
        promptNumber: promptNumber || null,
        commit: attribution.nonLogHash,
        attributedSource: attribution.attributedSource || null,
        status,
      },
    });
  }

  return flags;
}
