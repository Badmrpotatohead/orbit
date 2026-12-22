import { dirname } from 'node:path';
import { stat } from 'node:fs/promises';

import {
  cleanupReleaseWorktreeAsync,
  DEFAULT_BUILD_TIMEOUT_MS,
  getReleaseHostIdentity,
  getSelfBuildRecord,
  inspectOwnedProcessTree,
  releaseReleaseBuildLock,
  SELF_BUILD_RECONCILIATION_TERMINAL_PHASES,
  transitionSelfBuild,
} from './release-self-build.js';
import {
  detectLiveProcessesRootedInWorktree,
  terminateLiveProcessesRootedInWorktree,
} from '../live-worktree-processes.js';

function hasTable(db, tableName) {
  return !!db.prepare(`
    SELECT 1
      FROM sqlite_master
     WHERE type = 'table' AND name = ?
  `).get(String(tableName || ''));
}

function orphanedOwnerReason(evidence) {
  if (evidence?.reason === 'recorded_root_not_running') return evidence.reason;
  if (evidence?.verdict === 'mismatch' && evidence?.reason === 'recorded_root_identity_mismatch') {
    return evidence.reason;
  }
  return null;
}

async function inspectOwner(row, {
  platform,
  inspectOwnership,
  enumerateProcesses,
} = {}) {
  const options = { platform };
  if (typeof enumerateProcesses === 'function') options.enumerateProcesses = enumerateProcesses;
  return inspectOwnership(row, options);
}

function cancellationRefusal(code, error, ownerEvidence = null) {
  return { ok: false, statusCode: 409, code, error, ownerEvidence };
}

async function inspectBuildLog(db, row, now) {
  if (!hasTable(db, 'builds')) return { recent: false };
  const columns = db.prepare('PRAGMA table_info(builds)').all();
  if (!columns.some(column => column.name === 'log_path')) return { recent: false };
  const logPath = db.prepare('SELECT log_path FROM builds WHERE id = ?').get(row.legacy_build_id)?.log_path;
  if (!logPath) return { recent: false };
  try {
    const info = await stat(logPath);
    // Reuse the existing command runtime budget rather than introduce a second
    // orphan timeout. Recent output is positive activity evidence, not death.
    return { recent: now - info.mtimeMs <= DEFAULT_BUILD_TIMEOUT_MS };
  } catch (error) {
    return { recent: false, uncertain: error?.code !== 'ENOENT' };
  }
}

function closeLegacyBuild(db, row, terminalPhase) {
  if (!hasTable(db, 'builds')) return { closed: 0 };
  const result = db.prepare(`
    UPDATE builds
       SET status = @status,
           finished_at = @finished_at
     WHERE id = @id
       AND status IN ('preparing', 'running')
       AND finished_at IS NULL
  `).run({
    id: row.legacy_build_id,
    status: terminalPhase === 'cancelled' ? 'cancelled' : 'failed',
    finished_at: new Date().toISOString(),
  });
  return { closed: result.changes };
}

function releaseBuildLocks(db, buildId) {
  if (!hasTable(db, 'release_build_locks')) return { released: 0 };
  const locks = db.prepare('SELECT lock_key FROM release_build_locks WHERE owner_build_id = ?')
    .all(String(buildId || ''));
  return {
    released: locks.reduce((count, lock) => count + releaseReleaseBuildLock({
      db,
      buildId,
      lockKey: lock.lock_key,
    }).released, 0),
  };
}

function settleCancellation(db, row, terminalPhase, terminalFailureReason) {
  const settle = () => {
    const terminal = transitionSelfBuild({
      db,
      buildId: row.build_id,
      from: 'cancelling',
      to: terminalPhase,
      fields: {
        cancellation_confirmed_at: new Date().toISOString(),
        terminal_failure_reason: terminalFailureReason,
      },
    });
    const legacyBuild = closeLegacyBuild(db, row, terminalPhase);
    const lock = releaseBuildLocks(db, row.build_id);
    return { terminal, legacyBuild, lock };
  };
  return typeof db.transaction === 'function' ? db.transaction(settle)() : settle();
}

/**
 * Cancel or reconcile a self-build only after proving its recorded owner is
 * gone and activity inspection permits it. Automatic reconciliation preserves
 * surviving worktree processes; explicit cancellation can reap descendants of
 * a confirmed absent root, but a mismatched identity still fails closed.
 */
