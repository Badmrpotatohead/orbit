// ============================================================
// Orbit — spawnAgent helper (Sprint 3.1 + 3.2.5)
// ============================================================
// Trust boundary for ALL future agent spawn migrations. Sprint 3.2+
// will migrate the existing eight ad-hoc spawn sites in src/server.js,
// src/servers.js, src/build-runner.js, src/godot-proxy.js, and
// src/daemon.js into this helper one at a time.
//
// Sprint 3.2.5 added streaming callbacks (opts.onStdout / opts.onStderr)
// and an opts.onSpawn hook so callers can register the child process
// for tracking / pause+resume backpressure without a separate API.

import { spawn } from './managed-child-process.js';
import { promises as fs, realpathSync } from 'node:fs';
import path from 'node:path';
import { log } from './logger.js';
import { runGitInWorker } from './git-executor.js';
import { composeAgentGitEditorEnv } from './agent-git-environment.js';

const SECRET_PATTERN     = /SECRET|KEY|TOKEN|PASSWORD|CREDENTIAL|AUTH/i;
const SECRET_ARG_PATTERN = /key=|token=|secret=|password=|auth=/i;
const BARE_TOKEN_PATTERN = /^[A-Za-z0-9_\-+/=]{32,}$/;
const DEFAULT_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_MAX_OUTPUT = 50 * 1024 * 1024;
const SIGKILL_GRACE_MS   = 5_000;

const isWindows = process.platform === 'win32';

function validateCwd(cwd, projectRoot) {
  if (!projectRoot) {
    throw new Error('[spawnAgent] no projectRoot configured, cannot validate cwd');
  }

  let realCwd, realRoot;
  try {
    realCwd = realpathSync.native(cwd);
  } catch (err) {
    throw new Error(
      `[spawnAgent] cwd '${cwd}' does not exist or cannot be resolved: ${err.message}. ` +
      `cwd must exist and be inside projectRoot.`
    );
  }
  try {
    realRoot = realpathSync.native(projectRoot);
  } catch (err) {
    throw new Error(`[spawnAgent] projectRoot '${projectRoot}' cannot be resolved: ${err.message}`);
  }

  const normalizedCwd  = isWindows ? realCwd.toLowerCase()  : realCwd;
  const normalizedRoot = isWindows ? realRoot.toLowerCase() : realRoot;

  const rel = path.relative(normalizedRoot, normalizedCwd);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(
      `[spawnAgent] cwd '${cwd}' resolved to '${realCwd}', ` +
      `outside projectRoot '${realRoot}'. cwd must be inside projectRoot.`
    );
  }

  return realCwd;
}

async function validateCwdAsync(cwd, projectRoot) {
  if (!projectRoot) throw new Error('[spawnAgent] no projectRoot configured, cannot validate cwd');
  const [realCwd, realRoot] = await Promise.all([fs.realpath(cwd), fs.realpath(projectRoot)]);
  const normalizedCwd = isWindows ? realCwd.toLowerCase() : realCwd;
  const normalizedRoot = isWindows ? realRoot.toLowerCase() : realRoot;
  const rel = path.relative(normalizedRoot, normalizedCwd);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`[spawnAgent] cwd '${cwd}' resolved outside projectRoot '${realRoot}'`);
  }
  return realCwd;
}

async function spawnGitOffMain(opts) {
  if (!Array.isArray(opts.args)) throw new Error('[spawnAgent] opts.args must be an array');
  if (typeof opts.cwd !== 'string' || !opts.cwd) throw new Error('[spawnAgent] opts.cwd is required');
  if (typeof opts.onSpawn === 'function') throw new Error('[spawnAgent] onSpawn is unavailable for worker-isolated git');
  const [realCwd, childEnv] = await Promise.all([
    validateCwdAsync(opts.cwd, opts.projectRoot),
    Promise.resolve().then(() => buildChildEnv(opts.env, opts.allowSecretsInEnv)),
  ]);
  const result = await runGitInWorker(realCwd, opts.args, {
    env: childEnv,
    timeout: opts.timeoutMs || DEFAULT_TIMEOUT_MS,
    maxBuffer: opts.maxOutputBytes || DEFAULT_MAX_OUTPUT,
    label: opts.label,
  });
  if (result.error && result.status === -1) {
    const error = new Error(result.error.message || result.stderr || 'git execution failed');
    error.code = result.error.code || null;
    throw error;
  }
  if (result.stdout && typeof opts.onStdout === 'function') opts.onStdout(Buffer.from(result.stdout));
  if (result.stderr && typeof opts.onStderr === 'function') opts.onStderr(Buffer.from(result.stderr));
  return { stdout: result.stdout, stderr: result.stderr, code: result.status, signal: result.signal };
}

