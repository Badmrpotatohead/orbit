// ============================================================
// Orbit — Cross-Platform PID Utilities
// ============================================================
// Centralised PID alive check and kill helpers.
//   Windows: tasklist / taskkill
//   POSIX:   ps -p / process.kill
//
// Pure Node.js — zero Electron imports.

import { spawnSync } from './instrumented-child-process.js';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';

// Kill-audit: the silent server deaths are EXTERNAL kills (code=1, no report). If one of
// Orbit's own reapers is tree-killing a process group that includes the server, this names
// it — every kill request logs its target PID, our own PID, and the caller stack to
// ~/.orbit/logs/kill-audit.log BEFORE the kill fires (so the line survives even if WE die).
// Grep that file after a death for the server's PID or a SELF-KILL marker.
function _killAuditPath() {
  const isSandbox = process.argv.includes('--sandbox') || process.env.ORBIT_SANDBOX === '1';
  return join(homedir(), isSandbox ? '.orbit-sandbox' : '.orbit', 'logs', 'kill-audit.log');
}

/** PIDs Orbit itself must never select as disposable work. */
export function isProtectedOrbitPid(pid, env = process.env) {
  const target = Number(pid);
  if (!Number.isSafeInteger(target) || target <= 0) return false;
  const protectedPids = [
    process.pid,
    process.ppid,
    env.ORBIT_ELECTRON_MAIN_PID,
    env.ORBIT_SERVER_PROCESS_PID,
  ].map(Number).filter(Number.isSafeInteger);
  return protectedPids.includes(target);
}
export function auditKill(label, pid) {
  try {
    const target = Number(pid);
    const self = target === process.pid;
    const stack = (new Error().stack || '').split('\n').slice(2, 8).map(s => s.trim()).join(' <- ');
    const line = `[${new Date().toISOString()}] ${label} target=${target} ourPid=${process.pid} ppid=${process.ppid}${self ? ' *** SELF-KILL ***' : ''} caller=${stack}\n`;
    const p = _killAuditPath();
    mkdirSync(join(p, '..'), { recursive: true });
    appendFileSync(p, line);
  } catch { /* audit must never break or block a kill */ }
}

/**
 * Check whether a process with the given PID is currently alive.
 *
 * `process.kill(pid, 0)` is authoritative and in-process: no subprocess, so it
 * cannot time out under load. This matters because isPidAlive gates force-kills
 * of the Memtrace daemon during recovery — exactly when the box is pinned. The
 * old implementation spawned `tasklist` with a 5s timeout, and when that timed
 * out (or returned empty under load) it read as DEAD. On 2026-07-23 that killed
 * a fully-recovered daemon three times in a row: memcore-server had logged
 * "MemDB ready" and was serving, yet its parent was declared pid-dead ~90s later
 * and the whole family was torn down. A probe that can't answer must not be read
 * as "dead".
 *
 * @param {number} pid
 * @returns {boolean}
 */
export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true; // signal delivered → process exists
  } catch (err) {
    // EPERM = the process exists but is owned by another user (e.g. SYSTEM):
    // still unambiguously ALIVE. ESRCH = no such process → dead.
    if (err && err.code === 'EPERM') return true;
    if (err && err.code === 'ESRCH') return false;
    // Anything else (EINVAL, unexpected) is inconclusive — fall back to the OS
    // tool rather than guessing dead. Kept for parity with the old behaviour.
    return _isPidAliveViaOsTool(n);
  }
}

function _isPidAliveViaOsTool(pid) {
  try {
    if (process.platform === 'win32') {
      const out = spawnSync('tasklist', ['/FI', `PID eq ${pid}`, '/NH'], {
        encoding: 'utf8', timeout: 5000, windowsHide: true,
      });
      return (out.stdout || '').includes(String(pid));
    }
    const result = spawnSync('ps', ['-p', String(pid)], { encoding: 'utf8', timeout: 5000 });
    return result.status === 0;
  } catch {
    // Genuinely could not determine. Bias toward ALIVE so a flaky probe never
    // triggers a kill; a truly dead pid resolves cleanly via ESRCH above and
    // never reaches here.
    return true;
  }
}

/**
 * Force-kill a process by PID. Best-effort — swallows errors.
 * @param {number} pid
 */
export function killPid(pid) {
  if (isProtectedOrbitPid(pid)) { auditKill('killPid-REFUSED-ORBIT', pid); return; }
  auditKill('killPid', pid);
  if (Number(pid) === process.pid) { auditKill('killPid-REFUSED-SELF', pid); return; }
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/F', '/pid', String(pid)], {
        timeout: 5000, stdio: 'ignore', windowsHide: true,
      });
    } else {
      process.kill(pid, 'SIGKILL');
    }
  } catch { /* already dead */ }
}

function posixChildPids(pid) {
  try {
    const out = spawnSync('pgrep', ['-P', String(pid)], {
      encoding: 'utf8', timeout: 2000,
    });
    if (out.status !== 0) return [];
    return String(out.stdout || '')
      .split(/\s+/)
      .map(n => Number(n))
      .filter(n => Number.isInteger(n) && n > 0);
  } catch {
    return [];
  }
}

function killPosixTree(pid, seen = new Set()) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0 || seen.has(n)) return;
  seen.add(n);
  for (const child of posixChildPids(n)) killPosixTree(child, seen);
  try { process.kill(-n, 'SIGKILL'); } catch { /* no process group or already dead */ }
  try { process.kill(n, 'SIGKILL'); } catch { /* already dead */ }
}

/**
 * Force-kill a process tree by PID with a bounded platform command.
 * @param {number} pid
 * @param {{ timeoutMs?: number }} options
 * @returns {{ ok: boolean, error?: string|null }}
 */
export function killProcessTree(pid, { timeoutMs = 5000 } = {}) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return { ok: false, error: `invalid pid ${pid}` };
  if (isProtectedOrbitPid(n)) {
    auditKill('killProcessTree-REFUSED-ORBIT', n);
    return { ok: false, error: 'refused protected Orbit pid' };
  }
  auditKill('killProcessTree', n);
  if (n === process.pid) { auditKill('killProcessTree-REFUSED-SELF', n); return { ok: false, error: 'refused self-kill' }; }
  const timeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 5000;
  try {
    if (process.platform === 'win32') {
      const result = spawnSync('taskkill', ['/PID', String(n), '/T', '/F'], {
        timeout,
        encoding: 'utf8',
        windowsHide: true,
      });
      if (result.error) return { ok: false, error: result.error.message || String(result.error) };
      if (result.status === 0) return { ok: true, error: null };
      if (!isPidAlive(n)) return { ok: true, error: null };
      return { ok: false, error: (result.stderr || result.stdout || `taskkill exited ${result.status}`).trim() };
    }
    killPosixTree(n);
    return { ok: !isPidAlive(n), error: isPidAlive(n) ? 'process still alive after SIGKILL' : null };
  } catch (err) {
    if (!isPidAlive(n)) return { ok: true, error: null };
    return { ok: false, error: err?.message || String(err) };
  }
}
