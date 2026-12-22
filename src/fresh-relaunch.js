import { spawn } from './managed-child-process.js';
import { redactFeedbackText } from './feedback-report.js';
import { linuxLauncherExecPath } from './linux-launcher-path.js';

export const FRESH_RELAUNCH_ARG_PREFIX = '--orbit-relaunch-after-pid=';
export const FRESH_RELAUNCH_READY_MESSAGE = 'orbit:fresh-relaunch-ready';

export function freshRelaunchParentPid(argv = process.argv) {
  const value = (argv || []).find(arg => String(arg).startsWith(FRESH_RELAUNCH_ARG_PREFIX));
  if (!value) return null;
  const pid = Number.parseInt(String(value).slice(FRESH_RELAUNCH_ARG_PREFIX.length), 10);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}

export function buildFreshRelaunchArgs(argv = process.argv, parentPid = process.pid) {
  return (argv || [])
    .slice(1)
    .filter(arg => !String(arg).startsWith(FRESH_RELAUNCH_ARG_PREFIX))
    .concat(`${FRESH_RELAUNCH_ARG_PREFIX}${parentPid}`);
}

export function processIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function waitForRelaunchParentExit(parentPid, {
  isAlive = processIsAlive,
  timeoutMs = 30_000,
  pollMs = 100,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  while (isAlive(parentPid)) {
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
  return true;
}

function safeRelaunchOutput(value) {
  return redactFeedbackText(String(value ?? '')).trim().slice(-8_192);
}

// AppImage: relaunch through the .AppImage file, not the binary inside its
// temporary mount, which goes away with this process. Packaged .deb/dir builds:
// through the sandbox launcher, not the `-bin` it wraps (linux-launcher-path.js).
export function freshRelaunchExecPath({ platform = process.platform, env = process.env, execPath = process.execPath, exists } = {}) {
  return linuxLauncherExecPath({ platform, env, execPath, ...(exists ? { exists } : {}) });
}

export function spawnFreshOrbitInstance({
  execPath = freshRelaunchExecPath(),
  argv = process.argv,
  parentPid = process.pid,
  spawnImpl = spawn,
  timeoutMs = 30_000,
} = {}) {
  return new Promise(resolve => {
    let settled = false;
    let output = '';
    let child = null;
    let timer = null;

    const finish = result => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try { child?.stdout?.destroy?.(); } catch {}
      try { child?.stderr?.destroy?.(); } catch {}
      try { child?.disconnect?.(); } catch {}
      try { child?.unref?.(); } catch {}
      resolve({ ...result, output: safeRelaunchOutput(output) || null });
    };

    try {
      child = spawnImpl(execPath, buildFreshRelaunchArgs(argv, parentPid), {
        detached: true,
        windowsHide: true,
        env: { ...process.env, ORBIT_FRESH_RELAUNCH: '1' },
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
    } catch (error) {
      finish({ ok: false, error: safeRelaunchOutput(error?.message || error) || 'Could not start a fresh Orbit process.' });
      return;
    }

    child.stdout?.on?.('data', chunk => { output = `${output}${chunk}`.slice(-8_192); });
    child.stderr?.on?.('data', chunk => { output = `${output}${chunk}`.slice(-8_192); });
    child.once?.('error', error => {
      finish({ ok: false, error: safeRelaunchOutput(error?.message || error) || 'Could not start a fresh Orbit process.' });
    });
    child.once?.('exit', (code, signal) => {
      finish({
        ok: false,
        error: `Fresh Orbit process exited before handoff (code=${code ?? 'null'}, signal=${signal || 'null'}).`,
      });
    });
    child.on?.('message', message => {
      if (message?.type !== FRESH_RELAUNCH_READY_MESSAGE) return;
      finish({ ok: true, pid: Number(message.pid) || child.pid || null });
    });
    timer = setTimeout(() => {
      try { child?.kill?.(); } catch {}
      finish({ ok: false, error: 'Fresh Orbit process did not acknowledge the relaunch handoff.' });
    }, timeoutMs);
  });
}
