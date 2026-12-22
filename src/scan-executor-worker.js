// #7188 — worker for bounded NON-GIT filesystem scans.
//
// The dependency-tree fingerprint is a recursive stat walk of node_modules run
// in a short-lived helper process (Electron-as-Node holds a Windows handle on
// default_app.asar after an in-process walk, so process exit is the handle
// release boundary). It was submitted to the GIT executor purely because that
// pool already existed off the main thread. With a two-lane Git pool and a
// 120-second budget, one fingerprint could hold half of Orbit's Git capacity
// while a launch or a completion verification waited behind it.
//
// This worker exists so that scan keeps its off-main-thread execution without
// consuming Git capacity. It is deliberately narrow: reviewed task names, a
// structured-cloneable payload, and no arbitrary command execution.
//
// #7216b added the second reviewed task, `cli-probe`. CLI discovery — "is agy
// installed", "where is codex", "which node is a real node" — was executing on
// the server thread, and on Windows an asynchronous child-process API does not
// change that: CreateProcess runs to completion on the calling thread. A
// discovery sweep is a walk over a handful of candidate paths asking each one
// for `--version`, which is a bounded non-Git helper execution: exactly what
// this worker already is. One task carries the whole sweep, so a discovery
// occupies one slot rather than one per candidate.

import { spawn } from './managed-child-process.js';
import { auditKill } from './pid-utils.js';
import { constants as osConstants, setPriority } from 'node:os';
import { dirname, resolve as resolvePath } from 'node:path';
import { parentPort } from 'node:worker_threads';
import { LAUNCH_SCAN_OPERATIONS } from './scan-executor-tasks.js';

const DEFAULT_MAX_BUFFER = 64 * 1024 * 1024;
// A probe that has not answered `--version` in this long is not going to. The
// ceiling is per candidate, and the discovery layer above also carries an
// overall deadline, so a hanging CLI cannot hold a discovery open forever.
const MAX_PROBE_TIMEOUT_MS = 30_000;

// #7287 extends the same reviewed task seam to launch preparation. Database
// work stays fenced by the existing recovery primitives; provider token caches
// remain on the server while hashing and file writers execute here.

// Live children, keyed by job id, so a cancel message can reach them. A job
// that has been cancelled must not start its NEXT candidate either, which is
// why the flag lives here rather than on the child.
const activeJobs = new Map();

/**
 * Kill a probe and everything it started.
 *
 * A CLI shim is frequently a .cmd that launches node, which launches the real
 * binary; killing only the shim leaves the descendants running and holding the
 * pipes this worker is reading. Same containment the Git executor worker uses.
 */
function terminateChildTree(child) {
  // #8558 - nothing to kill once the probe has exited (see terminateGitChildTree).
  if (!child?.pid || child.exitCode != null || child.signalCode != null) return Promise.resolve();
  if (process.platform !== 'win32') {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* exited */ } }
    return Promise.resolve();
  }
  return new Promise((resolveKill) => {
    let killer;
    let timer;
    const finish = () => { clearTimeout(timer); resolveKill(); };
    auditKill('scan-worker-taskkill', child.pid);
    try {
      killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    } catch { try { child.kill('SIGKILL'); } catch { /* exited */ } resolveKill(); return; }
    timer = setTimeout(() => { try { killer.kill(); } catch { /* gone */ } try { child.kill('SIGKILL'); } catch { /* gone */ } finish(); }, 5_000);
    killer.once('error', () => { try { child.kill('SIGKILL'); } catch { /* gone */ } finish(); });
    killer.once('close', finish);
  });
}

