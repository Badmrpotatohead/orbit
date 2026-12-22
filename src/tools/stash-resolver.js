import { basename, resolve } from 'node:path';

import { loadConfig } from '../config.js';
import { spawnAgent } from '../spawn-helpers.js';
import { restoreStashTransactionally, withStashOperationLock } from '../stash-restore-engine.js';
import { describeParkedOverlay } from '../stale-overlay-guard.js';

const GIT_OUTPUT_LIMIT_BYTES = 50 * 1024;
const VALID_STASH_ACTIONS = new Set(['show', 'pop', 'drop']);

function clipGitOutput(text) {
  const raw = String(text ?? '');
  const buf = Buffer.from(raw, 'utf8');
  if (buf.length <= GIT_OUTPUT_LIMIT_BYTES) return { text: raw, truncated: false };
  return {
    text: `${buf.subarray(0, GIT_OUTPUT_LIMIT_BYTES).toString('utf8')}\n\n[truncated at 50KB]`,
    truncated: true,
  };
}

function gitToolError(result, projectSlug, operation) {
  if (result?.error?.code === 'ENOENT' || /not found/i.test(result?.error?.message || '')) {
    return 'Git is not available on this system.';
  }
  const output = String(result?.stderr || result?.stdout || result?.error?.message || '').trim();
  if (/not a git repository/i.test(output)) {
    return `Project '${projectSlug}' is not a git repository.`;
  }
  if (/unknown revision|ambiguous argument/i.test(output)) {
    return `git ${operation} failed: ${output || 'unknown revision'}`;
  }
  if (output) return `git ${operation} failed: ${output}`;
  const code = result?.status ?? result?.error?.code ?? 'unknown';
  return `git ${operation} failed with exit code ${code}.`;
}

function isMissingStashResult(result) {
  const output = String(result?.stderr || result?.stdout || result?.error?.message || '');
  return /stash@\{\d+\}.*(not found|not a valid ref|unknown revision|ambiguous argument)|no stash entries found|log for 'stash' only has/i.test(output);
}

export function normalizeStashId(value) {
  if (value == null || value === '') return { value: null };
  const raw = String(value).trim();
  if (/^stash@\{\d+\}$/.test(raw)) return { value: raw };
  if (/^\d+$/.test(raw)) return { value: `stash@{${raw}}` };
  return { error: 'stash_id must be a numeric index or stash@{N}.' };
}

export function stashResultPayload({ projectSlug, action, stashId, result, queueResumed = false }) {
  const stdout = String(result?.stdout || '');
  const stderr = String(result?.stderr || '');
  const exitCode = Number.isFinite(result?.status) ? result.status : -1;
  const ok = !result?.error && exitCode === 0;
  const clippedStdout = clipGitOutput(stdout);
  const clippedStderr = clipGitOutput(stderr);
  return {
    success: ok,
    project: projectSlug,
    action,
    stash_index: stashId || null,
    stash_id: stashId || null,
    exit_code: exitCode,
    stdout: clippedStdout.text,
    stderr: clippedStderr.text,
    stdout_truncated: clippedStdout.truncated,
    stderr_truncated: clippedStderr.truncated,
    queue_resumed: queueResumed,
    error: ok ? null : gitToolError(result, projectSlug, `stash ${action}`),
  };
}

async function runGit(projectPath, args, timeoutMs, signal, stdin) {
  const cwd = resolve(projectPath);
  try {
    const r = await spawnAgent({
      cmd: 'git',
      args,
      cwd,
      projectRoot: cwd,
      timeoutMs,
      signal,
      ...(stdin !== undefined ? { stdin } : {}),
      label: `git-${String(args?.[0] || 'op')}:${basename(cwd)}`,
    });
    return { status: r.code, stdout: r.stdout, stderr: r.stderr };
  } catch (err) {
    return { status: -1, stdout: '', stderr: String(err?.message || err), error: err };
  }
}