function buildBaseEnv(platform = process.platform) {
  const candidates = {
    MEMTRACE_PRECOMMIT: 'off',
    PATH:                process.env.PATH,
    HOME:                process.env.HOME,
    TEMP:                process.env.TEMP,
    TMP:                 process.env.TMP,
    USERPROFILE:         process.env.USERPROFILE,
    USERNAME:            process.env.USERNAME,
    SystemRoot:          process.env.SystemRoot,
    ComSpec:             process.env.ComSpec,
    windir:              process.env.windir,
    APPDATA:             process.env.APPDATA,
    LOCALAPPDATA:        process.env.LOCALAPPDATA,
    ProgramFiles:        process.env.ProgramFiles,
    'ProgramFiles(x86)': process.env['ProgramFiles(x86)'],
    ProgramData:         process.env.ProgramData,
    LANG:                process.env.LANG ?? (platform === 'darwin' ? 'en_US.UTF-8' : undefined),
    LC_ALL:              process.env.LC_ALL ?? (platform === 'darwin' ? 'en_US.UTF-8' : undefined),
    LC_CTYPE:            process.env.LC_CTYPE,
  };
  return Object.fromEntries(
    Object.entries(candidates).filter(([, v]) => v !== undefined)
  );
}

function buildChildEnv(callerEnv, allowSecretsInEnv) {
  if (callerEnv) {
    const secretKeys = Object.keys(callerEnv).filter((k) => SECRET_PATTERN.test(k));
    if (secretKeys.length > 0 && !allowSecretsInEnv) {
      throw new Error(
        `[spawnAgent] opts.env contains secret-pattern keys: ${secretKeys.join(', ')}. ` +
        `Pass allowSecretsInEnv: true to confirm this is intentional.`
      );
    }
  }
  return composeAgentGitEditorEnv({ ...buildBaseEnv(), ...(callerEnv || {}) });
}

function redactArgs(args, extraPattern) {
  return args.map((raw) => {
    const arg = String(raw);
    const matchesDefault = SECRET_ARG_PATTERN.test(arg);
    const matchesBare    = BARE_TOKEN_PATTERN.test(arg);
    const matchesExtra   = extraPattern instanceof RegExp && extraPattern.test(arg);
    if (!(matchesDefault || matchesBare || matchesExtra)) return arg;

    const eqIdx = arg.indexOf('=');
    if (eqIdx !== -1) {
      const val = arg.slice(eqIdx + 1);
      return `${arg.slice(0, eqIdx + 1)}<redacted:length=${val.length}>`;
    }
    return `<redacted:length=${arg.length}>`;
  });
}

/**
 * Spawn an agent process with hardened defaults.
 *
 * Security guarantees:
 *   - shell: false (always)
 *   - cwd validated against projectRoot via realpath + path.relative
 *   - env built from explicit allowlist; full process.env never inherited
 *   - secret-pattern keys in opts.env require explicit allowSecretsInEnv flag
 *   - prompt content delivered via stdin, never argv (caller's choice via opts.stdin)
 *   - bounded by timeoutMs and maxOutputBytes
 *   - all terminal paths gated by a single settled flag (no double-settle races)
 *
 * @param {object}   opts
 * @param {string}   opts.cmd
 * @param {string[]} opts.args
 * @param {string}   opts.cwd
 * @param {string}   [opts.projectRoot]
 * @param {string}   [opts.stdin]
 * @param {object}   [opts.env]
 * @param {boolean}  [opts.allowSecretsInEnv]
 * @param {boolean}  [opts.detached=false]
 * @param {number}   [opts.timeoutMs=300000]
 * @param {number}   [opts.maxOutputBytes=52428800]
 * @param {RegExp}   [opts.redactArgsMatching]
 * @param {string}   [opts.label]
 * @param {(child: import('node:child_process').ChildProcess) => void} [opts.onSpawn]
 *   Optional callback fired exactly once with the raw ChildProcess immediately
 *   after spawn succeeds, while the timeout timer is already running. The
 *   caller decides what to do with the child reference (process tracking,
 *   pause/resume backpressure on child.stdout, etc.). If the callback throws,
 *   the child is SIGKILLed, the timeout timer is cleared, and the returned
 *   Promise rejects with the thrown error.
 * @param {(chunk: Buffer) => void} [opts.onStdout]
 *   Optional per-chunk callback for stdout. Chunks are always Buffer objects;
 *   this helper does NOT call setEncoding() on stdio streams. Buffering
 *   continues alongside streaming, so result.stdout is still fully populated
 *   at process exit. The chunk that triggers a maxOutputBytes overflow is NOT
 *   delivered to this callback. Errors thrown by the callback are caught,
 *   logged, and non-fatal — they do not reject the Promise or kill the child.
 * @param {(chunk: Buffer) => void} [opts.onStderr]
 *   Optional per-chunk callback for stderr. Same semantics as onStdout.
 * @returns {Promise<{ stdout: string, stderr: string, code: number|null, signal: string|null }>}
 */