function runHelper({ command, cwd, args, options = {}, job = null }) {
  return new Promise((resolve) => {
    const maxBuffer = Math.max(1024, Number(options.maxBuffer) || DEFAULT_MAX_BUFFER);
    const timeoutMs = Math.max(0, Number(options.timeout) || 0);
    // `shell` is honoured, not hardcoded false. A Windows .cmd/.bat shim cannot
    // be spawned directly by Node 18.20+; it needs a shell, and the discovery
    // layer marks exactly those candidates. Ignoring the flag here made every
    // .cmd candidate die with `spawn EINVAL` — and because codex.cmd is the
    // first candidate in the list, the whole probe aborted before reaching the
    // working .exe, so Orbit reported "Codex CLI not found" for an installed
    // CLI. Only the hardcoded candidate lists set this; no caller-supplied
    // string reaches it.
    const child = spawn(command, args, {
      cwd,
      env: options.env || process.env,
      windowsHide: options.windowsHide !== false,
      shell: options.shell === true,
      stdio: [options.input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    try { if (child.pid) setPriority(child.pid, osConstants.priority.PRIORITY_NORMAL); } catch { /* best-effort */ }
    if (job) {
      job.child = child;
      // Cancelled between submitting the spawn and getting the handle back:
      // reap it now rather than leaving an orphan nobody is waiting on.
      if (job.cancelled) void terminateChildTree(child);
    }
    const stdout = [];
    const stderr = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let timer = null;
    let pendingFailure = null;

    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (job && job.child === child) job.child = null;
      resolve({
        status: Number.isInteger(result.status) ? result.status : -1,
        signal: result.signal || null,
        stdout: Buffer.concat(stdout).toString(options.encoding || 'utf8'),
        stderr: Buffer.concat(stderr).toString(options.encoding || 'utf8'),
        error: result.error || null,
      });
    };
    const fail = (result) => {
      if (options.waitForExitOnFailure) {
        // Deletion cannot release its slot until the helper actually exits.
        // A timeout/overflow is a failure, not proof that the rm stopped.
        pendingFailure ||= result;
        clearTimeout(timer);
        void terminateChildTree(child);
      } else {
        void terminateChildTree(child);
        finish(result);
      }
    };

    child.stdout?.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > maxBuffer) {
        fail({ status: -1, error: { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', message: 'stdout exceeded maxBuffer' } });
        return;
      }
      stdout.push(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes <= maxBuffer) stderr.push(chunk);
    });
    child.on('error', error => options.waitForExitOnFailure
      ? fail({ status: -1, error: { code: error.code || null, message: error.message } })
      : finish({ status: -1, error: { code: error.code || null, message: error.message } }));
    child.on('close', (status, signal) => finish(pendingFailure || { status, signal }));
    if (options.input != null) {
      // A cancelled/failed child can close stdin before consuming the request.
      child.stdin.on('error', error => fail({ status: -1, error: { code: error.code, message: error.message } }));
      child.stdin.end(options.input);
    }

    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        fail({ status: -1, error: { code: 'ETIMEDOUT', message: `scan helper timed out after ${timeoutMs}ms` } });
      }, timeoutMs);
      timer.unref?.();
    }
  });
}

// ── cli-probe ───────────────────────────────────────────────────────────────
// Ask each candidate for its version, in the caller's order, and stop at the
// first one that answers with exit 0. Nothing here decides what "installed"
// means beyond that: the candidate list, the arguments and the PATH-lookup
// preference all arrive from the discovery layer, which is where the per-CLI
// knowledge lives and where it can be reviewed.

function probeCandidateList(payload) {
  const candidates = Array.isArray(payload.candidates) ? payload.candidates : [];
  return candidates
    .map((candidate) => ({
      command: String(candidate?.command || ''),
      args: Array.isArray(candidate?.args) ? candidate.args.map(String) : ['--version'],
      // Windows .cmd shims cannot be spawned directly by Node 18.20+ without a
      // shell. The discovery layer marks those candidates; nothing else gets a
      // shell, and no candidate string ever comes from user input.
      shell: candidate?.shell === true,
    }))
    .filter((candidate) => candidate.command);
}

function preferredPathLine(stdout, pattern) {
  const lines = String(stdout || '').trim().split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (!lines.length) return null;
  if (pattern) {
    try {
      const preference = new RegExp(pattern, 'i');
      const preferred = lines.find((line) => preference.test(line));
      if (preferred) return preferred;
    } catch { /* an unusable preference is not a reason to lose the answer */ }
  }
  return lines[0];
}

