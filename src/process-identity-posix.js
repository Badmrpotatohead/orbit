import { spawn } from './managed-child-process.js';
import { readFile } from 'node:fs/promises';

import { PROCESS_IDENTITY_PROBE_BASE_TIMEOUT_MS } from './process-identity-authority.js';

function runPsProbe(pid, { timeoutMs, spawnImpl }) {
  return new Promise((resolve) => {
    let child;
    let settled = false;
    let timedOut = false;
    let stdout = '';
    let stderr = '';
    let timer = null;
    const finish = result => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };
    try {
      child = spawnImpl('ps', ['-p', String(pid), '-o', 'lstart='], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout?.setEncoding?.('utf8');
      child.stderr?.setEncoding?.('utf8');
      child.stdout?.on('data', chunk => { stdout += chunk; });
      child.stderr?.on('data', chunk => { stderr += chunk; });
      child.once('error', error => finish({ ok: false, reason: 'helper-failure', detail: error?.message || null }));
      child.once('close', status => {
        if (timedOut) return finish({ ok: false, reason: 'timeout' });
        const startedAt = String(stdout || '').trim().replace(/\s+/g, ' ');
        if (status !== 0) return finish({ ok: false, reason: 'non-zero-exit', detail: String(stderr || '').trim() || `exit ${status}` });
        if (!startedAt) return finish({ ok: false, reason: 'empty-output' });
        return finish({ ok: true, startedAt });
      });
      timer = setTimeout(() => {
        timedOut = true;
        try { child.kill(); } catch { /* best effort */ }
        setTimeout(() => finish({ ok: false, reason: 'timeout' }), 0);
      }, Math.max(1, Number(timeoutMs) || PROCESS_IDENTITY_PROBE_BASE_TIMEOUT_MS));
    } catch (error) {
      finish({ ok: false, reason: 'helper-failure', detail: error?.message || null });
    }
  });
}

// darwin spawns `ps -p <pid>` per probe, so a saturated Mac blows a fixed budget
// the same way a pinned Windows box does. The authority resolves and passes the
// widened value; this default is for a direct call and names the shared constant.
export async function inspectPosixProcessStart(pid, {
  platform,
  timeoutMs = PROCESS_IDENTITY_PROBE_BASE_TIMEOUT_MS,
  spawnImpl = spawn,
  readFileImpl = readFile,
} = {}) {
  if (platform === 'linux') {
    try {
      const stat = String(await readFileImpl(`/proc/${pid}/stat`, 'utf8')).trim().split(/\s+/);
      return stat[21] ? { ok: true, startedAt: stat[21] } : { ok: false, reason: 'malformed-output' };
    } catch (error) {
      return { ok: false, reason: error?.code === 'EACCES' ? 'access-denied' : 'helper-failure', detail: error?.message || null };
    }
  }
  if (platform === 'darwin') return runPsProbe(pid, { timeoutMs, spawnImpl });
  return { ok: false, reason: 'unsupported-platform' };
}
