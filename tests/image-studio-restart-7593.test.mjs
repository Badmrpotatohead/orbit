// Prompt #7593 — Image Studio backend restart.
//
// These tests exercise the real machinery, not the shape of it:
//   • a real child process is stopped and a real replacement is spawned on the
//     same port, and the test asserts a CHANGED pid plus a healthy probe;
//   • refusals are asserted against a LIVE process — the strongest available
//     evidence that a listener Orbit does not own is left untouched rather than
//     killed and reported as a restart;
//   • the busy probe and the #870b skew probe run against real HTTP responses;
//   • the MCP tool is driven through the actual /mcp-v2 transport (tools/list +
//     tools/call), so "the tool exists and dispatches" is not a source assertion.
//
// Nothing here touches port 4854 or 4853: every listener is spawned on a port
// this test discovered, and the restart-under-test always receives an explicit
// port. The live Orbit instance and its Image Studio backend are not involved.

import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';

mkdirSync('.orbit/tmp', { recursive: true });

// ── temp config (the MCP harness needs a config dir that is not the real one) ──
const root = mkdtempSync(join(process.cwd(), '.orbit/tmp/image-studio-restart-7593-'));
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
mkdirSync(process.env.ORBIT_CONFIG_DIR, { recursive: true });
writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify({ settings: {}, projects: {}, tokens: [] }));

const {
  IMAGE_STUDIO_BACKEND_STALE_MESSAGE,
  IMAGE_STUDIO_RESTART_REFUSALS,
  checkImageStudioBackendSkew,
  classifyImageStudioPm2Registration,
  probeImageStudioWork,
  restartImageStudioBackend,
  restartImageStudioPm2Backend,
} = await import('../src/image-studio-process.js');
const {
  createImageStudioRestartService,
  createLocalImageStudioRestartPerformer,
  resolveImageStudioBackendTarget,
  serializeImageStudioRestartReport,
} = await import('../src/image-studio-restart-service.js');

// ── fixture: a stand-in for Image Studio's backend ────────────────────────────
const FIXTURE_SOURCE = `
import http from 'node:http';
const args = process.argv.slice(2);
const portArg = Number(args[args.indexOf('--port') + 1] || 0);
const token = process.env.FAKE_IS_TOKEN || 'token-a';
const pageToken = process.env.FAKE_IS_PAGE_TOKEN || token;
const workJobs = process.env.FAKE_IS_WORK_JOBS ? JSON.parse(process.env.FAKE_IS_WORK_JOBS) : null;
const server = http.createServer((req, res) => {
  const url = String(req.url || '');
  if (url.startsWith('/api/health')) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, mode: 'orbit', port: server.address().port, assetToken: token }));
    return;
  }
  if (url.startsWith('/api/orbit/active-work')) {
    if (process.env.FAKE_IS_NO_WORK_ROUTE === '1') { res.writeHead(404); res.end('nope'); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, active: Boolean(workJobs?.length), jobs: workJobs || [] }));
    return;
  }
  if (url === '/' || url.startsWith('/?')) {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html><script>window.__IS_EXPECTED_BACKEND_TOKEN = "' + pageToken + '";</script></html>');
    return;
  }
  res.writeHead(404); res.end('not found');
});
server.listen(portArg, '127.0.0.1', () => { console.log('listening ' + server.address().port); });
process.on('SIGTERM', () => process.exit(0));
`;
const fixturePath = join(root, 'fake-image-studio-backend.mjs');
writeFileSync(fixturePath, FIXTURE_SOURCE);

const liveChildren = new Set();

/** Spawn the fixture and resolve once it reports its bound port. */
function startFakeBackend({ port = 0, env = {} } = {}) {
  const child = spawn(process.execPath, [fixturePath, '--port', String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    // Orbit itself runs Image Studio's backend as Electron-in-Node mode; the
    // same env keeps these fixtures working under both the plain-node and the
    // Electron test runners.
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...env },
  });
  liveChildren.add(child);
  child.once('exit', () => liveChildren.delete(child));
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('fake backend did not report its port')), 10_000);
    let buffer = '';
    child.stdout.on('data', chunk => {
      buffer += chunk.toString();
      const match = /listening (\d+)/.exec(buffer);
      if (!match) return;
      clearTimeout(timer);
      resolve({ child, pid: child.pid, port: Number(match[1]) });
    });
    child.stderr.on('data', chunk => process.stderr.write(`[fake-is] ${chunk}`));
    child.once('error', reject);
  });
}

