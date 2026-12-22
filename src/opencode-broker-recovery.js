import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { execGitInWorker } from './git-executor.js';
import { LAUNCH_DEFERRAL_OPERATOR_THRESHOLD } from './launch-preflight-policy.js';

export const RUNNER_RECOVERING_COPY = 'OpenCode runner disconnected — Orbit is recovering';
export const RUNNER_CONNECTION_FAILED_COPY = 'Orbit runner connection failed';

async function git(cwd, args) {
  // Reuse the executor's existing deadline and off-thread Git authority.
  const result = await execGitInWorker(cwd, args, { label: 'opencode-broker-work-evidence' });
  return String(result.stdout || '');
}

export function recoveryMetadata(row) {
  if (row?.metadata && typeof row.metadata === 'object') return row.metadata;
  try { return JSON.parse(row?.metadata || '{}'); } catch { return {}; }
}

// Compare bytes with the actual launch view, including staged and untracked
// files. Generated rules already present at launch are not agent work. An
// unreadable file or Git query is unknown evidence, never permission to retry.
export async function readBrokerWorktreeEvidence(worktreePath, runGit = git) {
  const [head, status, diff, staged] = await Promise.all([
    runGit(worktreePath, ['rev-parse', 'HEAD']),
    runGit(worktreePath, ['status', '--porcelain=v1', '-z', '--untracked-files=all']),
    runGit(worktreePath, ['diff', '--binary', 'HEAD']),
    runGit(worktreePath, ['diff', '--binary', '--cached']),
  ]);
  const digest = createHash('sha256').update(status).update(diff).update(staged);
  for (const entry of status.split('\0')) {
    if (entry.startsWith('?? ')) digest.update(await readFile(join(worktreePath, entry.slice(3))));
  }
  return { head: head.trim(), dirtyDigest: digest.digest('hex') };
}

export async function inspectBrokerWorktree({ worktreePath, baseline, read = readBrokerWorktreeEvidence }) {
  if (!worktreePath || !baseline?.head || !baseline?.dirtyDigest) {
    return { hasWork: null, reason: 'launch-worktree-evidence-unavailable' };
  }
  try {
    const current = await read(worktreePath);
    return {
      hasWork: current.head !== baseline.head || current.dirtyDigest !== baseline.dirtyDigest,
      commitExists: current.head !== baseline.head,
      head: current.head,
      reason: 'launch-bytes-and-git-compared',
    };
  } catch {
    return { hasWork: null, reason: 'worktree-evidence-unavailable' };
  }
}

export function brokerRecoveryDecision({ row, runner, dead, work, cancelled = false, providerFailure = false }) {
  if (cancelled || providerFailure || runner !== 'opencode') return 'settle';
  if (!dead) return 'blocked';
  if (work?.hasWork !== false) return 'preserve';
  // Reuse the launch policy's existing operator escalation ceiling for this
  // row's retry budget; do not introduce a separate counter or deadline.
  return Number(row?.retries || 0) < LAUNCH_DEFERRAL_OPERATOR_THRESHOLD ? 'retry' : 'exhausted';
}

// This is an in-place retry of the approved run, not a new prompt. Preserve the
// worktree lease, baseline, root snapshot, prompt bytes, model, and approval.
// The normal claim transaction will rotate launch/process ownership only.
export function requeueBrokerDisconnectedRun(db, row, recovery) {
  return db.transaction(() => {
    const current = db.prepare('SELECT * FROM prompts WHERE id = ?').get(row.id);
    if (!current || current.status !== 'running' || current.verdict || current.cancelled_by_user
      || current.launch_attempt_id !== recovery.launchAttemptId
      || recovery.state !== 'retry' || !recovery.processDead || recovery.hasWork !== false) return { ok: false };
    const metadata = recoveryMetadata(current);
    const ownership = metadata.worktreeRunOwnership;
    if (!ownership || !metadata.worktreeRunIsolation?.worktreePath) return { ok: false };
    const next = {
      ...recovery, state: 'retrying', ownership,
      baseline: metadata.brokerLaunchWorktreeEvidence,
      routing: { model: metadata.resolvedModel || current.model, provider: metadata.resolvedProvider, runner: metadata.resolvedRunner || 'opencode' },
      previousLaunchAttempts: [...(metadata.runnerConnectionRecovery?.previousLaunchAttempts || []), current.launch_attempt_id],
    };
    metadata.runnerConnectionRecovery = next;
    const changed = db.prepare(`UPDATE prompts SET status = 'retrying', retries = retries + 1,
      metadata = ?, owner_pid = NULL, owner_session_id = NULL, launch_attempt_id = NULL,
      claimed_by = NULL, lease_started_at = NULL, launch_state = NULL,
      launch_stage = NULL, launch_stage_reason = NULL, next_recheck_at = NULL,
      error = NULL, stderr = NULL, completed_at = NULL, terminal_reason = NULL
      WHERE id = ? AND status = 'running' AND launch_attempt_id IS ? AND COALESCE(cancelled_by_user, 0) = 0`)
      .run(JSON.stringify(metadata), row.id, recovery.launchAttemptId).changes;
    return { ok: changed === 1, recovery: next };
  }).immediate();
}

export function brokerResumeOwnership(row) {
  const recovery = recoveryMetadata(row).runnerConnectionRecovery;
  return recovery?.state === 'retrying' && recovery.processDead === true && recovery.hasWork === false
    ? recovery.ownership : null;
}

export function brokerConnectionTerminalReason(recovery) {
  return { state: 'FAILED', failureClass: 'runner_infrastructure',
    headline: RUNNER_CONNECTION_FAILED_COPY, retryable: recovery.processDead === true,
    evidence: { runnerConnectionRecovery: recovery } };
}