export async function resolveStash({
  action,
  project,
  stashId,
  signal,
  config,
  setQueuePauseState,
  broadcast,
} = {}) {
  const projectSlug = String(project || '').trim();
  if (!projectSlug) return { success: false, error: '"project" parameter is required.' };

  const normalizedAction = typeof action === 'string' ? action.trim() : '';
  if (!VALID_STASH_ACTIONS.has(normalizedAction)) {
    return { success: false, error: 'action must be explicitly set to show, pop, or drop.' };
  }

  const activeConfig = config || loadConfig();
  const projectConfig = activeConfig.projects?.[projectSlug];
  if (!projectConfig) {
    const available = Object.keys(activeConfig.projects || {}).join(', ');
    return { success: false, error: `Project '${projectSlug}' not found. Available: ${available}` };
  }

  const normalizedStash = normalizeStashId(stashId);
  if (normalizedStash.error) return { success: false, error: normalizedStash.error };

  if (normalizedAction === 'pop') {
    return withStashOperationLock(projectConfig.path, async () => {
      const restore = await restoreStashTransactionally({
        projectPath: projectConfig.path,
        stashRef: normalizedStash.value || null,
        runGit: (args, timeoutMs, stdin) => runGit(projectConfig.path, args, timeoutMs, signal, stdin),
        guardContext: `apollo-${projectSlug}`,
        onStalePark: (parked) => broadcast?.({
          type: 'stale-overlay-parked',
          project: projectSlug,
          message: describeParkedOverlay(parked),
          ...parked,
        }),
      });
      let queueResumed = false;
      if (restore.success && typeof setQueuePauseState === 'function') {
        const pauseState = setQueuePauseState(projectSlug, null, broadcast);
        queueResumed = !!pauseState?.changed;
        if (pauseState?.changed && typeof broadcast === 'function') {
          broadcast({ type: 'queue-updated', project: projectSlug });
        }
      }
      return {
        ...restore,
        project: projectSlug,
        action: normalizedAction,
        stash_index: restore.stashRef || normalizedStash.value || null,
        stash_id: restore.stashRef || normalizedStash.value || null,
        exit_code: restore.success ? 0 : 1,
        stdout: restore.stdout || '',
        stderr: restore.stderr || '',
        stdout_truncated: false,
        stderr_truncated: false,
        queue_resumed: queueResumed,
        error: restore.success ? null : (restore.error || restore.message || 'Stash restore failed.'),
      };
    });
  }

  const runRawStashAction = async () => {
    const gitArgs = ['stash', normalizedAction];
    if (normalizedAction === 'show') gitArgs.push('-p');
    if (normalizedStash.value) gitArgs.push(normalizedStash.value);

    const result = await runGit(
      projectConfig.path,
      gitArgs,
      normalizedAction === 'show' ? 30_000 : 60_000,
      signal,
    );

    const finalResult = result;

    let queueResumed = false;
    if (!finalResult.error && finalResult.status === 0 && (normalizedAction === 'pop' || normalizedAction === 'drop') && typeof setQueuePauseState === 'function') {
      const pauseState = setQueuePauseState(projectSlug, null, broadcast);
      queueResumed = !!pauseState?.changed;
      if (pauseState?.changed && typeof broadcast === 'function') {
        broadcast({ type: 'queue-updated', project: projectSlug });
      }
    } else if ((normalizedAction === 'pop' || normalizedAction === 'drop') && finalResult.status !== 0 && isMissingStashResult(finalResult) && typeof setQueuePauseState === 'function') {
      const listResult = await runGit(projectConfig.path, ['stash', 'list'], 10_000, signal);
      if (!listResult.error && listResult.status === 0 && String(listResult.stdout || '').trim().length === 0) {
        const pauseState = setQueuePauseState(projectSlug, null, broadcast);
        queueResumed = !!pauseState?.changed;
        if (pauseState?.changed && typeof broadcast === 'function') {
          broadcast({ type: 'queue-updated', project: projectSlug });
        }
      }
    }

    return stashResultPayload({
      projectSlug,
      action: normalizedAction,
      stashId: normalizedStash.value || null,
      result: finalResult,
      queueResumed,
    });
  };

  if (normalizedAction === 'drop') {
    return withStashOperationLock(projectConfig.path, runRawStashAction);
  }
  return runRawStashAction();
}