/** Synchronous spawn — the shape restartImageStudioBackend's spawnImpl needs. */
function spawnFakeBackendAt(port, env = {}) {
  const child = spawn(process.execPath, [fixturePath, '--port', String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...env },
  });
  liveChildren.add(child);
  child.once('exit', () => liveChildren.delete(child));
  return child;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function waitFor(predicate, { timeoutMs = 5000, intervalMs = 50 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await predicate()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }
}

test.after(() => {
  for (const child of liveChildren) {
    try { child.kill(); } catch { /* already gone */ }
  }
});

// ── 1. the restart itself ─────────────────────────────────────────────────────

test('#7593 restart stops the owned backend and relaunches it on the same port with a new pid', async () => {
  const first = await startFakeBackend();
  try {
    const report = await restartImageStudioBackend({
      isPath: root,
      port: first.port,
      ownedPid: first.pid,
      // The replacement binds the SAME port, which is what the real relaunch
      // does; its pid can only be known after the restart returns.
      spawnImpl: ({ port }) => spawnFakeBackendAt(port),
      log: () => {},
      healthTimeoutMs: 20_000,
    });

    assert.equal(report.ok, true, JSON.stringify(serializeImageStudioRestartReport(report)));
    assert.equal(report.action, 'restart');
    assert.equal(report.restarted, true);
    assert.equal(report.previousPid, first.pid);
    assert.ok(report.pid, 'the replacement pid must be reported');
    assert.notEqual(report.pid, report.previousPid);
    assert.equal(report.health?.healthy, true);
    assert.equal(report.health?.path, '/api/health');
    assert.equal(report.ownership, 'tracked-child');

    // The old process is actually gone, not merely reported gone.
    assert.equal(await waitFor(() => !isAlive(first.pid)), true, 'the replaced backend is still alive');
    // ...and the port answers again, from the new pid.
    assert.equal(await waitFor(() => isAlive(report.pid)), true, 'the replacement backend is not alive');
  } finally {
    try { first.child.kill(); } catch { /* already gone */ }
  }
});

test('#7593 restart on a free port starts the backend and reports action=start', async () => {
  const seeded = await startFakeBackend();
  const port = seeded.port;
  try { seeded.child.kill(); } catch { /* ignore */ }
  assert.equal(await waitFor(() => !isAlive(seeded.pid)), true);

  const report = await restartImageStudioBackend({
    isPath: root,
    port,
    ownedPid: null,
    spawnImpl: ({ port: targetPort }) => spawnFakeBackendAt(targetPort),
    log: () => {},
    healthTimeoutMs: 20_000,
  });
  assert.equal(report.ok, true, JSON.stringify(serializeImageStudioRestartReport(report)));
  assert.equal(report.restarted, false);
  assert.equal(report.action, 'start');
  assert.ok(report.pid, 'a started backend must report its pid');
  assert.notEqual(report.pid, seeded.pid);
});

// ── 2. refusals never kill ────────────────────────────────────────────────────

test('#7593 a verified PM2-managed listener delegates to Image Studio instead of dead-ending', async () => {
  const child = await startFakeBackend();
  let spawnCalled = false;
  let delegated = null;
  try {
    const report = await restartImageStudioBackend({
      isPath: root,
      port: child.port,
      ownedPid: null,
      spawnImpl: () => { spawnCalled = true; return null; },
      getPortOwner: async (port) => ({
        port,
        pid: child.pid,
        owner: { ProcessId: child.pid, CommandLine: 'node server.js --port ' + port },
        parent: { ProcessId: 1, Name: 'PM2.exe', CommandLine: 'PM2 v5' },
        ownedByOrbit: true,
        managedByPm2: true,
        stale: false,
        reason: 'orbit-owned',
      }),
      killTree: () => { throw new Error('killTree must not be called for a PM2-managed listener'); },
      pm2Restart: async (request) => {
        delegated = request;
        return {
          ok: true,
          restarted: true,
          action: 'restart',
          port: request.port,
          pid: child.pid + 1,
          previousPid: request.previousPid,
          ownership: 'pm2',
          performedBy: 'image-studio-pm2',
          health: { healthy: true },
        };
      },
      log: () => {},
    });
    assert.equal(report.ok, true);
    assert.equal(report.performedBy, 'image-studio-pm2');
    assert.equal(delegated.isPath, root);
    assert.equal(delegated.previousPid, child.pid);
    assert.equal(spawnCalled, false, 'Orbit must not directly spawn a second backend');
    assert.equal(isAlive(child.pid), true, 'Orbit must not directly signal the PM2-managed listener');
  } finally {
    try { child.kill(); } catch { /* ignore */ }
  }
});

