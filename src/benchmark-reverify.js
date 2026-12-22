import { randomUUID } from 'node:crypto';
import { getBenchmarkJob } from './benchmark-store.js';
import { getBenchmarkRunDiff } from './benchmark-response-store.js';
import { listJobRuns, recordBenchmarkRunReverification } from './benchmark-run-store.js';
import { normalizeReplay, replayVerificationEnv, resolveSavedReplay, installHiddenTests } from './benchmark-replay.js';
import { unlinkNodeModulesLinks } from './benchmark-replay-check.js';
import { recordVerificationEvidence, runVerification } from './benchmark-verify.js';
import { redactFeedbackText } from './feedback-report.js';
import { cleanupBenchmarkWorktree, createBenchmarkWorktree } from './queue.js';
import { defaultRunGitAsync } from './worktree-run-isolation.js';

const inProgress = new WeakMap();
const requestError = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const validId = id => Number.isSafeInteger(id) && id > 0;
const diagnostic = message => redactFeedbackText(String(message)).slice(0, 4000);

async function checkSavedDiff({ projectRoot, runId, diff, replay, env, runGit, verify, timeoutMs }) {
  const worktree = await createBenchmarkWorktree(projectRoot, `reverify-${runId}-${randomUUID()}`, {
    baseCommit: diff.baseCommit, runGit,
  });
  if (!worktree.ok) throw new Error(worktree.error);
  let result;
  try {
    if (diff.content) {
      try {
        const applied = await runGit(worktree.path, ['apply', '--unidiff-zero', '--whitespace=nowarn', '-'], { input: diff.content });
        if (!applied.ok) throw new Error(applied.stderr || applied.stdout || applied.error?.message || 'git apply failed');
      } catch (error) {
        result = { apply_failed: diagnostic(error.stderr || error.message) };
      }
    }
    if (!result) {
      await installHiddenTests(worktree.path, replay, { projectRoot, runGit });
      const verification = await verify(worktree.path, replay.verify_command, {
        env, captureEvidence: true, timeoutMs, runId,
      });
      result = { verification };
    }
  } finally {
    await unlinkNodeModulesLinks(worktree.path);
    const cleanup = await cleanupBenchmarkWorktree(projectRoot, worktree.path, { runGit });
    if (!cleanup.ok) {
      const error = diagnostic(`Worktree cleanup failed for ${worktree.path}: ${cleanup.error}`);
      if (result?.apply_failed) result.cleanupError = error;
      else throw new Error(error);
    }
  }
  return result;
}

export async function reverifyBenchmarkJob({
  db, jobId, runIds, reason, projectRoot, runGit = defaultRunGitAsync, runVerificationFn = runVerification,
} = {}) {
  if (!validId(jobId)) throw requestError(400, 'A positive integer jobId is required');
  if (runIds !== undefined && (!Array.isArray(runIds) || !runIds.every(validId))) {
    throw requestError(400, 'runIds must be an array of positive integers');
  }
  if (typeof reason !== 'string' || !reason.trim()) throw requestError(400, 'A re-verification reason is required');
  if (!projectRoot) throw requestError(400, 'The benchmark project has no local path');
  const job = getBenchmarkJob(db, jobId);
  if (!job) throw requestError(404, `Benchmark job #${jobId} not found`);
  const replayId = job.config?.replay_id;
  if ((job.mode || job.config?.mode) !== 'agentic' || job.type !== 'code' || !replayId) {
    throw requestError(400, 'Re-verification requires an agentic coding replay job');
  }
  const active = inProgress.get(db) || new Set();
  if (active.has(jobId)) throw requestError(409, 'This job is already being re-verified');
  inProgress.set(db, active);
  active.add(jobId);
  try {
    const replay = normalizeReplay(await resolveSavedReplay({ db, project: job.project, projectRoot, replayId }));
    if (!replay?.hidden_tests.length) throw requestError(400, 'The current replay has no hidden tests');
    const env = replayVerificationEnv(replay, projectRoot);
    const runs = new Map(listJobRuns(db, jobId).map(run => [run.id, run]));
    const rows = [];
    for (const runId of runIds === undefined ? runs.keys() : new Set(runIds)) {
      const run = runs.get(runId);
      const before = run?.det?.verify ?? null;
      const row = { runId, before };
      rows.push(row);
      const transcript = run?.artifacts?.find(artifact => artifact.kind === 'agent-transcript');
      if (!run) row.skipped = 'Run does not belong to this job';
      else if (run.failureMode === 'stalled_timeout' || before?.timedOut || transcript?.timedOut) row.skipped = 'Run timed out';
      else if (!run.startedAt || transcript?.spawnFailure) row.skipped = 'Run never started';
      else if (!['done', 'failed'].includes(run.status)) row.skipped = `Run status is ${run.status}`;
      if (row.skipped) continue;

      const diff = getBenchmarkRunDiff(db, runId);
      if (!diff || diff.truncated || !diff.baseCommit) {
        row.skipped = !diff ? 'No stored diff' : diff.truncated ? 'Stored diff is truncated' : 'Stored diff has no base commit';
        continue;
      }
      try {
        const { verification, ...failure } = await checkSavedDiff({
          projectRoot, runId, diff, replay, env, runGit, verify: runVerificationFn,
          timeoutMs: job.config.verify_timeout_ms ?? job.config.verifyTimeoutMs,
        });
        if (!verification) {
          Object.assign(row, failure);
          continue;
        }
        const evidence = {};
        recordVerificationEvidence(evidence, verification);
        const output = evidence.artifacts?.[0];
        const after = {
          ran: !!verification.ran,
          passed: verification.timedOut ? false : verification.passed ?? null,
          timedOut: !!verification.timedOut,
          exitCode: verification.exitCode ?? null,
          outputTail: output?.lines ?? [],
          error: output?.error ?? null,
          fixCommit: replay.fix_commit,
          reverifiedAt: new Date().toISOString(),
          reason: diagnostic(reason.trim()),
          ...(evidence.benchScore ? { benchScore: evidence.benchScore } : {}),
        };
        recordBenchmarkRunReverification(db, runId, after, { originalFixCommit: job.config.fix_commit });
        row.after = after;
      } catch (error) {
        row.skipped = diagnostic(error.message);
      }
    }
    return { jobId, rows };
  } finally {
    active.delete(jobId);
  }
}