async function cliProbeTask(payload, job) {
  const timeoutMs = Math.min(MAX_PROBE_TIMEOUT_MS, Math.max(250, Number(payload.timeoutMs) || 5_000));
  const env = payload.env && typeof payload.env === 'object' ? payload.env : process.env;
  const cwd = payload.cwd ? resolvePath(String(payload.cwd)) : undefined;
  const attempts = [];

  const runOne = (command, args, shell) => runHelper({
    command,
    cwd,
    args,
    job,
    options: { encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024, timeout: timeoutMs, env, shell },
  });

  for (const candidate of probeCandidateList(payload)) {
    if (job?.cancelled) return { ok: false, cancelled: true, resolved: null, attempts };
    const result = await runOne(candidate.command, candidate.args, candidate.shell);
    attempts.push({
      command: candidate.command,
      status: result.status,
      code: result.error?.code || null,
      message: result.error?.message || null,
    });
    if (!result.error && result.status === 0) {
      return {
        ok: true,
        cancelled: false,
        resolved: {
          path: candidate.command,
          via: 'candidate',
          // Full stdout, because one caller (OpenCode's resolved config) needs
          // the payload and not just a version banner. maxBuffer bounds it.
          stdout: String(result.stdout || ''),
          version: String(result.stdout || '').trim().slice(0, 200),
        },
        attempts,
      };
    }
  }

  const lookup = payload.pathLookup;
  if (lookup?.name && !job?.cancelled) {
    const command = process.platform === 'win32' ? 'where' : 'which';
    const result = await runOne(command, [String(lookup.name)], false);
    attempts.push({
      command: `${command} ${lookup.name}`,
      status: result.status,
      code: result.error?.code || null,
      message: result.error?.message || null,
    });
    if (!result.error && result.status === 0) {
      const found = preferredPathLine(result.stdout, lookup.preferPattern);
      if (found) {
        return { ok: true, cancelled: false, resolved: { path: found, via: 'path-lookup', stdout: '', version: '' }, attempts };
      }
    }
  }

  if (job?.cancelled) return { ok: false, cancelled: true, resolved: null, attempts };
  return { ok: true, cancelled: false, resolved: null, attempts };
}

async function resolveCodewhaleModelTask(payload, job) {
  const command = String(payload?.command || 'codewhale');
  const model = String(payload?.model || '').trim();
  const timeoutMs = Math.min(MAX_PROBE_TIMEOUT_MS, Math.max(250, Number(payload?.timeoutMs) || 10_000));
  const env = payload?.env && typeof payload.env === 'object' ? payload.env : process.env;
  const cwd = payload?.cwd ? resolvePath(String(payload.cwd)) : undefined;
  const shell = process.platform === 'win32' && (/\.(cmd|bat)$/i.test(command) || payload?.shell === true);

  const result = await runHelper({
    command,
    cwd,
    args: ['model', 'resolve', model],
    job,
    options: { encoding: 'utf8', windowsHide: true, maxBuffer: 1024 * 1024, timeout: timeoutMs, env, shell },
  });

  return {
    status: result.status,
    signal: result.signal,
    stdout: result.stdout,
    stderr: result.stderr,
    error: result.error,
  };
}