export function spawnAgent(opts) {
  if (!opts || typeof opts !== 'object') {
    return Promise.reject(new Error('[spawnAgent] opts is required'));
  }
  if (opts.cmd === 'git') return spawnGitOffMain(opts);
  const label = opts.label || opts.cmd || 'agent';

  let realCwd;
  let childEnv;
  try {
    if (typeof opts.cmd !== 'string' || !opts.cmd) {
      throw new Error('[spawnAgent] opts.cmd is required');
    }
    if (!Array.isArray(opts.args)) {
      throw new Error('[spawnAgent] opts.args must be an array');
    }
    if (typeof opts.cwd !== 'string' || !opts.cwd) {
      throw new Error('[spawnAgent] opts.cwd is required');
    }

    realCwd = validateCwd(opts.cwd, opts.projectRoot);
    childEnv = buildChildEnv(opts.env, opts.allowSecretsInEnv);
  } catch (err) {
    return Promise.reject(err);
  }

  const timeoutMs    = opts.timeoutMs    ?? DEFAULT_TIMEOUT_MS;
  const maxOutBytes  = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;

  const logArgs = redactArgs(opts.args, opts.redactArgsMatching);
  log(`[spawnAgent] ${label} starting: ${opts.cmd} ${logArgs.join(' ')}`);

  return new Promise((resolve, reject) => {
    const stdoutChunks = [];
    const stderrChunks = [];
    const startTime = Date.now();
    let settled = false;
    let exited = false;
    let totalBytes = 0;
    let killedForOverflow = false;
    let timer = null;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (err) reject(err); else resolve(value);
    };

    let child;
    try {
      child = spawn(opts.cmd, opts.args, {
        cwd: realCwd,
        env: childEnv,
        shell: false,
        stdio: opts.stdin !== undefined ? ['pipe', 'pipe', 'pipe'] : ['ignore', 'pipe', 'pipe'],
        detached: opts.detached === true,
        windowsHide: true,
      });
    } catch (err) {
      finish(new Error(`[spawnAgent] ${label} spawn threw: ${err.message}`));
      return;
    }

    // Timer starts at spawn invocation, before stdin write — Sprint 3.1 contract.
    // Must be set before opts.onSpawn fires so a misbehaving callback cannot
    // delay or skip the timeout enforcement.
    timer = setTimeout(() => {
      log(`[spawnAgent] ${label} TIMEOUT after ${timeoutMs}ms, sending SIGTERM`);
      try { child.kill('SIGTERM'); } catch { /* already dead */ }
      setTimeout(() => {
        if (!exited) {
          log(`[spawnAgent] ${label} still alive ${SIGKILL_GRACE_MS}ms after SIGTERM, sending SIGKILL`);
          try { child.kill('SIGKILL'); } catch { /* already dead */ }
        }
      }, SIGKILL_GRACE_MS).unref?.();
      finish(new Error(`[spawnAgent] ${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout?.on('data', (chunk) => {
      if (settled) return;
      stdoutChunks.push(chunk);
      totalBytes += chunk.length;
      if (totalBytes > maxOutBytes && !killedForOverflow) {
        killedForOverflow = true;
        try { child.kill('SIGKILL'); } catch { /* already dead */ }
        finish(new Error(
          `[spawnAgent] ${label} output exceeded ${maxOutBytes} bytes, process killed`
        ));
        return;
      }
      try { opts.onStdout?.(chunk); } catch (err) {
        log(`[spawnAgent] ${label} onStdout callback error: ${err.message}`);
      }
    });

    child.stderr?.on('data', (chunk) => {
      if (settled) return;
      stderrChunks.push(chunk);
      totalBytes += chunk.length;
      if (totalBytes > maxOutBytes && !killedForOverflow) {
        killedForOverflow = true;
        try { child.kill('SIGKILL'); } catch { /* already dead */ }
        finish(new Error(
          `[spawnAgent] ${label} output exceeded ${maxOutBytes} bytes, process killed`
        ));
        return;
      }
      try { opts.onStderr?.(chunk); } catch (err) {
        log(`[spawnAgent] ${label} onStderr callback error: ${err.message}`);
      }
    });

    child.on('error', (err) => {
      finish(new Error(`[spawnAgent] ${label} spawn error: ${err.message}`));
    });

    child.on('close', (code, signal) => {
      exited = true;
      const elapsed = Date.now() - startTime;
      log(
        `[spawnAgent] ${label} exited${settled ? ' (post-timeout)' : ''}: ` +
        `code=${code} signal=${signal} in ${elapsed}ms`
      );
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      finish(null, { stdout, stderr, code, signal });
    });

    // callers needing backpressure can pause/resume via the child reference
    // passed to onSpawn — no additional spawn-helpers.js API needed
    if (opts.onSpawn) {
      try {
        opts.onSpawn(child);
      } catch (err) {
        try { child.kill('SIGKILL'); } catch { /* already dead */ }
        finish(err); // finish() clears the timer and sets settled=true
        return;
      }
    }

    if (opts.stdin !== undefined && child.stdin) {
      child.stdin.on('error', (err) => {
        // EPIPE = child exited before consuming stdin. Harmless if close
        // already fired; settled flag will swallow finish() either way.
        if (err && err.code === 'EPIPE') return;
        finish(err);
      });
      try {
        child.stdin.end(opts.stdin, 'utf8');
      } catch (err) {
        finish(err);
        return;
      }
    }
  });
}

export { validateCwd, buildBaseEnv, buildChildEnv };
