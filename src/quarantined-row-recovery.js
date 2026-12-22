// #7835a — a row parked in `finalizing_blocked` by a WORKTREE_QUARANTINED hold
// must never be silently stranded, and an operator must always be able to clear
// one.
//
// Measured on q11608 (#7142): the recovery spine quarantined the row at
// 2026-09-05T02:28:52Z with `retryable:false` because pid 50304 (node.exe) and
// pid 48408 (codex.exe) were rooted in dependency-pool slot 4. Those processes
// appeared after attempt 2111's registered Codex runner was released by the
// launch deadline. The individual blocker PIDs have no retained ancestry
// snapshot, so their exact ownership cannot now be proven. They died long
// ago and slot 4 was reused, but nothing re-read the hold, cancel refused
// the status, and orbit_status showed the stale launch-deadline message. It sat
// there for 19 days.
//
// This module owns three read/decide helpers and one guarded write:
//   - recheckQuarantinedRow: re-evaluates the recorded blockers by process
//     IDENTITY (never PID existence alone) and, only when every one is gone AND
//     the quarantined slot is still attributable to this row AND no live process
//     is rooted in it, flips the hold to operator-actionable. It never changes
//     the row's status, so nothing here can launch a row.
//   - evaluateBlockedRowCancellation: decides whether a finalizing_blocked row
//     may be cancelled (no attributable commit, no unpublished work).
//   - holdingReasonForRow: the plain-language reason that currently holds a row.
import { inspectOwnedProcessTree, createProcessIdentity, getReleaseHostIdentity, getSelfBuildProcessStartMarker } from './modules/release-self-build.js';
import { inspectWindowsProcess } from './windows-process-inspector-dispatch.js';
import { detectLiveProcessesRootedInWorktree } from './live-worktree-processes.js';
import { defaultRunGitAsync, getRunLifecycle, setPoolSlotState } from './worktree-run-isolation.js';
import { readStoredRunIntegrationRows } from './run-truth.js';

export const WORKTREE_QUARANTINE_STATE = 'WORKTREE_QUARANTINED';

export const QUARANTINE_RECHECK_OUTCOMES = Object.freeze({
  RELEASED: 'released',
  STILL_BLOCKED: 'still-blocked',
  PID_REUSED: 'pid-reused',
  UNVERIFIABLE: 'unverifiable',
  SLOT_REASSIGNED: 'slot-reassigned',
  SLOT_NOT_ATTRIBUTABLE: 'slot-not-attributable',
  SLOT_BUSY: 'slot-busy',
  SCAN_UNCERTAIN: 'scan-uncertain',
  ROW_CHANGED: 'row-changed',
});

// A recheck runs inside the hourly settlement maintenance pass
// (_runSettlementMaintenance), whose own cadence is the throttle: no timer is
// added here. Per row, one Win32_Process scan measured 1,932ms idle
// (src/live-worktree-processes.js); only rows whose blockers are already gone
// reach that scan.

