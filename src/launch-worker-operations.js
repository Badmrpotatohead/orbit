import { openNativeDatabase } from './db-driver.js';
import { isMainThread } from 'node:worker_threads';
import { withGitExecutionContract } from './git-capability.js';

export async function executeLaunchWorkerOperation(name, payload) {
  return withGitExecutionContract(payload?.gitExecution, () => executeWithGitContract(name, payload));
}
async function executeWithGitContract(name, payload) {
  if (isMainThread) throw new Error('Launch worker operations must run off the server thread');
  if (name === 'launch-harness') {
    const { resolveHarnessRoute } = await import('./agent-harness-runtime.js');
    return resolveHarnessRoute(payload);
  }
  if (name === 'launch-bootstrap-write') {
    const { writeBootstrapConfig } = await import('./orbit-session-bootstrap-runtime.js');
    return writeBootstrapConfig(payload);
  }
  if (name === 'launch-token-hash' || name === 'launch-token-compare') {
    const { default: bcrypt } = await import('bcryptjs');
    return name === 'launch-token-hash' ? bcrypt.hash(payload.token, 10) : bcrypt.compare(payload.token, payload.hash);
  }
  if (name === 'launch-preamble') {
    const { prepareLaunchPreambleInputs } = await import('./launch-preamble-inputs.js');
    return prepareLaunchPreambleInputs(payload);
  }
  if (name === 'launch-agent-trust') {
    const { ensureAgentTrust } = await import('./agent-pretrust.js');
    return ensureAgentTrust(payload.agent, payload.dir, {
      homeDir: payload.homeDir,
      projectRoot: payload.projectRoot,
      configDir: payload.configDir,
    });
  }
  if (name === 'launch-grok-registered-trust') {
    const { ensureGrokRegisteredTrust } = await import('./agent-pretrust.js');
    return ensureGrokRegisteredTrust(payload.projectRoot, payload.spawnCwd, { homeDir: payload.homeDir });
  }
  if (name === 'launch-codex-hook-trust') {
    const { pretrustCodexHooks } = await import('./codex-hook-pretrust.js');
    return pretrustCodexHooks(payload);
  }
  if (name === 'launch-pty-git-guard') {
    const { installPtyGitAddGuard } = await import('./pty-git-add-guard.js');
    return installPtyGitAddGuard(payload);
  }
  if (name === 'launch-pty-capture-write') {
    const { writeClaudePtyLaunchCapturePayload } = await import('./claude-pty-launch-capture.js');
    return writeClaudePtyLaunchCapturePayload(payload);
  }
  if (!['launch-prepare-claim', 'launch-recover-row', 'launch-stranded-work'].includes(name)) {
    throw new Error(`Unsupported launch worker operation: ${name}`);
  }
  if (!payload.dbPath || payload.dbPath === ':memory:') throw new Error('Launch worker requires a durable database path');
  const db = openNativeDatabase(payload.dbPath, { fileMustExist: true });
  db.pragma('busy_timeout = 5000');
  try {
    if (name === 'launch-prepare-claim') {
      const { prepareRunClaimContextAsync } = await import('./worktree-run-isolation.js');
      return await prepareRunClaimContextAsync({ ...payload, db });
    }
    if (name === 'launch-stranded-work') {
      const { captureLaunchStrandedWork } = await import('./launch-stranded-work.js');
      return await captureLaunchStrandedWork({ ...payload, db });
    }
    const { recoverQueueRowBeforeClaim } = await import('./worktree-recovery-spine.js');
    const logs = [];
    const telemetry = [];
    const value = await recoverQueueRowBeforeClaim({ ...payload, db,
      log: message => logs.push(message), emitTelemetry: (...args) => telemetry.push(args) });
    return { value, logs, telemetry };
  } finally {
    db.close();
  }
}