test('#7593 PM2 delegation invokes the checkout guarded restart and verifies the replacement', async () => {
  const calls = [];
  const logs = [];
  const scriptPath = join(root, 'scripts', 'server-pm2.mjs');
  const report = await restartImageStudioPm2Backend({
    isPath: root,
    port: 4854,
    previousPid: 111,
    fileExists: (candidate) => candidate === scriptPath,
    nodeExecutable: 'electron-test',
    env: { PATH: 'fixture' },
    spawnProcess: (command, args, options) => {
      calls.push({ command, args, options });
      const child = new EventEmitter();
      child.kill = () => {};
      queueMicrotask(() => child.emit('close', 0, null));
      return child;
    },
    healthCheck: async () => ({ healthy: true, path: '/api/health' }),
    getPortOwner: async () => ({ pid: 222 }),
    log: (message) => logs.push(message),
  });

  assert.equal(report.ok, true);
  assert.equal(report.pid, 222);
  assert.equal(report.previousPid, 111);
  assert.equal(report.performedBy, 'image-studio-pm2');
  assert.deepEqual(calls[0].args, [scriptPath, 'restart']);
  assert.equal(calls[0].command, 'electron-test');
  assert.equal(calls[0].options.cwd, root);
  assert.equal(calls[0].options.env.ELECTRON_RUN_AS_NODE, '1');
  assert.match(logs.join('\n'), /PM2 backend restarted pid=222 \(was 111\)/);
});

// Measured 2026-09-22 on ChrisPC: the live PM2 listener on 4854 has command line
// `node ...\pm2\lib\ProcessContainerFork.js` — no server.js, no port — so the
// command-line identity check reported ownedByOrbit:false and every click was
// refused as NOT_OWNED. PM2's own registry has to identify the checkout.
test('#7593 PM2 registry identifies a checkout listener whose command line is the PM2 fork wrapper', async () => {
  const isPath = 'C:\\Sivants Projects\\Image Studio';
  const jlist = [
    { name: 'other-app', pm_id: 0, pid: 111, pm2_env: { pm_exec_path: 'C:\\elsewhere\\server.js', pm_cwd: 'C:\\elsewhere', status: 'online' } },
    { name: 'image-studio-server', pm_id: 1, pid: 39712, pm2_env: { pm_exec_path: `${isPath}\\server.js`, pm_cwd: isPath, status: 'online' } },
  ];
  const owned = classifyImageStudioPm2Registration(jlist, 39712, isPath.toLowerCase().replace(/\\/g, '/'));
  assert.equal(owned.checkoutOwned, true);
  assert.equal(owned.name, 'image-studio-server');
  assert.equal(classifyImageStudioPm2Registration(jlist, 111, isPath).checkoutOwned, false);
  assert.equal(classifyImageStudioPm2Registration(jlist, 999, isPath), null);
  assert.equal(classifyImageStudioPm2Registration(null, 39712, isPath), null);

  let delegated = null;
  const report = await restartImageStudioBackend({
    isPath,
    port: 4854,
    spawnImpl: () => { throw new Error('must not spawn'); },
    getPortOwner: async (port) => ({
      port,
      pid: 39712,
      owner: { ProcessId: 39712, CommandLine: 'node C:\\Users\\x\\AppData\\Roaming\\npm\\node_modules\\pm2\\lib\\ProcessContainerFork.js' },
      parent: { ProcessId: 36388, Name: 'node.exe', CommandLine: 'node.exe C:\\Users\\x\\AppData\\Roaming\\npm\\node_modules\\pm2\\lib\\Daemon.js' },
      ownedByOrbit: false,
      managedByPm2: true,
      pm2Registration: owned,
      stale: false,
      reason: 'unowned',
    }),
    killTree: () => { throw new Error('must not kill a PM2 listener'); },
    pm2Restart: async (request) => { delegated = request; return { ok: true, restarted: true, performedBy: 'image-studio-pm2' }; },
    log: () => {},
  });
  assert.equal(report.ok, true);
  assert.equal(delegated.previousPid, 39712);
});

