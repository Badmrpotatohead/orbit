// ============================================================
// Orbit — WSL helper connect delivery (Windows side)
// ============================================================
// Moves a connect/disconnect bundle from the desktop into the helper distro
// through the root-owned admin channel, and reads the helper's node id.
//
// Two delivery routes, in order of preference:
//   1. `wsl.exe -d <distro> -- sudo -n <admin> connect -` with the bundle on
//      stdin. Nothing touches the filesystem.
//   2. A 0600 file under the operator's Windows temp dir plus the single
//      command to run. The file is deleted after use or when the bundle's
//      ten-minute window closes, whichever comes first.
//
// The bundle is never logged and never passed as an argv element (argv is
// world-readable through /proc on Linux and through the process list on
// Windows). Only `redactHelperConnectBundle` output is safe to record.
import { execFile } from './managed-child-process.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  HELPER_ADMIN_SCRIPT,
  HELPER_NODE_ID_PATH,
  HELPER_NODE_ID_PUBLIC_PATH,
  buildHelperConnectCommand,
  parseHelperNodeId,
  windowsPathToWslPath,
} from './wsl-helper-connect.js';

function defaultRun(args, { input = null, timeoutMs = 60_000 } = {}) {
  return new Promise((resolve) => {
    const child = execFile('wsl.exe', args, {
      encoding: 'utf8',
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
    }, (error, stdout, stderr) => {
      resolve({ status: error ? Number(error.code) || 1 : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
    if (input != null) {
      child.stdin?.end(input);
    } else {
      child.stdin?.end();
    }
  });
}

/**
 * Read the helper's own node id. The file is 0600 root/orbit-node by design,
 * so a rootless read is attempted first and passwordless sudo second; when
 * neither works the caller is handed the exact command for the operator
 * instead of the flow guessing an identity.
 */
export async function readHelperNodeId(distro, { run = defaultRun } = {}) {
  const target = String(distro || '').trim();
  if (!target) return { ok: false, code: 'distro_required', error: 'No Ubuntu distribution was selected.' };
  const attempts = [
    // The installer publishes a world-readable copy of the id beside the tools
    // (the state directory itself is 0700), so this succeeds on any helper
    // installed or upgraded with that installer.
    ['-d', target, '--', 'cat', HELPER_NODE_ID_PUBLIC_PATH],
    ['-d', target, '--', 'cat', HELPER_NODE_ID_PATH],
    ['-d', target, '--', 'sudo', '-n', 'cat', HELPER_NODE_ID_PATH],
  ];
  for (const args of attempts) {
    const result = await run(args, { timeoutMs: 15_000 });
    if (result.status !== 0) continue;
    try {
      return { ok: true, nodeId: parseHelperNodeId(result.stdout) };
    } catch { /* try the next route */ }
  }
  return {
    ok: false,
    code: 'helper_node_id_requires_root',
    error: 'Orbit could not read the helper node id without root.',
    command: `wsl.exe -d ${target} -- sudo cat ${HELPER_NODE_ID_PATH}`,
  };
}

/**
 * Hand a bundle to the helper. Returns either a completed delivery or the one
 * command the operator must run, never a partial write.
 */
export async function deliverHelperBundle(distro, bundle, {
  run = defaultRun,
  action = bundle?.action || 'connect',
  agentSessions = false,
  now = Date.now(),
  writeFallback = writeOperatorBundleFile,
} = {}) {
  const target = String(distro || '').trim();
  if (!target) return { ok: false, code: 'distro_required', error: 'No Ubuntu distribution was selected.' };
  const payload = `${JSON.stringify(bundle)}\n`;
  const sudoArgs = [
    '-d', target, '--',
    'sudo', '-n', 'env', `ORBIT_HELPER_AGENT_SESSIONS=${agentSessions ? '1' : '0'}`,
    HELPER_ADMIN_SCRIPT, action, '-',
  ];
  const attempt = await run(sudoArgs, { input: payload });
  if (attempt.status === 0) {
    return { ok: true, delivery: 'sudo_nopasswd', output: String(attempt.stdout || '').trim() };
  }
  // sudo asked for a password (or the admin channel refused). Only a password
  // prompt is recoverable by handing the operator a command; a refusal from
  // the helper itself is a real failure and must surface as one.
  const stderr = String(attempt.stderr || '');
  if (!/password is required|no tty present|sudo:/i.test(stderr)) {
    return {
      ok: false,
      code: 'helper_refused',
      error: stderr.trim().split('\n').slice(-1)[0] || `The helper refused the ${action} bundle.`,
    };
  }
  const file = writeFallback(payload);
  return {
    ok: false,
    code: 'operator_command_required',
    delivery: 'operator_file',
    windowsPath: file.windowsPath,
    expiresAt: Number(bundle?.expiresAt) || now,
    command: buildHelperConnectCommand(windowsPathToWslPath(file.windowsPath), { action }),
    cleanup: file.cleanup,
  };
}

/**
 * Write the bundle to a private 0600 file under the operator's own temp dir.
 * A timer removes it when the bundle expires even if nothing calls cleanup.
 */
export function writeOperatorBundleFile(payload, { ttlMs = 10 * 60 * 1000 } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-helper-connect-'));
  const windowsPath = join(directory, 'connect-bundle.json');
  writeFileSync(windowsPath, payload, { mode: 0o600 });
  const remove = () => { try { rmSync(directory, { recursive: true, force: true }); } catch { /* already gone */ } };
  const timer = setTimeout(remove, ttlMs);
  timer.unref?.();
  return {
    windowsPath,
    cleanup: () => { clearTimeout(timer); remove(); },
  };
}