export async function terminateOrphanedSelfBuild({
  db,
  buildId,
  terminalPhase = 'cancelled',
  source = 'operator_cancel',
  platform = process.platform,
  hostIdentity = getReleaseHostIdentity(),
  inspectOwnership = inspectOwnedProcessTree,
  enumerateProcesses = null,
  detectWorktreeProcesses = detectLiveProcessesRootedInWorktree,
  terminateWorktreeProcesses = terminateLiveProcessesRootedInWorktree,
  cleanupWorktree = cleanupReleaseWorktreeAsync,
  now = Date.now,
  log = null,
} = {}) {
  if (!db) throw new Error('A database is required to cancel an orphaned self-build.');
  if (!['cancelled', 'interrupted'].includes(terminalPhase)) {
    throw new Error(`Unsupported orphaned self-build terminal phase: ${terminalPhase}.`);
  }
  let row = getSelfBuildRecord(buildId, { db });
  if (!row) return { ok: false, statusCode: 404, code: 'self-build-not-found', error: 'Self-build not found.' };
  if (SELF_BUILD_RECONCILIATION_TERMINAL_PHASES.includes(row.phase)) {
    return {
      ok: row.phase === terminalPhase,
      statusCode: row.phase === terminalPhase ? 200 : 409,
      code: `already-${row.phase}`,
      status: row.phase,
      alreadyTerminal: true,
      message: `This isolated self-build is already ${row.phase}.`,
    };
  }
  if (String(row.host_identity || '') !== String(hostIdentity || '')) {
    return cancellationRefusal(
      'owner-host-unverifiable',
      'Orbit cannot prove this build owner is dead because it belongs to a different host. Nothing was killed.',
    );
  }

  let ownerEvidence;
  try {
    ownerEvidence = await inspectOwner(row, { platform, inspectOwnership, enumerateProcesses });
  } catch (error) {
    return cancellationRefusal(
      'owner-liveness-unknown',
      `Orbit could not verify whether the owning session is still alive. Nothing was killed. (${error?.message || error})`,
    );
  }
  if (ownerEvidence?.verdict === 'owned') {
    return cancellationRefusal(
      'owner-still-alive',
      'Another live Orbit session still owns this isolated build. Cancel it from that session; nothing was killed.',
      ownerEvidence,
    );
  }
  const ownerReason = orphanedOwnerReason(ownerEvidence);
  if (!ownerReason) {
    return cancellationRefusal(
      'owner-liveness-unknown',
      'Orbit could not prove the isolated build owner is dead. Nothing was killed.',
      ownerEvidence,
    );
  }

  // Inspect activity BEFORE transitioning or killing. An absent/reused root
  // alone cannot establish that the build's surviving tree is orphaned.
  const worktreePath = String(row.worktree_path || '').trim();
  let before;
  let logEvidence;
  try {
    before = worktreePath
      ? await detectWorktreeProcesses({ worktreePath, platform, includeCommandLine: true })
      : { processes: [], diagnostics: [] };
    logEvidence = await inspectBuildLog(db, row, now());
  } catch (error) {
    before = { processes: [], diagnostics: [{ error: error?.message || String(error) }] };
  }
  const automatic = terminalPhase === 'interrupted';
  const liveWorktree = before.processes?.length > 0;
  const uncertain = before.diagnostics?.length || logEvidence?.uncertain;
  if (uncertain || logEvidence?.recent
    || (liveWorktree && (automatic || ownerEvidence.verdict === 'mismatch'))) {
    const reason = uncertain ? 'activity_inspection_uncertain'
      : logEvidence?.recent ? 'recent_build_log' : 'live_worktree_processes';
    const evidence = { ...ownerEvidence, verdict: 'unknown', reason, recordedOwnerReason: ownerReason };
    log?.(`[self-build-orphan] build=${row.build_id} source=${source} outcome=owner-liveness-unknown reason=${reason} action=skip`);
    return {
      ...cancellationRefusal('owner-liveness-unknown', 'Build activity prevents proving the owner dead. Nothing was killed.', evidence),
      worktreeEvidence: before,
    };
  }

  const terminalFailureReason = `orphaned_owner:${source}:${ownerReason}`;
  const originalPhase = row.phase;
  if (row.phase !== 'cancelling') {
    try {
      row = transitionSelfBuild({
        db,
        buildId: row.build_id,
        from: row.phase,
        to: 'cancelling',
        fields: { terminal_failure_reason: terminalFailureReason },
      });
    } catch (error) {
      const current = getSelfBuildRecord(row.build_id, { db });
      if (current && SELF_BUILD_RECONCILIATION_TERMINAL_PHASES.includes(current.phase)) {
        return {
          ok: current.phase === terminalPhase,
          statusCode: current.phase === terminalPhase ? 200 : 409,
          code: `already-${current.phase}`,
          status: current.phase,
          alreadyTerminal: true,
        };
      }
      throw error;
    }
  } else if (!row.cancellation_requested_at) {
    db.prepare(`
      UPDATE self_builds
         SET cancellation_requested_at = @cancellation_requested_at,
             terminal_failure_reason = @terminal_failure_reason
       WHERE build_id = @build_id AND phase = 'cancelling'
    `).run({
      build_id: row.build_id,
      cancellation_requested_at: new Date().toISOString(),
      terminal_failure_reason: terminalFailureReason,
    });
    row = getSelfBuildRecord(row.build_id, { db });
  }

  if (!worktreePath && !['requested', 'locked', 'pinned'].includes(originalPhase)) {
    return {
      ok: false,
      statusCode: 500,
      code: 'worktree-path-missing',
      status: 'cancelling',
      error: 'The owner is gone, but the build worktree path is missing. Cancellation remains pending.',
      ownerEvidence,
    };
  }

  const expectedPids = (before.processes || []).map(processRow => Number(processRow.pid));
  const termination = worktreePath
    ? await terminateWorktreeProcesses({ worktreePath, expectedPids, platform, includeCommandLine: true })
    : { ok: true, terminated: [], processes: [] };
  if (!termination.ok) {
    return {
      ok: false,
      statusCode: 500,
      code: 'orphan-process-termination-unconfirmed',
      status: 'cancelling',
      error: 'The owner is gone, but Orbit could not confirm every build-worktree process stopped. Cancellation remains pending.',
      ownerEvidence,
      worktreeEvidence: before,
      termination,
    };
  }

  const settlement = settleCancellation(db, row, terminalPhase, terminalFailureReason);
  let cleanup = null;
  if (worktreePath) {
    try {
      cleanup = await cleanupWorktree({ worktreePath, buildRoot: dirname(worktreePath) });
    } catch (error) {
      cleanup = { ok: false, cleaned: false, error: error?.message || String(error) };
    }
  }
  log?.(`[self-build-orphan] build=${row.build_id} source=${source} owner=${ownerReason} terminated=${termination.terminated?.join(',') || 'none'} outcome=${terminalPhase}`);
  return {
    ok: true,
    statusCode: 200,
    code: terminalPhase,
    status: terminalPhase,
    message: terminalPhase === 'cancelled'
      ? 'The orphaned isolated build and every process rooted in its worktree were cancelled.'
      : 'The orphaned isolated build was interrupted and its worktree processes were reaped.',
    ownerEvidence,
    worktreeEvidence: before,
    termination,
    cleanup,
    ...settlement,
  };
}

export async function reconcileOrphanedSelfBuilds({ db, log = null, source = 'periodic_reconciliation', ...options } = {}) {
  if (!db) throw new Error('A database is required to reconcile orphaned self-builds.');
  const terminalPlaceholders = SELF_BUILD_RECONCILIATION_TERMINAL_PHASES.map(() => '?').join(', ');
  const rows = db.prepare(`
    SELECT *
      FROM self_builds
     WHERE phase NOT IN (${terminalPlaceholders})
       AND process_pid IS NOT NULL
       AND process_started_at IS NOT NULL
       AND process_identity IS NOT NULL
     ORDER BY created_at, build_id
  `).all(...SELF_BUILD_RECONCILIATION_TERMINAL_PHASES);
  const records = [];
  for (const row of rows) {
    const result = await terminateOrphanedSelfBuild({
      db,
      buildId: row.build_id,
      terminalPhase: 'interrupted',
      source,
      log,
      ...options,
    });
    records.push({ buildId: row.build_id, phase: row.phase, ...result });
  }
  return records;
}

export const _orphanedSelfBuildInternals = Object.freeze({
  orphanedOwnerReason,
});