function objectValue(value) {
  if (!value) return null;
  if (typeof value === 'object' && !Array.isArray(value)) return value;
  try {
    const parsed = JSON.parse(String(value));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch { return null; }
}

function positivePid(value) {
  const pid = Number(value);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
}

function text(value) {
  const normalized = String(value ?? '').trim();
  return normalized || null;
}

/**
 * Parse the blocking processes and slot out of a quarantine hold. Current holds
 * carry structured `evidence.blockingProcesses`; holds written before that (the
 * q11608 shape) only carry the human sentence, so the pids are recovered from
 * "pid 50304 (node.exe), pid 48408 (codex.exe)". Identity is only ever taken
 * from structured evidence — a sentence never proves identity.
 */
export function parseQuarantineHold(row) {
  const reason = objectValue(row?.terminal_reason ?? row?.terminalReason);
  if (!reason || String(reason.state || '').toUpperCase() !== WORKTREE_QUARANTINE_STATE) return null;
  const evidence = objectValue(reason.evidence) || {};
  const sentence = String(reason.reason || row?.error || '');
  let blockingProcesses = Array.isArray(evidence.blockingProcesses)
    ? evidence.blockingProcesses
      .map(proc => ({
        pid: positivePid(proc?.pid),
        command: text(proc?.command),
        startedAt: text(proc?.startedAt),
        identity: text(proc?.identity),
        hostIdentity: text(proc?.hostIdentity),
        platform: text(proc?.platform),
      }))
      .filter(proc => proc.pid)
    : [];
  if (!blockingProcesses.length) {
    const seen = new Set();
    for (const match of sentence.matchAll(/\bpid (\d+)(?: \(([^)]*)\))?/g)) {
      const pid = positivePid(match[1]);
      if (!pid || seen.has(pid)) continue;
      seen.add(pid);
      blockingProcesses.push({ pid, command: text(match[2]), startedAt: null, identity: null, hostIdentity: null, platform: null });
    }
  }
  const slotMatch = sentence.match(/Dependency pool slot (\d+)/i);
  const pathMatch = sentence.match(/rooted in (.+?): pid \d+/i);
  return {
    reason,
    evidence,
    sentence,
    retryable: reason.retryable !== false,
    blockingProcesses,
    slotId: positivePid(evidence.slotId) || positivePid(slotMatch?.[1]),
    worktreePath: text(evidence.worktreePath) || text(pathMatch?.[1]),
    quarantinedAt: text(evidence.quarantinedAt) || text(row?.completed_at),
    recheck: objectValue(evidence.recheck),
  };
}

async function defaultProbeProcess(pid, platform = process.platform) {
  if (platform === 'win32') return inspectWindowsProcess(pid, { cache: false });
  try {
    process.kill(pid, 0);
    return { pid };
  } catch (error) {
    if (error?.code === 'ESRCH') return null;
    if (error?.code === 'EPERM') return { pid };
    throw error;
  }
}

async function defaultStartMarker(pid, platform = process.platform) {
  if (platform === 'win32') return text((await inspectWindowsProcess(pid, { cache: false }))?.startedAt);
  return getSelfBuildProcessStartMarker(pid);
}

/**
 * Capture a stable identity for each blocking process at quarantine time, in
 * exactly the shape inspectOwnedProcessTree (#7507) re-validates later. A
 * process whose start marker cannot be read keeps pid+command only and is
 * re-checked conservatively (see classifyBlockingProcess).
 */
export async function captureBlockingProcessIdentities(processes, {
  platform = process.platform,
  hostIdentity = getReleaseHostIdentity(),
  startMarker = defaultStartMarker,
} = {}) {
  const captured = [];
  for (const proc of Array.isArray(processes) ? processes : []) {
    const pid = positivePid(proc?.pid);
    if (!pid) continue;
    let startedAt = null;
    try { startedAt = text(await startMarker(pid, platform)); } catch { startedAt = null; }
    captured.push({
      pid,
      command: text(proc?.command),
      startedAt,
      identity: startedAt ? createProcessIdentity(pid, startedAt, hostIdentity) : null,
      hostIdentity: startedAt ? hostIdentity : null,
      platform: startedAt ? platform : null,
    });
  }
  return captured;
}

/**
 * Is this recorded blocker verifiably gone?
 *   gone         — nothing holds the pid (the original cannot be alive).
 *   alive        — the pid still carries the recorded identity.
 *   pid-reused   — a DIFFERENT process now holds the pid. It is not the
 *                  original, so it is never treated as the blocker, but it is
 *                  not proof either: the release waits for an operator.
 *   unverifiable — something holds the pid and no identity was recorded, so
 *                  Orbit cannot tell the original from a reuse.
 *   unknown      — the inspection itself failed.
 * Only `gone` counts toward releasing a quarantine.
 */