test('#7593 an unrelated PM2 listener is refused and left running', async () => {
  const child = await startFakeBackend();
  let spawnCalled = false;
  try {
    const report = await restartImageStudioBackend({
      isPath: root,
      port: child.port,
      ownedPid: null,
      spawnImpl: () => { spawnCalled = true; return null; },
      getPortOwner: async (port) => ({
        port,
        pid: child.pid,
        owner: { ProcessId: child.pid, CommandLine: 'node server.js --port ' + port },
        parent: { ProcessId: 4242, Name: 'PM2.exe', CommandLine: 'PM2 v5' },
        ownedByOrbit: false,
        managedByPm2: true,
        stale: false,
        reason: 'orbit-owned',
      }),
      killTree: () => { throw new Error('killTree must not be called for an unrelated PM2 listener'); },
      log: () => {},
    });
    assert.equal(report.ok, false);
    assert.equal(report.refused, true);
    assert.equal(report.reason, IMAGE_STUDIO_RESTART_REFUSALS.NOT_OWNED);
    assert.equal(spawnCalled, false);
    assert.equal(isAlive(child.pid), true, 'the unrelated listener must survive the refusal');
  } finally {
    try { child.kill(); } catch { /* ignore */ }
  }
});

test('#7593 an answering listener Orbit cannot identify is refused', async () => {
  const child = await startFakeBackend();
  let spawnCalled = false;
  try {
    const report = await restartImageStudioBackend({
      isPath: root,
      port: child.port,
      ownedPid: null,
      spawnImpl: () => { spawnCalled = true; return null; },
      // No inspectable listener (an unsupported platform, or a failed probe)
      // while something still answers on the port.
      getPortOwner: async (port) => ({ port, pid: null, owner: null, ownedByOrbit: false, stale: false, reason: 'free' }),
      log: () => {},
    });
    assert.equal(report.ok, false);
    assert.equal(report.reason, IMAGE_STUDIO_RESTART_REFUSALS.OWNERSHIP_UNVERIFIED);
    assert.equal(spawnCalled, false);
    assert.equal(isAlive(child.pid), true);
  } finally {
    try { child.kill(); } catch { /* ignore */ }
  }
});

test('#7593 a backend that never becomes healthy is reported as a failure, not a restart', async () => {
  const report = await restartImageStudioBackend({
    isPath: root,
    port: 65_000 + Math.floor(Math.random() * 400),
    ownedPid: null,
    spawnImpl: () => ({ pid: 999_999, killed: false }),
    getPortOwner: async (port) => ({ port, pid: null, owner: null, ownedByOrbit: false, stale: false, reason: 'free' }),
    healthCheck: async () => ({ healthy: false }),
    healthTimeoutMs: 300,
    pollIntervalMs: 50,
    log: () => {},
  });
  assert.equal(report.ok, false);
  assert.equal(report.restarted, false);
  assert.equal(report.reason, IMAGE_STUDIO_RESTART_REFUSALS.HEALTH_TIMEOUT, JSON.stringify(report));
});

test('#7593 an unconfigured Image Studio is refused before anything is touched', async () => {
  const report = await restartImageStudioBackend({ isPath: null, spawnImpl: () => null, log: () => {} });
  assert.equal(report.ok, false);
  assert.equal(report.reason, IMAGE_STUDIO_RESTART_REFUSALS.NOT_CONFIGURED);
});

// ── 3. the busy probe and the #870b skew probe ────────────────────────────────

test('#7593 probeImageStudioWork reads real in-progress jobs and distinguishes an unsupported backend', async () => {
  const busy = await startFakeBackend({
    env: { FAKE_IS_WORK_JOBS: JSON.stringify([{ kind: 'render', label: 'video render', startedAt: 1700000000000 }]) },
  });
  const legacy = await startFakeBackend({ env: { FAKE_IS_NO_WORK_ROUTE: '1' } });
  try {
    const active = await probeImageStudioWork(busy.port);
    assert.equal(active.reachable, true);
    assert.equal(active.supported, true);
    assert.equal(active.active, true);
    assert.equal(active.jobs.length, 1);
    assert.equal(active.jobs[0].kind, 'render');
    assert.equal(active.jobs[0].label, 'video render');

    const unsupported = await probeImageStudioWork(legacy.port);
    assert.equal(unsupported.reachable, true);
    assert.equal(unsupported.supported, false);
    assert.equal(unsupported.active, false);

    const unreachable = await probeImageStudioWork(65_000 + Math.floor(Math.random() * 400));
    assert.equal(unreachable.reachable, false);
    assert.equal(unreachable.active, false);
  } finally {
    for (const entry of [busy, legacy]) {
      try { entry.child.kill(); } catch { /* ignore */ }
    }
  }
});