async function runTask(task, job) {
  if (task?.name === 'working-copy-space') {
    const { measureWorkingCopies } = await import('./working-copy-space-scan.js');
    if (job.cancelled) throw Object.assign(new Error('space scan cancelled before execution'), { code: 'ABORT_ERR' });
    return measureWorkingCopies(task.payload.paths, runHelper, job);
  }
  if (task?.name === 'launch-terminal-agent-process-candidates') {
    const { openNativeDatabase } = await import('./db-driver.js');
    const { readTerminalAgentProcessCandidates } = await import('./terminal-agent-process-cleanup.js');
    const db = openNativeDatabase(task.payload.dbPath, { readonly: true, fileMustExist: true });
    try { return readTerminalAgentProcessCandidates(db, task.payload.rowIds); }
    finally { db.close(); }
  }
  if (LAUNCH_SCAN_OPERATIONS.includes(task?.name)) {
    const { executeLaunchWorkerOperation } = await import('./launch-worker-operations.js');
    if (job.cancelled) throw Object.assign(new Error('launch scan task cancelled before execution'), { code: 'ABORT_ERR' });
    return executeLaunchWorkerOperation(task.name, task.payload || {});
  }
  if (task?.name === 'cli-probe') return cliProbeTask(task.payload || {}, job);
  if (task?.name === 'codewhale-resolve' || task?.name === 'launch-codewhale-resolve') {
    return resolveCodewhaleModelTask(task.payload || {}, job);
  }
  // #7874 — the two filesystem walks that were stalling the server thread.
  // Same worker, same four slots. Neither task follows a reparse point; the
  // reparse walk records one and stops, and the dependency inspect only
  // lstats the declared package directories.
  if (task?.name === 'worktree-reparse-scan') {
    const { scanReparsePointsSync } = await import('./worktree-reparse-scan.js');
    const payload = task.payload || {};
    return scanReparsePointsSync(payload.root, {
      maxEntries: payload.maxEntries,
    });
  }
  if (task?.name === 'canonical-dependency-inspect') {
    const { inspectCanonicalDependencyForWorker } = await import('./canonical-dependency-integrity.js');
    return inspectCanonicalDependencyForWorker(task.payload || {});
  }
  if (task?.name === 'pool-scratch-inventory') {
    const { scanPoolScratchSync } = await import('./pool-scratch-cleanup.js');
    return scanPoolScratchSync(task.payload);
  }
  // Recursive delete of a run/pool tree (a dependency-pool slot's node_modules
  // during rebuild). Same shape as the fingerprint walk of that tree: a
  // short-lived helper process, awaited here without blocking this worker.
  if (task?.name === 'run-or-pool-tree-remove') {
    const payload = task.payload || {};
    const helperPath = String(payload.helperPath || '');
    if (!helperPath) throw new Error('run-or-pool-tree-remove requires a helper path');
    return runHelper({
      command: String(payload.execPath || process.execPath),
      cwd: resolvePath(String(payload.helperDirectory || dirname(helperPath) || '.')),
      args: [
        helperPath,
        resolvePath(String(payload.targetPath || '')),
        resolvePath(String(payload.projectRoot || '')),
        String(payload.operation || ''),
        JSON.stringify(payload.options || {}),
      ],
      job,
      options: {
        encoding: 'utf8',
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        timeout: Math.max(1_000, Number(payload.timeoutMs) || 120_000),
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        waitForExitOnFailure: true,
      },
    });
  }
  if (task?.name !== 'dependency-tree-fingerprint') {
    throw new Error(`unsupported scan executor task '${String(task?.name || '')}'`);
  }
  const payload = task.payload || {};
  const helperPath = String(payload.helperPath || '');
  if (!helperPath) throw new Error('dependency-tree-fingerprint requires a helper path');
  return runHelper({
    command: String(payload.execPath || process.execPath),
    cwd: resolvePath(String(payload.helperDirectory || dirname(helperPath) || '.')),
    args: [helperPath, resolvePath(String(payload.worktreePath || '.'))],
    options: {
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: DEFAULT_MAX_BUFFER,
      timeout: Math.max(1_000, Number(payload.timeoutMs) || 120_000),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    },
  });
}

parentPort.on('message', async (message) => {
  const { id, task, cancel } = message || {};
  if (cancel) {
    const job = activeJobs.get(id);
    if (job) {
      job.cancelled = true;
      if (job.child) void terminateChildTree(job.child);
    }
    return;
  }
  const job = { cancelled: false, child: null };
  if (Number.isInteger(id)) activeJobs.set(id, job);
  try {
    if (!Number.isInteger(id)) throw new Error('missing scan executor job id');
    parentPort.postMessage({ id, started: true });
    const result = await runTask(task, job);
    parentPort.postMessage({ id, result });
  } catch (error) {
    parentPort.postMessage({
      id,
      result: { status: -1, stdout: '', stderr: '', error: { code: error?.code || null, message: error?.message || String(error), integrity: error?.integrity, terminalReason: error?.terminalReason, retryable: error?.retryable, evidence: error?.evidence, dependencies: error?.dependencies, missingDependencies: error?.missingDependencies, baselineCommit: error?.baselineCommit, upstreamRef: error?.upstreamRef, upstreamCommit: error?.upstreamCommit, bootstrapTimings: error?.bootstrapTimings } },
    });
  } finally {
    if (job.child) void terminateChildTree(job.child);
    activeJobs.delete(id);
  }
});