export async function classifyBlockingProcess(blocker, {
  platform = process.platform,
  inspectTree = inspectOwnedProcessTree,
  enumerateProcesses = null,
  probeProcess = defaultProbeProcess,
} = {}) {
  const pid = positivePid(blocker?.pid);
  if (!pid) return { pid: null, state: 'unknown', reason: 'pid-missing' };
  if (blocker.startedAt && blocker.identity && blocker.hostIdentity) {
    let inspection;
    try {
      inspection = await inspectTree({
        process_pid: pid,
        process_started_at: blocker.startedAt,
        process_identity: blocker.identity,
        process_group_or_job_id: `tree-root:${pid}`,
        host_platform: blocker.platform || platform,
        host_identity: blocker.hostIdentity,
      }, { platform, ...(enumerateProcesses ? { enumerateProcesses } : {}) });
    } catch (error) {
      return { pid, state: 'unknown', reason: `inspection-failed:${error?.message || error}` };
    }
    if (inspection?.verdict === 'owned') return { pid, state: 'alive', reason: inspection.reason };
    if (inspection?.reason === 'recorded_root_not_running') return { pid, state: 'gone', reason: inspection.reason };
    if (inspection?.reason === 'recorded_root_identity_mismatch') return { pid, state: 'pid-reused', reason: inspection.reason };
    // Any other mismatch concerns a descendant of a root that still carries the
    // recorded identity, so the blocker itself is alive.
    if (inspection?.verdict === 'mismatch') return { pid, state: 'alive', reason: inspection.reason };
    return { pid, state: 'unknown', reason: inspection?.reason || 'inspection-unknown' };
  }
  let live;
  try { live = await probeProcess(pid, platform); } catch (error) {
    return { pid, state: 'unknown', reason: `probe-failed:${error?.message || error}` };
  }
  return live
    ? { pid, state: 'unverifiable', reason: 'pid-present-identity-not-recorded' }
    : { pid, state: 'gone', reason: 'pid-not-running' };
}

function readPoolSlot(db, slug, slotId) {
  if (!slug || !slotId) return null;
  try {
    return db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?').get(String(slug), Number(slotId)) || null;
  } catch { return null; }
}

/**
 * Is the quarantined slot still this row's? `owned-by-row` and
 * `released-from-row` are the only answers that permit touching it.
 */
export function quarantinedSlotAttribution({ queueRowId, slot }) {
  const rowId = Number(queueRowId);
  if (!slot) return { state: 'unknown', detail: 'the quarantined slot has no pool record' };
  const owner = positivePid(slot.owner_queue_row_id);
  const releasedFrom = positivePid(slot.released_from_queue_row_id);
  if (owner === rowId) return { state: 'owned-by-row' };
  if (owner) return { state: 'reassigned', detail: `slot ${slot.slot_id} is now owned by q${owner}` };
  if (releasedFrom === rowId && String(slot.state || '') !== 'available') return { state: 'released-from-row' };
  return { state: 'not-attributable', detail: `slot ${slot.slot_id} is ${slot.state || 'unknown'} and no longer recorded against q${rowId}` };
}

function processSummary(processes) {
  return processes.map(proc => `pid ${proc.pid}${proc.command ? ` (${proc.command})` : ''}`).join(', ');
}

function writeRecheck(db, row, parsed, recheck, { retryable = parsed.retryable, headline = undefined } = {}) {
  const nextReason = {
    ...parsed.reason,
    retryable,
    ...(headline ? { headline } : {}),
    evidence: {
      ...parsed.evidence,
      blockingProcesses: parsed.blockingProcesses,
      ...(parsed.slotId ? { slotId: parsed.slotId } : {}),
      ...(parsed.worktreePath ? { worktreePath: parsed.worktreePath } : {}),
      recheck,
    },
  };
  const result = db.prepare(`UPDATE prompts SET terminal_reason = ?
    WHERE id = ? AND status = 'finalizing_blocked' AND terminal_reason IS ?`)
    .run(JSON.stringify(nextReason), Number(row.id), row.terminal_reason ?? null);
  return Number(result.changes || 0) === 1;
}

function immediate(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const value = fn();
    db.exec('COMMIT');
    return value;
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* preserve the original error */ }
    throw error;
  }
}

/**
 * Re-evaluate one quarantined row. Never changes its status (so it can never be
 * launched from here), never touches a slot owned by another run, and never
 * returns a slot while a live process is rooted in it.
 */
