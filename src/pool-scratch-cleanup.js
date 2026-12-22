// Reuse owns scratch disposal; no idle janitor, timer, or separate state ledger.
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { withoutAsar } from './no-asar-fs.js';
import { physicalPathKey } from './physical-path-identity.js';
import { containedDeleteTarget, removeRunOrPoolTree, removeRunOrPoolTreeAsync } from './worktree-delete-containment.js';
import { POOL_OWNER_MARKER, isCurrentProvisionerMarker } from './pool-owner-file-contract.js';
import { MAX_REPARSE_SCAN_ENTRIES } from './worktree-reparse-scan.js';
import { getById } from './queue.js';
import { launchAttemptCleanupEvidence } from './launch-attempt-settlement.js';
import { POOL_SLOT_PRESERVED_AFTER_CRASH } from './worktree-isolation-contracts.js';

const terminal = new Set(['completed', 'complete', 'partial', 'failed', 'failed_setup', 'launch_failed',
  'cancelled', 'superseded', 'evidence_incomplete', 'evidence_conflict', 'complete_unknown', 'cleared_error']);
function ownerMayBeAlive(pid) {
  const numeric = Number(pid);
  if (!Number.isSafeInteger(numeric) || numeric <= 0) return false;
  try { process.kill(numeric, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; } // UNKNOWN is a hold, never dead.
}
const inside = (root, path) => {
  const a = physicalPathKey(root), b = physicalPathKey(path);
  return a && b && (a === b || b.startsWith(`${a}/`));
};
function info(path) {
  try { return lstatSync(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
function ownerRow(db, id) {
  return db ? getById(Number(id), { db, decorateDispatch: false }) : null;
}
function readPreviousOwnerMarker(worktreePath) {
  let contents;
  if (info(join(worktreePath, POOL_OWNER_MARKER))?.isSymbolicLink()) return null;
  try { contents = readFileSync(join(worktreePath, POOL_OWNER_MARKER), 'utf8'); }
  catch { return null; }
  try {
    const marker = JSON.parse(contents);
    return marker && typeof marker === 'object' && !Array.isArray(marker) ? marker : null;
  } catch { return null; }
}
function hasTable(db, name) {
  try { return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)); }
  catch { return false; }
}
function hasUnsettledAttempt(db, queueRowId) {
  if (!hasTable(db, 'prompt_launch_attempts')) return false;
  return Boolean(db.prepare(`SELECT 1 FROM prompt_launch_attempts
    WHERE queue_row_id = ? AND state IN ('claimed', 'settling') LIMIT 1`).get(Number(queueRowId)));
}
function settledEarlierAttempt(db, queueRowId, launchAttemptId) {
  if (!hasTable(db, 'prompt_launch_attempts')) return null;
  const attempt = db.prepare('SELECT * FROM prompt_launch_attempts WHERE queue_row_id = ? AND launch_attempt_id = ?')
    .get(Number(queueRowId), String(launchAttemptId));
  if (!attempt?.outcome_recorded_at || attempt.row_application_state === 'pending') return null;
  if (attempt.state === 'launch_succeeded') {
    // An attempt that registered an agent is finished only once its exit settled.
    return Number(attempt.broker_exit_settled) === 1 ? attempt : null;
  }
  if (!['launch_released', 'launch_abandoned'].includes(attempt.state)) return null;
  let payload = {};
  try { payload = JSON.parse(attempt.application_payload || '{}') || {}; } catch { return null; }
  const legacyPreSpawnExit = !Object.hasOwn(payload, 'childExitConfirmed')
    && payload.failureClass === 'stage_timeout'
    && ['runner_selected', 'session_bootstrap'].includes(attempt.failure_stage);
  // The same proof launchAttemptCleanupEvidence accepts, read per attempt: the
  // operation settled or its child exit was confirmed before the release.
  return payload.operationSettled === true || payload.childExitConfirmed === true || legacyPreSpawnExit
    ? attempt : null;
}

/**
 * #8368 — the slot row names the CURRENT holder; a marker on disk may still
 * name the run that held the slot before it (that run's return never ran).
 * The earlier holder counts as finished only on durable evidence:
 *   - another row (any lineage, e.g. a superseded predecessor) that is terminal
 *     with no unsettled launch attempt, or whose exact attempt settled; or
 *   - an EARLIER launch attempt of the very row that holds the slot now, when
 *     that attempt settled or the row itself is terminal with no unsettled
 *     attempt.
 * A missing row or attempt is never evidence, and callers still probe the
 * marker's recorded process: a live or unknown owner is never reclassified.
 */
export function priorPoolOwnerSettled(db, marker, holder = {}) {
  if (!db || !marker || typeof marker !== 'object' || Array.isArray(marker)) return null;
  const holderRowId = Number(holder.queueRowId);
  if (!Number.isSafeInteger(holderRowId) || holderRowId <= 0 || !holder.runToken) return null;
  if (holder.slotId != null && Number(marker.slotId) !== Number(holder.slotId)) return null;
  if (!marker.runToken || marker.runToken === holder.runToken) return null;
  const row = ownerRow(db, marker.queueRowId);
  if (!row) return null;
  const sameRow = Number(marker.queueRowId) === holderRowId;
  if (sameRow && (!marker.launchAttemptId || marker.launchAttemptId === holder.launchAttemptId)) return null;
  // A terminal row with no claimed/settling attempt has no attempt left to
  // finish, whether the marker names a predecessor row or an earlier attempt of
  // the holder itself (relaunch churn re-claims a slot without rewriting it).
  if (terminal.has(row.status) && !hasUnsettledAttempt(db, marker.queueRowId)) {
    return { kind: sameRow ? 'terminal-holder-earlier-attempt' : 'terminal-predecessor', row };
  }
  if (!sameRow) {
    const evidence = launchAttemptCleanupEvidence(db, marker);
    return evidence ? { kind: 'settled-attempt', row, evidence } : null;
  }
  const attempt = settledEarlierAttempt(db, marker.queueRowId, marker.launchAttemptId);
  return attempt ? { kind: 'earlier-attempt', row, attempt } : null;
}

function heldBy(slot, owner) {
  return Boolean(owner && slot?.owner_queue_row_id != null
    && Number(slot.owner_queue_row_id) === Number(owner.queueRowId)
    && slot.owner_run_token === (owner.runToken ?? null));
}

// #8482 — a launch_succeeded attempt only proves the agent started, so the
// attempt evidence below cannot by itself prove a run finished. A row still
// running on an attempt that registered an agent keeps its slot, whatever its
// owner PID probe says; q13175's slot was scratched at 15:04Z on 2026-11-09
// because its dead PID read as a finished owner. An attempt that never
// registered an agent (post-claim retirement) is not held: nothing ran there.
const RUNNING_OWNER_STATUSES = new Set(['running', 'awaiting_input', 'needs_input', 'finalizing', 'cancel_requested']);
function attemptRegisteredAgent(db, queueRowId, launchAttemptId) {
  if (!launchAttemptId || !hasTable(db, 'prompt_launch_attempts')) return false;
  return db.prepare(`SELECT 1 FROM prompt_launch_attempts
    WHERE queue_row_id = ? AND launch_attempt_id = ? AND state = 'launch_succeeded' LIMIT 1`)
    .get(Number(queueRowId), String(launchAttemptId)) != null;
}
// #8651 — the run itself returning its own slot after its agent exited
// (status finalizing, caller holds the fence with the marker's run token) is
// not "another actor scratching a live run". #8482's hold refused that
// return, so every finished run's slot stayed checked out and the release
// gate's post-run return tests failed from 83a8cb6f4 onward. Crash recovery
// is still held by POOL_SLOT_PRESERVED_AFTER_CRASH above, and every other
// running status still holds.
function ownFinalizingReturn(row, marker, slotOwner) {
  return String(row.status || '') === 'finalizing' && slotOwner != null
    && Number(slotOwner.queueRowId) === Number(row.id)
    && (slotOwner.runToken ?? null) != null
    && (marker?.runToken ?? null) === (slotOwner.runToken ?? null);
}
export function scratchHoldReason(db, { slotId, worktreePath, marker, row, slotOwner = null }) {
  if (db && hasTable(db, 'worktree_dependency_pool')) {
    const slot = db.prepare('SELECT state FROM worktree_dependency_pool WHERE slot_id = ? AND worktree_path = ?')
      .get(Number(slotId), worktreePath);
    if (slot?.state === POOL_SLOT_PRESERVED_AFTER_CRASH) return 'the slot is preserved after a crash for its author to recover';
  }
  if (!row || !RUNNING_OWNER_STATUSES.has(String(row.status || ''))) return null;
  if (ownFinalizingReturn(row, marker, slotOwner)) return null;
  const attemptId = marker?.launchAttemptId || row.launch_attempt_id || null;
  if (marker?.launchAttemptId && row.launch_attempt_id && row.launch_attempt_id !== marker.launchAttemptId) return null;
  if (row.launch_state !== 'accepted' && !(db && attemptRegisteredAgent(db, row.id, attemptId))) return null;
  return `run q${row.id} still reads ${row.status}${row.launch_state ? `/${row.launch_state}` : ''} on the attempt that owns this slot`;
}

function assertPreviousOwner({ db, slotId, worktreePath, isOwnerAlive = ownerMayBeAlive, slotOwner = null }, marker) {
  const row = ownerRow(db, marker.queueRowId);
  const evidence = launchAttemptCleanupEvidence(db, marker);
  // #8368 — the caller may itself hold the slot fence (a new acquirer, a fenced
  // repair, a terminal release). Its own claim is not "ownership changed", and
  // an earlier settled attempt of its own row is not an unfinished owner.
  const prior = slotOwner ? priorPoolOwnerSettled(db, marker, { ...slotOwner, slotId }) : null;
  const keep = reason => { throw new Error(`Keeping slot ${slotId}'s worktree and scratch files: ${reason}.`); };
  const hold = scratchHoldReason(db, { slotId, worktreePath, marker, row, slotOwner });
  if (hold) keep(hold);
  if (Number(marker.slotId) !== Number(slotId) || !row) keep('the previous run owner cannot be matched');
  if (!terminal.has(row.status) && !evidence && !prior) keep(`previous run q${marker.queueRowId} has no confirmed finished attempt`);
  if (isOwnerAlive(row.owner_pid) || (evidence && isOwnerAlive(evidence.lifecycle.owner_pid))) {
    keep(`previous run q${marker.queueRowId}'s agent is still running or its exit cannot be verified`);
  }
  // A server marker is provisional, never agent liveness. Only THIS process
  // with its start identity can take that exception; foreign live/UNKNOWN
  // identities stay protected, even if a marker calls itself a provisioner.
  const selfProvisioner = isCurrentProvisionerMarker(marker);
  if (!selfProvisioner && isOwnerAlive(marker.ownerPid)) keep('the recorded owner process is still running or cannot be verified');
  if (evidence) {
    if (physicalPathKey(evidence.ownership.worktreePath) !== physicalPathKey(worktreePath)) keep('the attempt belongs to another worktree');
    const slot = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slot_id = ? AND worktree_path = ?').get(Number(slotId), worktreePath);
    const callerHolds = heldBy(slot, slotOwner);
    // A holder's provisional server PID is this process, never agent liveness.
    // Any other live/unknown owner process, or a repair the caller does not
    // itself hold, still keeps the slot.
    const ownerPidIsProvisioner = callerHolds && isCurrentProvisionerMarker({
      ownerPid: slot.owner_pid, ownerProcessStartedAt: slot.owner_process_started_at || undefined,
    });
    if (!slot || (slot.repair_token && slot.repair_token !== (slotOwner?.repairToken ?? null))
        || (slot.owner_queue_row_id != null && !heldBy(slot, marker) && !callerHolds)
        || (!ownerPidIsProvisioner && isOwnerAlive(slot.owner_pid))) {
      keep('slot ownership changed or a slot operation is still active');
    }
  }
  return marker.queueRowId;
}

// Called only on the scan worker (or the existing synchronous pool worker).
// Never follows links. Foreign Git roots and scratch owner markers are disposable;
// only this repository's registered session worktrees need ownership checks.
export function scanPoolScratchSync({ worktreePath, commonDir }) {
  return withoutAsar(() => scanPoolScratchWithoutAsar({ worktreePath, commonDir }));
}

function scanPoolScratchWithoutAsar({ worktreePath, commonDir }) {
  const root = join(worktreePath, '.orbit', 'tmp');
  const target = containedDeleteTarget(root, worktreePath);
  const result = { root, target, present: Boolean(info(target)), bytes: 0, files: 0, registrations: [] };
  if (result.present && !info(target).isSymbolicLink()) {
    const pending = [root];
    let entries = 0;
    while (pending.length) {
      const path = pending.pop();
      for (const name of readdirSync(path)) {
        if (++entries > MAX_REPARSE_SCAN_ENTRIES) throw new Error('scratch inventory exceeded reparse scan entry limit');
        const child = join(path, name), stat = lstatSync(child);
        if (stat.isSymbolicLink()) continue;
        if (stat.isDirectory()) pending.push(child);
        else { result.bytes += stat.size; result.files += 1; }
      }
    }
  }
  const registry = join(commonDir, 'worktrees');
  if (info(registry)) {
    for (const name of readdirSync(registry)) {
      const gitDir = join(registry, name);
      if (!info(gitDir)?.isDirectory() || info(gitDir).isSymbolicLink()) throw new Error(`unverifiable worktree registration: ${gitDir}`);
      const backlink = readFileSync(join(gitDir, 'gitdir'), 'utf8').trim();
      const path = dirname(resolve(gitDir, backlink));
      if (!inside(root, path)) continue;
      const owningCommonDir = resolve(gitDir, readFileSync(join(gitDir, 'commondir'), 'utf8').trim());
      result.registrations.push({ path, gitDir, commonDir: owningCommonDir });
    }
  }
  return result;
}

function worktreeSnapshot(result) {
  if (!result?.ok) throw new Error('scratch inventory could not read Git worktree authority');
  return String(result.stdout || '').trim().split(/\r?\n\r?\n/).filter(Boolean)
    .map(block => ({ block, path: block.split(/\r?\n/)[0].slice('worktree '.length) }));
}

// A shared sequence keeps the server and provisioning worker contracts equal.
// Drivers below supply their existing async/sync Git and deletion authorities.
function* cleanupSteps(options) {
  const { db, projectRoot, worktreePath, slotId, log = () => {}, isOwnerAlive = ownerMayBeAlive,
    isSessionClaimed = () => false, slotOwner = null } = options;
  const started = performance.now();
  // #8482 — checked before the empty-scratch early return: the slot reset that
  // follows this step is as destructive as the scratch discard, so a hold must
  // stop the whole reuse sequence, not only the .orbit/tmp delete.
  const heldMarker = readPreviousOwnerMarker(worktreePath);
  const hold = scratchHoldReason(db, { slotId, worktreePath, marker: heldMarker,
    row: heldMarker ? ownerRow(db, heldMarker.queueRowId) : null, slotOwner });
  if (hold) {
    log(`[pool-scratch] skipped slot=${slotId} reason=${hold.replace(/\s+/g, '-')} scratch=retained`);
    throw new Error(`Keeping slot ${slotId}'s worktree and scratch files: ${hold}.`);
  }
  const common = yield { kind: 'git', cwd: projectRoot, args: ['rev-parse', '--path-format=absolute', '--git-common-dir'] };
  if (!common.ok) throw new Error('scratch inventory could not resolve Git common directory');
  const commonDir = common.stdout.trim();
  const inventory = yield { kind: 'scan', payload: { worktreePath, commonDir } };
  if (!inventory.present && !inventory.registrations.length) return null;
  const marker = readPreviousOwnerMarker(worktreePath);
  if (!marker) {
    log(`[pool-scratch] skipped slot=${slotId} reason=owner-marker-unavailable scratch=retained`);
    return null;
  }
  const previousQueueRowId = assertPreviousOwner(options, marker);
  const snapshot = worktreeSnapshot(yield { kind: 'git', cwd: projectRoot, args: ['worktree', 'list', '--porcelain'] });
  if (!snapshot.some(tree => physicalPathKey(tree.path) === physicalPathKey(worktreePath))) {
    throw new Error('scratch discard refused: parent slot is not registered');
  }
  const records = inventory.registrations;
  const assertSessionsDead = (current) => {
    for (const record of current.registrations) {
      const tree = snapshot.find(entry => physicalPathKey(entry.path) === physicalPathKey(record.path));
      if (physicalPathKey(record.commonDir) !== physicalPathKey(commonDir)
          || !tree?.block.includes('branch refs/heads/session/')) continue;
      // Stop before a junction; never read a marker through one.
      if (containedDeleteTarget(record.path, worktreePath) !== resolve(record.path)) continue;
      let owner;
      const markerPath = join(record.path, '.orbit-session-owner.json');
      if (info(markerPath)?.isSymbolicLink()) continue;
      try { owner = JSON.parse(readFileSync(markerPath, 'utf8')); }
      catch { continue; } // An ownerless scratch worktree is disposable.
      if (!owner || typeof owner !== 'object') continue;
      if (isOwnerAlive(owner.ownerPid) || isSessionClaimed(owner.kind, owner.sessionId)) {
        throw new Error(`scratch discard refused: live session worktree at ${record.path}`);
      }
    }
  };
  assertSessionsDead(inventory);
  const expected = snapshot.filter(tree => info(tree.path)
    && !records.some(record => physicalPathKey(record.path) === physicalPathKey(tree.path)))
    .map(tree => physicalPathKey(tree.path));
  // Recheck the previous owner just before deletion; a successful salvage does
  // not authorize ignored bytes. Errors propagate to existing slot repair.
  const rechecked = yield { kind: 'scan', payload: { worktreePath, commonDir } };
  const identity = value => JSON.stringify([value.target, value.registrations]);
  if (identity(rechecked) !== identity(inventory)) throw new Error('scratch inventory changed before deletion');
  assertSessionsDead(rechecked);
  const recheckedOwner = readPreviousOwnerMarker(worktreePath);
  if (!recheckedOwner) {
    log(`[pool-scratch] skipped slot=${slotId} reason=owner-marker-unavailable scratch=retained`);
    return null;
  }
  assertPreviousOwner(options, recheckedOwner);
  if (JSON.stringify(recheckedOwner) !== JSON.stringify(marker)) throw new Error('Keeping scratch files: the previous owner marker changed during cleanup.');
  const tracked = yield { kind: 'git', cwd: worktreePath,
    args: ['ls-files', '--cached', '-z', '--', '.orbit/tmp'] };
  if (!tracked.ok || tracked.stdoutTruncated) throw new Error('scratch discard could not verify tracked paths');
  const trackedPaths = String(tracked.stdout || '').split('\0').filter(Boolean)
    .map(path => path.replaceAll('\\', '/').slice('.orbit/tmp/'.length));
  if (info(inventory.target)) {
    options.assertMutation?.();
    yield { kind: 'remove', path: inventory.root,
      options: { recursive: true, force: true, detachReparsePoints: true, allowedRoot: worktreePath,
        ...(trackedPaths.length ? { keepPaths: trackedPaths } : {}) } };
  }
  if (!trackedPaths.length && info(inventory.target)) throw new Error('scratch deletion incomplete; slot is not ready');
  for (const record of records) {
    // Dead scratch registrations may be locked by a finished test/helper.
    // Unlock only the deleted nested path, never the parent slot or its branch.
    if (!info(record.path) && info(join(record.gitDir, 'locked'))) {
      const unlocked = yield { kind: 'git', cwd: projectRoot, args: ['worktree', 'unlock', record.path] };
      if (!unlocked.ok) throw new Error(`scratch worktree unlock failed: ${record.path}`);
    }
  }
  const pruned = yield { kind: 'git', cwd: projectRoot, args: ['worktree', 'prune'] };
  if (!pruned.ok) throw new Error('scratch worktree prune failed');
  const after = worktreeSnapshot(yield { kind: 'git', cwd: projectRoot, args: ['worktree', 'list', '--porcelain'] });
  const remaining = new Set(after.map(tree => physicalPathKey(tree.path)));
  // Other slots may commit or register new worktrees while this helper runs.
  // Preserve their registrations, without freezing unrelated Git activity.
  if (expected.some(path => !remaining.has(path)) || after.some(tree => inside(inventory.root, tree.path))) {
    throw new Error('scratch registration verification failed: stale or unrelated registrations changed');
  }
  log(`[pool-scratch] cleaned slot=${slotId} previousQueueRowId=${previousQueueRowId} bytes=${inventory.bytes}->${trackedPaths.length ? 'tracked-retained' : '0'} files=${inventory.files}->${trackedPaths.length ? 'tracked-retained' : '0'} elapsedMs=${Math.round(performance.now() - started)} registrations=${records.length} trackedPaths=${trackedPaths.length}`);
  return inventory;
}

export function cleanupPoolScratchSync(options) {
  const steps = cleanupSteps(options);
  let step = steps.next();
  while (!step.done) {
    const task = step.value;
    options.assertMutation?.();
    const result = task.kind === 'git' ? options.runGit(task.cwd, task.args, { retainFullOutput: true })
      : task.kind === 'scan' ? scanPoolScratchSync(task.payload)
        : withoutAsar(() => removeRunOrPoolTree(task.path, options.projectRoot, task.options, 'pool-slot-scratch-reuse'));
    step = steps.next(result);
  }
  return step.value;
}

export async function cleanupPoolScratchAsync(options) {
  const executor = (await import('./scan-executor.js')).runScanTaskInWorker;
  const submit = options.runTask || ((name, payload) => executor(name, payload, { waitForCapacity: true }));
  const steps = cleanupSteps(options);
  let step = steps.next();
  while (!step.done) {
    const task = step.value;
    options.assertMutation?.();
    const result = task.kind === 'git' ? await options.runGit(task.cwd, task.args, { retainFullOutput: true })
      : task.kind === 'scan' ? await submit('pool-scratch-inventory', task.payload)
        : await removeRunOrPoolTreeAsync(task.path, options.projectRoot, task.options, 'pool-slot-scratch-reuse', { runTask: submit });
    step = steps.next(result);
  }
  return step.value;
}
