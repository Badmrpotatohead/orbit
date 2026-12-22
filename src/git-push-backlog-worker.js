import { spawn } from './managed-child-process.js';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

// The child performs two bounded local probes before the remote fetch. Keep the
// parent ceiling above their combined budgets so it does not kill a healthy
// child just before the fetch can return its structured diagnosis.
const WORKER_TIMEOUT_MS = 75_000;
const WORKER_OUTPUT_LIMIT_CHARS = 4096;
const WORKER_PATH = join(dirname(fileURLToPath(import.meta.url)), 'git-push-backlog-worker-child.js');

function _clipAppend(current, chunk, maxChars = WORKER_OUTPUT_LIMIT_CHARS) {
  const next = current + String(chunk || '');
  return next.length <= maxChars ? next : next.slice(0, maxChars);
}

function _compactText(value, maxChars = 500) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text.length <= maxChars ? text : `${text.slice(0, maxChars - 3)}...`;
}

function _failure(reason, detail = {}) {
  return { ok: false, reason, ...detail };
}

export function runGitPushBacklogProjectWorker(project, options = {}) {
  const workerPath = options.workerPath || WORKER_PATH;
  const timeoutMs = Math.max(1, Number(options.timeoutMs || WORKER_TIMEOUT_MS));
  const outputLimitChars = Math.max(128, Number(options.outputLimitChars || WORKER_OUTPUT_LIMIT_CHARS));
  const nodeBin = options.nodeBin || process.execPath;
  const payload = JSON.stringify({
    slug: project?.slug,
    projectRoot: project?.projectRoot,
    projectConfig: project?.projectConfig || project?.config || {},
  });

  return new Promise((resolve) => {
    let child;
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let timer = null;

    const settle = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    try {
      child = spawn(nodeBin, [workerPath, payload], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      settle(_failure('spawn_failed', { error: _compactText(err?.message || err) }));
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* best effort */ }
      settle(_failure('timeout', {
        timeoutMs,
        stdout: _compactText(stdout),
        stderr: _compactText(stderr),
      }));
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk) => {
      stdout = _clipAppend(stdout, chunk, outputLimitChars);
    });
    child.stderr?.on('data', (chunk) => {
      stderr = _clipAppend(stderr, chunk, outputLimitChars);
    });
    child.on('error', (err) => {
      settle(_failure('spawn_error', { error: _compactText(err?.message || err) }));
    });
    child.on('close', (code, signal) => {
      if (timedOut) return;
      if (code !== 0 || signal) {
        settle(_failure('worker_exit', {
          code,
          signal,
          stdout: _compactText(stdout),
          stderr: _compactText(stderr),
        }));
        return;
      }
      try {
        const parsed = JSON.parse(String(stdout || '').trim());
        if (!parsed || typeof parsed !== 'object' || typeof parsed.ok !== 'boolean') {
          settle(_failure('malformed_result', { stdout: _compactText(stdout), stderr: _compactText(stderr) }));
          return;
        }
        settle(parsed);
      } catch {
        settle(_failure('malformed_result', { stdout: _compactText(stdout), stderr: _compactText(stderr) }));
      }
    });
  });
}

export async function sweepGitPushBacklogWithWorkers(projects, options = {}) {
  const log = typeof options.log === 'function' ? options.log : () => {};
  const delayMs = Math.max(0, Number(options.delayMs ?? 1500));
  const runProjectWorker = options.runProjectWorker || runGitPushBacklogProjectWorker;
  const backlog = [];
  let first = true;

  for (const project of projects || []) {
    if (!first && delayMs > 0) {
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
    first = false;
    const result = await runProjectWorker(project, options.workerOptions || {});
    if (result?.backlog) {
      const item = {
        slug: String(result.backlog.slug || project.slug),
        aheadCount: Number(result.backlog.aheadCount) || 0,
        path: String(result.backlog.path || project.projectRoot),
        branch: String(result.backlog.branch || ''),
        upstream: String(result.backlog.upstream || ''),
      };
      backlog.push(item);
      log(`[git-push-backlog] ${item.slug}: local branch ${item.branch} is ${item.aheadCount} commit(s) ahead of ${item.upstream} - previous Orbit push may have silently failed.`);
    } else if (result?.remoteUnavailable) {
      const reason = _compactText(result.remoteUnavailable.reason || 'unknown remote-check failure');
      log(`[git-push-backlog] ${project.slug}: Remote status unavailable (${reason})${result.remoteUnavailable.lastSuccessfulCheckAt ? ` - last successful check ${result.remoteUnavailable.lastSuccessfulCheckAt}` : ''}.`);
    } else if (!result?.ok) {
      log(`[git-push-backlog] ${project.slug}: worker failed - ${result?.reason || 'unknown'}${result?.error ? ` (${result.error})` : ''}`);
    }
  }

  return backlog;
}