export async function recheckQuarantinedRow({
  db,
  row,
  now = () => new Date(),
  platform = process.platform,
  inspectTree = inspectOwnedProcessTree,
  enumerateProcesses = null,
  probeProcess = defaultProbeProcess,
  detectWorktreeProcesses = detectLiveProcessesRootedInWorktree,
  log = () => {},
} = {}) {
  const queueRowId = Number(row?.id);
  const parsed = parseQuarantineHold(row);
  if (!parsed || String(row?.status || '').toLowerCase() !== 'finalizing_blocked') {
    return { queueRowId, skipped: 'not-quarantined' };
  }
  if (parsed.retryable) return { queueRowId, skipped: 'already-actionable' };
  const checkedAt = now().toISOString();
  const keep = (outcome, detail, extra = {}) => {
    // Persist only a changed outcome, so an hourly pass does not rewrite an
    // unchanged hold (and bump nothing that watches terminal_reason).
    const persisted = parsed.recheck?.outcome === outcome && parsed.recheck?.detail === detail
      ? false
      : writeRecheck(db, row, parsed, { checkedAt, outcome, detail, ...extra });
    return { queueRowId, released: false, outcome, detail, persisted, ...extra };
  };

  if (!parsed.blockingProcesses.length) {
    return keep(QUARANTINE_RECHECK_OUTCOMES.UNVERIFIABLE, 'the hold names no blocking process Orbit could re-check');
  }
  const classified = [];
  for (const blocker of parsed.blockingProcesses) {
    classified.push({ ...blocker, ...(await classifyBlockingProcess(blocker, { platform, inspectTree, enumerateProcesses, probeProcess })) });
  }
  const alive = classified.filter(proc => proc.state === 'alive');
  if (alive.length) return keep(QUARANTINE_RECHECK_OUTCOMES.STILL_BLOCKED, `${processSummary(alive)} still running`);
  const reused = classified.filter(proc => proc.state === 'pid-reused');
  if (reused.length) return keep(QUARANTINE_RECHECK_OUTCOMES.PID_REUSED, `${processSummary(reused)} now belong to a different process`);
  const unproven = classified.filter(proc => proc.state !== 'gone');
  if (unproven.length) return keep(QUARANTINE_RECHECK_OUTCOMES.UNVERIFIABLE, `${processSummary(unproven)} could not be proven gone`);

  const lifecycle = getRunLifecycle(db, queueRowId);
  const slug = lifecycle?.slug || row.project || null;
  const slotId = positivePid(lifecycle?.ownership?.slotId) || parsed.slotId;
  const slot = readPoolSlot(db, slug, slotId);
  const attribution = quarantinedSlotAttribution({ queueRowId, slot });
  if (attribution.state === 'reassigned') {
    return keep(QUARANTINE_RECHECK_OUTCOMES.SLOT_REASSIGNED, attribution.detail);
  }
  if (attribution.state !== 'owned-by-row' && attribution.state !== 'released-from-row') {
    return keep(QUARANTINE_RECHECK_OUTCOMES.SLOT_NOT_ATTRIBUTABLE, attribution.detail);
  }
  let scan;
  try {
    scan = await detectWorktreeProcesses({ worktreePath: slot.worktree_path, platform, includeCommandLine: true });
  } catch (error) {
    scan = { processes: [], diagnostics: [{ error: error?.message || String(error) }] };
  }
  if (scan?.diagnostics?.length) {
    return keep(QUARANTINE_RECHECK_OUTCOMES.SCAN_UNCERTAIN, 'Orbit could not prove the slot process-free');
  }
  const rooted = Array.isArray(scan?.processes) ? scan.processes : [];
  if (rooted.length) {
    return keep(QUARANTINE_RECHECK_OUTCOMES.SLOT_BUSY, `${processSummary(rooted)} still rooted in slot ${slot.slot_id}`);
  }

  const detail = `the recorded processes (${processSummary(classified)}) have ended and slot ${slot.slot_id} was returned for repair`;
  const applied = immediate(db, () => {
    const liveSlot = readPoolSlot(db, slug, slot.slot_id);
    const liveAttribution = quarantinedSlotAttribution({ queueRowId, slot: liveSlot });
    if (liveAttribution.state !== 'owned-by-row' && liveAttribution.state !== 'released-from-row') {
      return { ok: false, outcome: QUARANTINE_RECHECK_OUTCOMES.SLOT_REASSIGNED, detail: liveAttribution.detail };
    }
    const written = writeRecheck(db, row, parsed, {
      checkedAt,
      outcome: QUARANTINE_RECHECK_OUTCOMES.RELEASED,
      detail,
      slotId: slot.slot_id,
    }, {
      retryable: true,
      headline: 'Quarantine cleared — the blocking processes have ended',
    });
    if (!written) return { ok: false, outcome: QUARANTINE_RECHECK_OUTCOMES.ROW_CHANGED, detail: 'the row changed during the recheck' };
    if (liveAttribution.state === 'owned-by-row') {
      // Same release shape as the #6059 operator abandon: the working copy still
      // holds this row's run, so it goes to cleanup-pending for the existing
      // rebuild, never straight to available.
      setPoolSlotState(db, slug, slot.slot_id, 'cleanup-pending', {
        lastError: `Quarantine for q${queueRowId} re-checked: ${detail}.`,
        clearOwner: true,
        releasedFromQueueRowId: queueRowId,
      });
    }
    return { ok: true, slotAction: liveAttribution.state === 'owned-by-row' ? 'returned-for-repair' : 'already-returned' };
  });
  if (!applied.ok) return { queueRowId, released: false, outcome: applied.outcome, detail: applied.detail, persisted: false };
  log(`[quarantine-recheck] q${queueRowId}: ${detail}; row is now operator-actionable (retry or cancel), not launched`);
  return { queueRowId, released: true, outcome: QUARANTINE_RECHECK_OUTCOMES.RELEASED, detail, slotId: slot.slot_id, slotAction: applied.slotAction };
}

