import { spawn } from './managed-child-process.js';
import { parentPort } from 'node:worker_threads';

import { evaluateTrackedWorkingTreeConflictState } from './stash-pop-conflict-gate.js';

function gitEnvironment() {
  const env = { ...process.env };
  for (const key of [
    'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES',
    'GIT_DISCOVERY_ACROSS_FILESYSTEM', 'GIT_NAMESPACE',
  ]) delete env[key];
  return env;
}

function runGit(cwd, args, timeoutMs) {
  return new Promise((resolve) => {
    const child = spawn('git', args, {
      cwd,
      env: gitEnvironment(),
      windowsHide: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    let settled = false;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8'), ...result });
    };
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    child.once('error', error => finish({ status: -1, error: { code: error.code, message: error.message } }));
    child.once('close', (status, signal) => finish({ status: Number.isInteger(status) ? status : -1, signal }));
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ status: -1, error: { code: 'ETIMEDOUT', message: `git timed out after ${timeoutMs}ms` } });
    }, timeoutMs);
    timer.unref?.();
  });
}

parentPort.on('message', async ({ id, projectRoot } = {}) => {
  try {
    if (!Number.isInteger(id) || !projectRoot) throw new Error('queue conflict worker requires id and projectRoot');
    const result = await evaluateTrackedWorkingTreeConflictState({
      projectRoot,
      runGit: (args, timeoutMs) => runGit(projectRoot, args, timeoutMs),
    });
    parentPort.postMessage({ id, result });
  } catch (error) {
    parentPort.postMessage({
      id,
      result: { ok: false, hasConflict: false, reason: 'worker_error', error: error?.message || String(error) },
    });
  }
});
