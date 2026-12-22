import test from 'node:test';
import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getVerifiedRunnerPaths } from '../src/termination-path-inventory.js';
import {
  requestVerifiedRunnerCleanup,
  VERIFIED_RUNNER_CLEANUP_TIMEOUT_MS,
} from '../src/verified-runner-shutdown-protocol.js';

const workerPath = fileURLToPath(new URL('../src/agent-pty-broker-child.js', import.meta.url));
const nodePtyEntry = fileURLToPath(new URL('./fixtures/fake-agent-node-pty.cjs', import.meta.url));
const chainServerPath = fileURLToPath(new URL('./fixtures/verified-runner-chain-server-6494.mjs', import.meta.url));

function isAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error?.code === 'EPERM'; }
}

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  return predicate();
}

async function listen(app, port = 0) {
  const server = createServer(app);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return server;
}

async function close(server) {
  if (!server) return;
  await new Promise(resolve => server.close(resolve));
}

test('real shutdown protocol reaches broker authority while elapsed runtime preserves refused runners for review', async () => {
  const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const scratch = mkdtempSync(join(scratchRoot, 'verified-runner-chain-'));
  const evidencePath = join(scratch, 'broker-evidence.jsonl');
  const token = 'production-chain-token-6494';
  const chainServer = fork(chainServerPath, [evidencePath, workerPath, nodePtyEntry, token], {
    cwd: process.cwd(),
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    windowsHide: true,
    execArgv: [],
  });
  const external = spawn(process.execPath, ['-e', "process.title='external-codex'; setInterval(() => {}, 1000);"], {
    stdio: 'ignore',
    windowsHide: true,
  });
  let replacement = null;
  let ready = null;
  let chainServerStderr = '';
  chainServer.stderr?.on('data', chunk => { chainServerStderr = `${chainServerStderr}${String(chunk || '')}`.slice(-4096); });
  try {
    ready = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('production-chain server readiness timed out')), 5_000);
      chainServer.once('error', reject);
      chainServer.once('exit', (code, signal) => reject(new Error(
        `production-chain server exited before readiness (${code ?? signal ?? 'unknown'}): ${chainServerStderr}`,
      )));
      chainServer.on('message', message => {
        if (message?.type !== 'ready') return;
        clearTimeout(timer);
        resolve(message);
      });
    });
    const response = await requestVerifiedRunnerCleanup({
      origin: `http://127.0.0.1:${ready.port}`,
      serverPid: ready.serverPid,
      shutdownToken: token,
      label: 'electron-shutdown',
    });

    assert.equal(response.ok, true);
    assert.equal(response.aggregate.verifiedTermination.length, 1);
    assert.equal(response.aggregate.unknown.length, 1);
    assert.equal(response.aggregate.preservedSurvivors.length, 1);
    assert.equal(await waitFor(() => !isAlive(ready.ownedPid)), true);
    assert.equal(isAlive(ready.preservedPid), true);
    assert.equal(isAlive(external.pid), true);

    const brokerDisconnected = new Promise(resolve => {
      chainServer.on('message', message => {
        if (message?.type === 'broker-disconnected') resolve(message);
      });
    });
    chainServer.send({ type: 'disconnect-broker' });
    assert.equal((await brokerDisconnected).requested, true);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(isAlive(ready.preservedPid), true, 'generic broker shutdown/IPC disconnect must preserve the refused runner');

    chainServer.send({ type: 'stop-exact-server' });
    assert.equal(await waitFor(() => !isAlive(ready.serverPid)), true, 'exact server process must stop');
    assert.equal(isAlive(ready.preservedPid), true, 'exact server death must preserve the refused runner');
    assert.equal(isAlive(external.pid), true, 'external Codex must survive exact server death');

    replacement = await listen((_req, res) => { res.statusCode = 200; res.end('ready'); }, ready.port);
    assert.equal(replacement.listening, true, 'replacement startup must not wait for the preserved broker');
    await new Promise(resolve => setTimeout(resolve, 3_000));
    assert.equal(isAlive(ready.preservedPid), true, 'elapsed runtime must preserve the exact granted PTY after server loss');
    assert.equal(isAlive(external.pid), true);

    const evidence = readFileSync(evidencePath, 'utf8');
    assert.match(evidence, /"source":"verified-termination"/);
    assert.doesNotMatch(evidence, /hard-lease-expiry/);
    assert.match(evidence, /"accepted":true/);
  } finally {
    await close(replacement);
    for (const pid of [ready?.serverPid || chainServer.pid, ready?.brokerPid, ready?.ownedPid, ready?.preservedPid, external.pid]) {
      if (pid && isAlive(pid)) {
        try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
      }
    }
    rmSync(scratch, { recursive: true, force: true });
  }
});