/** Re-check every quarantined row. Used on startup and by the hourly pass. */
export async function recheckQuarantinedRows({ db, log = () => {}, ...options } = {}) {
  let rows = [];
  try {
    rows = db.prepare(`SELECT * FROM prompts
      WHERE status = 'finalizing_blocked' AND terminal_reason LIKE '%${WORKTREE_QUARANTINE_STATE}%'
      ORDER BY id ASC`).all();
  } catch (error) {
    log(`[quarantine-recheck] query failed: ${error?.message || error}`);
    return { checked: 0, released: [], results: [] };
  }
  const results = [];
  for (const row of rows) {
    try {
      results.push(await recheckQuarantinedRow({ db, row, log, ...options }));
    } catch (error) {
      log(`[quarantine-recheck] q${row.id}: recheck failed — ${error?.message || error}`);
      results.push({ queueRowId: Number(row.id), error: error?.message || String(error) });
    }
  }
  return {
    checked: results.filter(result => !result.skipped).length,
    released: results.filter(result => result.released).map(result => result.queueRowId),
    results,
  };
}

// ── cancellation ────────────────────────────────────────────────────────────

const HASH_RE = /^[0-9a-f]{7,64}$/i;

async function attributableCommits(db, row, { projectRoot, runGit }) {
  const commits = new Set();
  const ignored = new Set();
  let ownership = null;
  try { ownership = getRunLifecycle(db, row.id)?.ownership || null; } catch { /* use recorded commits conservatively */ }
  const runBranch = text(ownership?.runBranch);
  const baseline = text(ownership?.baselineCommit)?.toLowerCase();
  const transactions = readStoredRunIntegrationRows(db, 'by-queue-row', { queueRowId: Number(row.id) });
  const ignoredLogIntegration = transactions.some(transaction =>
    transaction.integration_method === 'ignored_log_only' && transaction.state_authority === 'log');
  const isLogOnly = async (hash) => {
    if (!projectRoot) return false;
    let shown;
    try { shown = await runGit(projectRoot, ['show', '--format=', '--name-only', hash], { timeout: 15_000 }); }
    catch { return false; }
    if (!shown?.ok) return false;
    const paths = String(shown.stdout || '').split(/\r?\n/).map(path => path.trim()).filter(Boolean);
    return paths.length > 0 && paths.every(path => path === 'COMPLETION_LOG.md' || path === 'COMPLETION_LOG.archive.md');
  };
  try {
    for (const record of db.prepare('SELECT commit_hash, baseline_commit, run_branch FROM prompt_run_commits WHERE queue_row_id = ?').all(Number(row.id))) {
      const hash = text(record?.commit_hash)?.toLowerCase();
      if (!hash || !HASH_RE.test(hash)) continue;
      if (hash === baseline || hash === text(record.baseline_commit)?.toLowerCase()
          || (ignoredLogIntegration && runBranch && text(record.run_branch) && text(record.run_branch) !== runBranch)
          || await isLogOnly(hash)) {
        ignored.add(hash);
      } else commits.add(hash);
    }
  } catch { /* table absent on an older schema: other records remain authoritative */ }
  try {
    for (const record of db.prepare('SELECT commit_hash FROM prompt_commit_ownership WHERE queue_row_id = ?').all(Number(row.id))) {
      const hash = text(record?.commit_hash)?.toLowerCase();
      if (!hash || !HASH_RE.test(hash) || ignored.has(hash)) continue;
      if (hash === baseline || await isLogOnly(hash)) ignored.add(hash);
      else commits.add(hash);
    }
  } catch { /* table absent on an older schema: other records remain authoritative */ }
  // A direct verified hash can be projected from a post-commit receipt. The
  // receipt's baseline or log-only tree is stronger evidence than that
  // projection. A different run branch only wins when integration already
  // classified this row's recorded commit as ignored_log_only (q12453).
  for (const value of [row?.run_commit_hash, row?.commit_verified_hash, row?.integrated_commit_hash, row?.reported_commit_hash]) {
    const hash = text(value)?.toLowerCase();
    if (hash && HASH_RE.test(hash) && !ignored.has(hash)) commits.add(hash);
  }
  for (const transaction of transactions) {
    if (transaction.integration_method === 'ignored_log_only' && transaction.state_authority === 'log') continue;
    for (const value of [transaction.run_commit_hash, transaction.integrated_commit_hash]) {
      const hash = text(value);
      if (hash && HASH_RE.test(hash) && !ignored.has(hash.toLowerCase())) commits.add(hash.toLowerCase());
    }
  }
  return [...commits];
}