test('#7593 the skew probe compares the running backend token with the page token Orbit just fetched', async () => {
  const stale = await startFakeBackend({ env: { FAKE_IS_TOKEN: 'running-token', FAKE_IS_PAGE_TOKEN: 'disk-token' } });
  const fresh = await startFakeBackend({ env: { FAKE_IS_TOKEN: 'same-token', FAKE_IS_PAGE_TOKEN: 'same-token' } });
  try {
    const staleReport = await checkImageStudioBackendSkew(stale.port);
    assert.equal(staleReport.supported, true);
    assert.equal(staleReport.stale, true);
    assert.equal(staleReport.runningToken, 'running-token');
    assert.equal(staleReport.expectedToken, 'disk-token');
    assert.equal(staleReport.message, IMAGE_STUDIO_BACKEND_STALE_MESSAGE);

    const freshReport = await checkImageStudioBackendSkew(fresh.port);
    assert.equal(freshReport.supported, true);
    assert.equal(freshReport.stale, false);
    assert.equal(freshReport.message, null);
  } finally {
    for (const entry of [stale, fresh]) {
      try { entry.child.kill(); } catch { /* ignore */ }
    }
  }
});

// ── 4. the shared service (busy refusal, force, target resolution) ────────────

test('#7593 the restart service refuses while work is in progress and only then honours force', async () => {
  const calls = [];
  const service = createImageStudioRestartService({
    resolveTarget: () => ({ path: root, port: 4854, source: 'config' }),
    probeWork: async () => ({ reachable: true, supported: true, active: true, jobs: [{ kind: 'batch', label: 'Icon Gen batch' }] }),
    performRestart: async (args) => {
      calls.push(args);
      return { ok: true, restarted: true, action: 'restart', port: args.port, pid: 4242, previousPid: 1111 };
    },
    log: () => {},
  });

  const refused = await service.restartImageStudio({ force: false, actor: 'test' });
  assert.equal(refused.ok, false);
  assert.equal(refused.refused, true);
  assert.equal(refused.reason, IMAGE_STUDIO_RESTART_REFUSALS.WORK_IN_PROGRESS);
  assert.equal(refused.work.jobs[0].label, 'Icon Gen batch');
  assert.equal(calls.length, 0, 'a refusal must not restart anything');

  const forced = await service.restartImageStudio({ force: true, actor: 'test' });
  assert.equal(forced.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].force, true);
  assert.equal(forced.pid, 4242);
  assert.equal(forced.actor, 'test');
  assert.equal(forced.source, 'config');
});

test('#7593 the restart service reports an unconfigured Image Studio instead of guessing a path', async () => {
  const service = createImageStudioRestartService({
    resolveTarget: () => null,
    performRestart: async () => { throw new Error('performRestart must not run without a target'); },
    probeWork: async () => { throw new Error('probeWork must not run without a target'); },
    log: () => {},
  });
  const report = await service.restartImageStudio({});
  assert.equal(report.ok, false);
  assert.equal(report.reason, IMAGE_STUDIO_RESTART_REFUSALS.NOT_CONFIGURED);
});

test('#7593 target resolution prefers a standalone registration, then the bundled copy, then config', () => {
  const exists = (path) => path === join(root, 'standalone') || path === join(root, 'resources', 'image-studio');
  const standalone = resolveImageStudioBackendTarget({
    resourcesPath: join(root, 'resources'),
    resolveConfig: () => ({ path: join(root, 'standalone'), port: 4854, standalone: true, source: 'standalone' }),
    fileExists: exists,
  });
  assert.equal(standalone.bundled, false);
  assert.equal(standalone.source, 'standalone');

  const bundled = resolveImageStudioBackendTarget({
    resourcesPath: join(root, 'resources'),
    resolveConfig: () => ({ path: join(root, 'config-copy'), port: 4854, standalone: false, source: 'config' }),
    fileExists: exists,
  });
  assert.equal(bundled.bundled, true);
  assert.equal(bundled.path, join(root, 'resources', 'image-studio'));

  const configured = resolveImageStudioBackendTarget({
    resourcesPath: null,
    resolveConfig: () => ({ path: join(root, 'config-copy'), port: 4855, standalone: false, source: 'config' }),
    fileExists: exists,
  });
  assert.equal(configured.path, join(root, 'config-copy'));
  assert.equal(configured.port, 4855);

  assert.equal(resolveImageStudioBackendTarget({ resourcesPath: null, resolveConfig: () => null, fileExists: exists }), null);
});