test('billable-runner termination inventory rejects every unverified production signal surface', () => {
  assert.ok(VERIFIED_RUNNER_CLEANUP_TIMEOUT_MS >= 5_000, 'cleanup must allow two Windows identity probes plus grace');
  const source = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
  const electron = source('electron/main.js');
  const index = source('src/index.js');
  const serverManager = source('src/server-manager.js');
  const server = source('src/server.js');
  const broker = source('src/agent-pty-broker-child.js');
  const agentRoutes = source('src/routes/agent.js');
  const queueRoutes = source('src/routes/queue.js');
  const projectOperations = source('src/project-operation-production.js');

  const verifiedIds = new Set(getVerifiedRunnerPaths().map(entry => entry.id));
  for (const id of [
    'electron-shutdown-runner-cleanup',
    'broker-verified-runner-signal',
    'server-pty-lifecycle-termination',
    'agent-route-session-kill',
    'queue-route-cancel-reset',
    'project-operation-runner-cancel',
  ]) assert.equal(verifiedIds.has(id), true, `missing verified inventory path ${id}`);

  const electronShutdown = electron.slice(
    electron.indexOf('async function _shutdownServerAndChildren()'),
    electron.indexOf('// ── Window bounds persistence'),
  );
  const electronServerStop = electronShutdown.slice(electronShutdown.indexOf('let serverStop = null'), electronShutdown.indexOf('try {', electronShutdown.indexOf('exact server stop settled')));
  assert.match(electronShutdown, /cleanupTimeoutMs: QUIT_GRACEFUL_CHECK_TIMEOUT_MS/);
  assert.match(electronShutdown, /forceTreeOnCleanupFailure: true/);
  assert.doesNotMatch(electronServerStop, /app\._|taskkill|process\.kill|killProcessTree/);
  assert.doesNotMatch(serverManager, /killServerSync/);
  assert.match(serverManager, /runnerCleanup = await requestCleanup\(/);
  assert.ok(serverManager.indexOf('runnerCleanup = await requestCleanup(') < serverManager.indexOf('forceTreeFallback'));
  assert.match(serverManager, /exactStopAuthorized = Boolean\(childPid\) \|\| runnerCleanup\.ok === true/);
  assert.match(serverManager, /forceTreeOnCleanupFailure\n    && childPid/);
  assert.match(index, /shutdownToken: process\.env\.ORBIT_SERVER_SHUTDOWN_TOKEN \|\| null/);

  const disconnect = broker.slice(broker.indexOf("process.on('disconnect'"), broker.indexOf("process.on('uncaughtException'"));
  const genericShutdown = broker.slice(broker.indexOf("if (message?.type === 'shutdown')"), broker.indexOf("process.on('disconnect'"));
  assert.doesNotMatch(disconnect, /killPty|pty\.kill/);
  assert.doesNotMatch(genericShutdown, /killPty|pty\.kill/);
  assert.equal((broker.match(/pty\.kill\(/g) || []).length, 2, 'pty.kill must exist only inside the broker evidence function');
  assert.match(broker, /sameGrant\(suppliedGrant, state\.grant\)/);
  assert.match(broker, /source: 'broker-runtime-review-checkpoint'/);
  assert.doesNotMatch(broker, /source: 'hard-lease-expiry'/);

  const ptyFallback = server.slice(server.indexOf('const _requestAgentPtyTermination'), server.indexOf('const _touchPtyChunkActivity'));
  assert.match(ptyFallback, /entry\?\._verifiedOwnership/);
  assert.ok(ptyFallback.indexOf('entry?._verifiedOwnership') < ptyFallback.indexOf('ptyProc.kill(signal)'));
  assert.doesNotMatch(agentRoutes, /killProcessTree\(/);
  assert.doesNotMatch(queueRoutes, /killProcessTree\(/);
  assert.doesNotMatch(projectOperations, /killProcessTree\(/);
  assert.match(agentRoutes, /await terminateVerifiedRunner\(/);
  assert.match(queueRoutes, /await terminateVerifiedRunner\(/);
  assert.match(projectOperations, /await terminateVerifiedRunner\(/);
});