/**
 * May this `finalizing_blocked` row be cancelled? Only when it has no
 * attributable commit and no unpublished work. Any doubt refuses, with the
 * reason in plain words. Rows in any other status are not decided here, so
 * every other cancel path keeps its behaviour.
 */
export async function evaluateBlockedRowCancellation({
  db,
  row,
  projectRoot = null,
  runGit = defaultRunGitAsync,
} = {}) {
  if (String(row?.status || '').toLowerCase() !== 'finalizing_blocked') return { applies: false };
  const label = row.authoritative_prompt_number || row.prompt_number ? `#${row.authoritative_prompt_number || row.prompt_number}` : `q${row.id}`;
  const refuse = (reason, evidence = {}) => ({ applies: true, allowed: false, reason, evidence });
  const commits = await attributableCommits(db, row, { projectRoot, runGit });
  if (commits.length) {
    return refuse(`Prompt ${label} has committed work (${commits.map(hash => hash.slice(0, 12)).join(', ')}) that cancelling would abandon. Integrate it, or use Abandon integration to keep the branch.`, { commits });
  }
  let lifecycle = null;
  try { lifecycle = getRunLifecycle(db, row.id); } catch { lifecycle = null; }
  const ownership = lifecycle?.ownership || null;
  const runBranch = text(ownership?.runBranch);
  if (runBranch) {
    if (!projectRoot) return refuse(`Orbit cannot check ${runBranch} for unpublished commits because the project has no configured path.`);
    const branchRef = `refs/heads/${runBranch.replace(/^refs\/heads\//, '')}`;
    const exists = await runGit(projectRoot, ['rev-parse', '--verify', '--quiet', branchRef], { timeout: 15_000 });
    if (exists?.ok) {
      const baseline = text(ownership?.baselineCommit);
      if (!baseline) return refuse(`Orbit cannot tell whether ${runBranch} holds unpublished work because the run recorded no baseline commit.`);
      const ahead = await runGit(projectRoot, ['rev-list', '--count', `${baseline}..${branchRef}`], { timeout: 15_000 });
      const count = Number(String(ahead?.stdout || '').trim());
      if (!ahead?.ok || !Number.isFinite(count)) return refuse(`Orbit could not check ${runBranch} for unpublished commits.`);
      if (count > 0) return refuse(`${runBranch} holds ${count} unpublished commit(s) from this prompt. Integrate it, or use Abandon integration to keep the branch.`, { runBranch, unpublishedCommits: count });
    } else if (Number(exists?.status) !== 1) {
      return refuse(`Orbit could not check ${runBranch} for unpublished commits.`);
    }
  }
  const slotId = positivePid(ownership?.slotId);
  const slot = slotId ? readPoolSlot(db, lifecycle.slug, slotId) : null;
  const attribution = slot ? quarantinedSlotAttribution({ queueRowId: row.id, slot }) : { state: 'none' };
  if (attribution.state === 'owned-by-row' || attribution.state === 'released-from-row') {
    const status = await runGit(slot.worktree_path, ['status', '--porcelain', '--untracked-files=normal'], { timeout: 15_000 });
    if (!status?.ok) return refuse(`Orbit could not check slot ${slot.slot_id} for uncommitted changes from this prompt.`);
    const changed = String(status.stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (changed.length) {
      return refuse(`Slot ${slot.slot_id} still holds ${changed.length} uncommitted change(s) from this prompt.`, { slotId: slot.slot_id, changedPaths: changed.slice(0, 20) });
    }
  }
  return { applies: true, allowed: true, reason: null, evidence: { runBranch, slotAttribution: attribution.state } };
}

// ── plain-language holding reason ───────────────────────────────────────────

function quarantineReason(parsed) {
  const procs = parsed.blockingProcesses.length
    ? ` (${parsed.blockingProcesses.map(proc => `pid ${proc.pid}${proc.command ? ` ${proc.command}` : ''}`).join(', ')})`
    : '';
  const base = `Its worktree slot was quarantined because other processes were still running in it${procs}.`;
  switch (parsed.recheck?.outcome) {
    case QUARANTINE_RECHECK_OUTCOMES.RELEASED:
      return `${base} Those processes have ended and the slot was returned for repair; retry or cancel this prompt.`;
    case QUARANTINE_RECHECK_OUTCOMES.STILL_BLOCKED:
    case QUARANTINE_RECHECK_OUTCOMES.SLOT_BUSY:
      return `${base} They were still running at the last check; cancel this prompt or wait for them to end.`;
    case QUARANTINE_RECHECK_OUTCOMES.SLOT_REASSIGNED:
    case QUARANTINE_RECHECK_OUTCOMES.SLOT_NOT_ATTRIBUTABLE:
      return `${base} The slot has since been reused by other runs, so Orbit will not release this prompt by itself; cancel or retry it.`;
    case QUARANTINE_RECHECK_OUTCOMES.PID_REUSED:
    case QUARANTINE_RECHECK_OUTCOMES.UNVERIFIABLE:
    case QUARANTINE_RECHECK_OUTCOMES.SCAN_UNCERTAIN:
      return `${base} Orbit cannot prove they have ended, so it will not release this prompt by itself; cancel or retry it.`;
    default:
      return parsed.retryable ? `${base} Retry or cancel this prompt.` : base;
  }
}

/**
 * The reason that CURRENTLY holds a row, in plain words. A finalizing_blocked
 * row is held by the terminal reason written on the transition into that
 * status; an earlier launch-stage message is history, not the holder.
 * Returns undefined when this helper has no opinion, so callers keep their
 * existing precedence for every other status.
 */
export function holdingReasonForRow(row) {
  if (String(row?.status || '').toLowerCase() !== 'finalizing_blocked') return undefined;
  const parsed = parseQuarantineHold(row);
  if (parsed) return quarantineReason(parsed);
  const reason = objectValue(row?.terminal_reason ?? row?.terminalReason);
  const fromReason = text(reason?.headline) || (typeof reason?.reason === 'string' ? text(reason.reason) : null);
  return fromReason || text(row?.error) || null;
}
