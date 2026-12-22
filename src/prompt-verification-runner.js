import { spawn } from './managed-child-process.js';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

import { extractPromptVerificationSpecs } from './completion-report-integrity.js';
import { PROMPT_VERIFICATION_IO_LANE } from './io-governor.js';

export const DEFAULT_VERIFICATION_COMMAND_TIMEOUT_MS = 60_000;
export const DEFAULT_VERIFICATION_TOTAL_TIMEOUT_MS = 5 * 60_000;
export const DEFAULT_VERIFICATION_QUEUE_TIMEOUT_MS = 60_000;
export const DEFAULT_VERIFICATION_OUTPUT_MAX_BYTES = 16 * 1024;

export function promptVerificationEvidencePath(resultFilePath) {
  return String(resultFilePath || '').replace(/\.result\.json$/i, '.verification.json');
}

export async function writePromptVerificationEvidence(resultFilePath, outcomes) {
  const target = promptVerificationEvidencePath(resultFilePath);
  if (!target || target === resultFilePath) throw new Error('valid result-file path is required');
  await mkdir(dirname(target), { recursive: true });
  const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify({ schemaVersion: 1, outcomes }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
  return target;
}

export async function readPromptVerificationEvidence(resultFilePath) {
  const target = promptVerificationEvidencePath(resultFilePath);
  if (!target || target === resultFilePath) return [];
  try {
    const parsed = JSON.parse(await readFile(target, 'utf8'));
    return Array.isArray(parsed?.outcomes) ? parsed.outcomes : [];
  } catch {
    return [];
  }
}

function samePath(left, right) {
  if (!left || !right) return false;
  const canonical = value => {
    const absolute = resolve(String(value));
    try { return realpathSync.native(absolute); } catch { return absolute; }
  };
  const a = canonical(left);
  const b = canonical(right);
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function capturedEvidence({ command, exitCode = null, durationMs = null, output = '', outputTruncated = false, outcome, detail = '' }) {
  const exit = Number.isInteger(exitCode) ? String(exitCode) : 'unavailable';
  const duration = Number.isFinite(durationMs) ? `; duration: ${Math.max(0, Math.round(durationMs))}ms` : '';
  const captured = output || '(no output)';
  const suffix = outputTruncated ? ' [truncated]' : '';
  const detailText = detail ? `; detail: ${detail}` : '';
  return `command: ${command}; outcome: ${outcome}; exit code: ${exit}${duration}; captured output${suffix}: ${captured}${detailText}`;
}

function nonExecutedResult(spec, status, outcome, detail) {
  return {
    item: spec.item,
    status,
    answered: true,
    provenance: 'orbit',
    command: spec.command,
    exitCode: null,
    durationMs: 0,
    outcome,
    executed: false,
    output: '',
    outputTruncated: false,
    evidence: capturedEvidence({ command: spec.command, outcome, detail, durationMs: 0 }),
  };
}

function requestsElevation(command) {
  const source = String(command || '');
  return /(?:^|[\s;&|()`])(?:sudo|doas|pkexec|runas)(?=\s|$)/i.test(source)
    || /\bStart-Process\b[^\r\n]*\b-Verb\s+RunAs\b/i.test(source);
}

function killProcessTree(child, signal = 'SIGTERM') {
  if (!child?.pid) return Promise.resolve();
  if (process.platform === 'win32') {
    return new Promise(resolveKill => {
      try {
        const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          stdio: 'ignore',
        });
        killer.once('error', () => {
          try { child.kill(signal); } catch { /* already exited */ }
          resolveKill();
        });
        killer.once('close', resolveKill);
      } catch {
        try { child.kill(signal); } catch { /* already exited */ }
        resolveKill();
      }
    });
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* already exited */ }
  }
  return Promise.resolve();
}

function executeCommand(command, {
  cwd,
  timeoutMs,
  outputMaxBytes,
  signal,
  spawnImpl = spawn,
} = {}) {
  return new Promise(resolveResult => {
    const startedAtNs = process.hrtime.bigint();
    let child;
    let settled = false;
    let timedOut = false;
    let forcedKillTimer = null;
    let forcedFinishTimer = null;
    let outputBytes = 0;
    let outputTruncated = false;
    let timer = null;
    let abort = null;
    let terminationPromise = Promise.resolve();
    const chunks = [];

    const append = (stream, value) => {
      const source = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
      const remaining = Math.max(0, outputMaxBytes - outputBytes);
      const prefix = Buffer.from(`[${stream}] `);
      if (remaining > prefix.length) {
        const kept = source.subarray(0, remaining - prefix.length);
        chunks.push(prefix, kept);
        outputBytes += prefix.length + kept.length;
      }
      if (source.length > Math.max(0, remaining - prefix.length)) outputTruncated = true;
    };
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forcedKillTimer) clearTimeout(forcedKillTimer);
      if (forcedFinishTimer) clearTimeout(forcedFinishTimer);
      signal?.removeEventListener?.('abort', abort);
      resolveResult({
        ...result,
        durationMs: Number(process.hrtime.bigint() - startedAtNs) / 1_000_000,
        output: Buffer.concat(chunks).toString('utf8').trim(),
        outputTruncated,
      });
    };
    abort = () => {
      if (timedOut || settled) return;
      timedOut = true;
      terminationPromise = killProcessTree(child);
      forcedKillTimer = setTimeout(() => { void killProcessTree(child, 'SIGKILL'); }, 100);
      forcedKillTimer.unref?.();
      forcedFinishTimer = setTimeout(() => {
        void terminationPromise.finally(() => {
          finish({ outcome: 'timeout', exitCode: null, detail: `exceeded ${timeoutMs}ms; process did not close after forced termination` });
        });
      }, 500);
      forcedFinishTimer.unref?.();
    };
    timer = setTimeout(abort, timeoutMs);
    timer.unref?.();

    try {
      child = spawnImpl(command, [], {
        cwd,
        shell: true,
        windowsHide: true,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env },
      });
    } catch (error) {
      finish({ outcome: 'spawn-failure', exitCode: null, detail: error?.message || String(error) });
      return;
    }
    child.stdout?.on('data', value => append('stdout', value));
    child.stderr?.on('data', value => append('stderr', value));
    child.once('error', error => {
      finish({ outcome: 'spawn-failure', exitCode: null, detail: error?.message || String(error) });
    });
    child.once('close', code => {
      if (timedOut) {
        void terminationPromise.finally(() => {
          finish({ outcome: 'timeout', exitCode: null, detail: `exceeded ${timeoutMs}ms` });
        });
        return;
      }
      const exitCode = Number.isInteger(code) ? code : null;
      finish({
        outcome: exitCode === 0 ? 'pass' : exitCode == null ? 'spawn-failure' : 'fail',
        exitCode,
        detail: exitCode == null ? 'process closed without an exit code' : '',
      });
    });
    if (signal?.aborted) abort();
    else signal?.addEventListener?.('abort', abort, { once: true });
  });
}

/**
 * Execute only verification items whose list text starts with an explicit
 * `[run: ...]` marker. Callers must invoke this once from run settlement while
 * the isolated run worktree still exists; this module is never scheduled from
 * polling, request, or completion-log reconciliation paths.
 */
export async function runMarkedPromptVerification({
  promptText = '',
  worktreePath = null,
  canonicalPath = null,
  ioGovernor = null,
  queueRowId = null,
  perCommandTimeoutMs = DEFAULT_VERIFICATION_COMMAND_TIMEOUT_MS,
  totalTimeoutMs = DEFAULT_VERIFICATION_TOTAL_TIMEOUT_MS,
  queueTimeoutMs = DEFAULT_VERIFICATION_QUEUE_TIMEOUT_MS,
  outputMaxBytes = DEFAULT_VERIFICATION_OUTPUT_MAX_BYTES,
  now = () => Date.now(),
  getUid = () => typeof process.getuid === 'function' ? process.getuid() : null,
  spawnImpl = spawn,
} = {}) {
  const runnable = extractPromptVerificationSpecs(promptText).filter(item => item.runnable);
  if (!runnable.length) return [];

  const unavailable = detail => runnable.map(spec => nonExecutedResult(spec, 'spawn-failure', 'spawn-failure', detail));
  if (!worktreePath || !existsSync(worktreePath)) return unavailable('run worktree is unavailable');
  if (canonicalPath && samePath(worktreePath, canonicalPath)) return unavailable('refused to execute against the canonical checkout');
  if (!ioGovernor || typeof ioGovernor.run !== 'function') return unavailable('io governor is unavailable');
  if (getUid() === 0) return unavailable('refused to execute verification with elevated privileges (uid 0)');

  try {
    return await ioGovernor.run(
      `promptVerification.q${queueRowId || 'unknown'}`,
      async signal => {
        const startedAt = now();
        const results = [];
        for (const spec of runnable) {
          if (requestsElevation(spec.command)) {
            results.push(nonExecutedResult(spec, 'spawn-failure', 'spawn-failure', 'refused command that requests elevated privileges'));
            continue;
          }
          const elapsed = Math.max(0, now() - startedAt);
          const remaining = Math.max(0, Number(totalTimeoutMs) - elapsed);
          if (remaining <= 0 || signal.aborted) {
            results.push(nonExecutedResult(spec, 'timeout', 'timeout', `total verification limit ${totalTimeoutMs}ms exhausted before execution`));
            continue;
          }
          const timeoutMs = Math.max(1, Math.min(Number(perCommandTimeoutMs), remaining));
          const observed = await executeCommand(spec.command, {
            cwd: worktreePath,
            timeoutMs,
            outputMaxBytes: Math.max(1, Number(outputMaxBytes)),
            signal,
            spawnImpl,
          });
          const status = observed.outcome === 'pass'
            ? 'pass'
            : observed.outcome === 'timeout'
              ? 'timeout'
              : observed.outcome === 'spawn-failure'
                ? 'spawn-failure'
                : 'fail';
          results.push({
            item: spec.item,
            status,
            answered: true,
            provenance: 'orbit',
            command: spec.command,
            exitCode: observed.exitCode,
            durationMs: observed.durationMs,
            outcome: observed.outcome,
            executed: observed.outcome !== 'spawn-failure',
            output: observed.output || '',
            outputTruncated: observed.outputTruncated === true,
            evidence: capturedEvidence({ command: spec.command, ...observed }),
          });
        }
        return results;
      },
      {
        lane: PROMPT_VERIFICATION_IO_LANE,
        priority: 2,
        maxQueueMs: Math.max(1, Math.min(Number(queueTimeoutMs), Number(totalTimeoutMs))),
        maxRuntimeMs: Math.max(1, Number(totalTimeoutMs)),
        abortable: true,
      },
    );
  } catch (error) {
    if (error?.code === 'IO_GOVERNOR_QUEUE_TIMEOUT') {
      const detail = `command never started because ${error.message || String(error)}`;
      return runnable.map(spec => nonExecutedResult(spec, 'queue-starvation', 'queue-starvation', detail));
    }
    return unavailable(`io governor failed: ${error?.message || String(error)}`);
  }
}