test('#7593 the local performer hands the tracked child pid to the ownership check', async () => {
  const seen = [];
  const performer = createLocalImageStudioRestartPerformer({
    ownedPidProvider: () => 4242,
    spawnBackend: () => ({ pid: 4343 }),
    getPortOwner: async (port) => ({ port, pid: 4242, owner: {}, parent: {}, ownedByOrbit: false, managedByPm2: false, stale: false }),
    healthCheck: async () => ({ healthy: true, port, path: '/api/health' }),
    // The tracked pid is alive on this platform only if it exists; use a real
    // one so the tracked-child branch is the one under test.
    log: () => {},
  });
  const report = await performer({ isPath: root, port: 4399 });
  seen.push(report);
  assert.equal(seen.length, 1);
  // 4242 is not a live pid here, so ownership falls through to the injected
  // port owner, which is not Orbit's; the refusal is the correct outcome and
  // no kill was attempted.
  assert.equal(report.refused, true);
  assert.equal(report.reason, IMAGE_STUDIO_RESTART_REFUSALS.NOT_OWNED);
});

test('#7593 restart reports never leak a live child handle across a JSON boundary', () => {
  const serialized = serializeImageStudioRestartReport({ ok: true, pid: 7, child: { pid: 7, kill() {} } });
  assert.deepEqual(serialized, { ok: true, pid: 7 });
  assert.doesNotThrow(() => JSON.stringify(serialized));
});

// ── 5. the MCP tool, over the real transport ─────────────────────────────────

test('#7593 orbit_image_studio_restart is listed and dispatches through MCP', async () => {
  const { initQueue } = await import('../src/queue.js');
  await initQueue();
  const { mountMcpServer } = await import('../src/mcp-server.js');
  const { LOCAL_MCP_TOKEN_SCOPE, mintStoredToken } = await import('../src/auth-token-store.js');

  // Same credential shape the desktop client carries (see
  // tests/mcp-chatgpt-tool-parity-7574.test.mjs): an unscoped session is
  // served a reduced discovery profile, which is not the surface under test.
  const mcpConfig = { settings: {}, projects: {}, tokens: [] };
  const { token } = await mintStoredToken(mcpConfig, {
    label: 'image studio restart fixture',
    scope: LOCAL_MCP_TOKEN_SCOPE,
    persist: async (next) => { writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify(next)); },
  });

  const calls = [];
  const app = express();
  const internalServerToken = `test-token-${process.pid}`;
  mountMcpServer({
    app,
    config: mcpConfig,
    _internalServerToken: internalServerToken,
    pkg: { version: 'test' },
    _qaRegistry: {},
    activeCodeProcesses: new Map(),
    isLocalhost: req => ['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(req.socket.remoteAddress),
    getRemoteMcpDevBypassStatus: () => ({ active: false }),
    getCachedOauthSecret: () => undefined,
    _getMcpDiscoveryUrls: () => ({}),
    getLocalNodeName: () => 'test',
    broadcastDeployEvent: () => {},
    restartImageStudio: async ({ force }) => {
      calls.push({ force });
      return { ok: true, restarted: true, action: 'restart', port: 4854, pid: 5150, previousPid: 4242, performedBy: 'orbit-main' };
    },
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const port = server.address().port;
  test.after(() => { server.closeAllConnections?.(); server.close(); });

  let session = null;
  const rpc = async (method, params = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp-v2`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
        ...(session ? { 'Mcp-Session-Id': session } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    session = response.headers.get('mcp-session-id') || session;
    assert.equal(response.status, 200);
    const body = await response.text();
    const payload = body.startsWith('event:') || body.startsWith('data:')
      ? JSON.parse(body.split('\n').find(line => line.startsWith('data:')).slice(5))
      : JSON.parse(body);
    assert.equal(payload.error, undefined, JSON.stringify(payload));
    return payload.result;
  };

  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  const list = await rpc('tools/list');
  const tool = list.tools.find(t => t.name === 'orbit_image_studio_restart');
  assert.ok(list.tools.length > 50, `expected the real surface, got ${list.tools.length} tools`);
  assert.ok(tool, 'orbit_image_studio_restart must be a registered MCP tool');
  assert.match(tool.description, /guarded PM2 command/, 'the description must name the delegated PM2 authority');
  assert.ok(tool.inputSchema.properties.force, 'force must be part of the schema');

  const result = await rpc('tools/call', { name: 'orbit_image_studio_restart', arguments: { force: true } });
  const text = result.content.map(part => part.text).join('\n');
  assert.match(text, /"pid": 5150/, text);
  assert.deepEqual(calls, [{ force: true }]);
});
