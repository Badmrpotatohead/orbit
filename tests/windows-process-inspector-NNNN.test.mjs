import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { PassThrough, Writable } from 'node:stream';
import test from 'node:test';

import { WindowsProcessInspectorClient, createWindowsProcessInspectorTransport } from '../src/windows-process-inspector-client.js';
import { inspectWindowsProcessInventory, loadWindowsProcessInspector, _resetWindowsProcessInspectorDispatchForTests } from '../src/windows-process-inspector-dispatch.js';
import { registerLiveProcessHandle, setProcessInspectionInvalidator, _resetProcessIdentityCacheForTests } from '../src/process-identity-authority.js';

// Inspector request deadlines are intentionally unref'd in production. Keep
// this focused suite alive long enough to observe those deadlines under Node's
// test runner, then release the handle before it exits.
const testKeepAlive = setInterval(() => {}, 1_000);
test.after(() => clearInterval(testKeepAlive));

test('production helper creation is isolated from the request-serving thread', () => {
  const clientSource = readFileSync(new URL('../src/windows-process-inspector-client.js', import.meta.url), 'utf8');
  const workerSource = readFileSync(new URL('../src/windows-process-inspector-transport-worker.js', import.meta.url), 'utf8');
  assert.match(clientSource, /this\.spawnImpl === spawn\s*\? this\.transportFactory\(this\.helperPath\)/);
  assert.doesNotMatch(clientSource, /spawn\('powershell\.exe'/);
  assert.match(workerSource, /child = spawn\('powershell\.exe'/);
  assert.match(workerSource, /PRIORITY_NORMAL/);
});

test('transport starts when the host inherited --max-old-space-size', async () => {
  let receivedExecArgv = null;
  class WorkerThatRejectsInheritedHeapFlags extends EventEmitter {
    constructor(_url, options) {
      super();
      receivedExecArgv = options.execArgv;
      if (options.execArgv.some(value => String(value).startsWith('--max-old-space-size'))) {
        const error = new Error('invalid worker execArgv');
        error.code = 'ERR_WORKER_INVALID_EXEC_ARGV';
        throw error;
      }
    }

    postMessage() {}
  }
  const execArgvDescriptor = Object.getOwnPropertyDescriptor(process, 'execArgv');
  Object.defineProperty(process, 'execArgv', {
    configurable: true,
    writable: true,
    value: ['--max-old-space-size=4096', '--inspect=127.0.0.1:9230'],
  });
  try {
    const transport = createWindowsProcessInspectorTransport('C:/helper.ps1', {
      WorkerImpl: WorkerThatRejectsInheritedHeapFlags,
    });
    assert.deepEqual(receivedExecArgv, []);
    transport.kill();
  } finally {
    Object.defineProperty(process, 'execArgv', execArgvDescriptor);
  }
});

test('failed Windows inspection is not reported as an empty inventory', async () => {
  const failure = new Error('transport unavailable');
  failure.code = 'ERR_WORKER_INVALID_EXEC_ARGV';
  const inventory = await inspectWindowsProcessInventory([901], {
    platform: 'win32',
    inspect: async () => { throw failure; },
  });
  assert.equal(inventory.status, 'failed');
  assert.equal(inventory.processes.size, 0);
  assert.equal(inventory.error, failure);
});

function fakeHelper(onRequest = () => {}) {
  const child = new EventEmitter();
  child.pid = Math.floor(Math.random() * 10_000) + 1000;
  child.exitCode = null;
  child.killed = false;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  let input = '';
  child.stdin = new Writable({
    write(chunk, _encoding, callback) {
      input += String(chunk);
      let newline;
      while ((newline = input.indexOf('\n')) >= 0) {
        const request = JSON.parse(input.slice(0, newline));
        input = input.slice(newline + 1);
        onRequest(request, child);
      }
      callback();
    },
  });
  child.respond = (request, result, overrides = {}) => child.stdout.write(`${JSON.stringify({
    requestId: request.requestId, generationId: request.generationId, ok: true, result, ...overrides,
  })}\n`);
  child.kill = () => { child.killed = true; child.exitCode = 1; child.emit('exit', 1); child.emit('close', 1); };
  return child;
}

test('concurrent framed queries remain correlated when responses arrive out of order', async () => {
  const requests = [];
  const helper = fakeHelper((request, child) => {
    requests.push(request);
    if (requests.length === 2) {
      child.respond(requests[1], { pid: requests[1].arguments.pid, startedAt: 'second' });
      child.respond(requests[0], { pid: requests[0].arguments.pid, startedAt: 'first' });
    }
  });
  const client = new WindowsProcessInspectorClient({ platform: 'win32', spawnImpl: () => helper, reaper: async () => {}, idleTimeoutMs: 60_000 });
  const [first, second] = await Promise.all([client.getProcessIdentity(101, { cache: false }), client.getProcessIdentity(202, { cache: false })]);
  assert.equal(first.pid, 101);
  assert.equal(second.pid, 202);
  assert.equal(requests[0].generationId, requests[1].generationId);
  await client.shutdown();
});

test('hung helper rejects all outstanding work and restarts lazily without replay', async () => {
  const helpers = [];
  const client = new WindowsProcessInspectorClient({
    platform: 'win32', requestTimeoutMs: 15, idleTimeoutMs: 60_000, reaper: async child => { child.killed = true; },
    spawnImpl: () => {
      const generation = helpers.length;
      const helper = fakeHelper((request, child) => { if (generation === 1) child.respond(request, { pid: request.arguments.pid, startedAt: 'fresh' }); });
      helpers.push(helper);
      return helper;
    },
  });
  await assert.rejects(client.getProcessIdentity(303, { cache: false }), { code: 'INSPECTOR_REQUEST_TIMEOUT' });
  assert.equal(helpers.length, 1);
  const result = await client.getProcessIdentity(303, { cache: false });
  assert.equal(result.startedAt, 'fresh');
  assert.equal(helpers.length, 2);
  assert.equal(client.snapshotMetrics().helperRestarts, 1);
  await client.shutdown();
});

test('old-generation and oversized responses cannot desynchronize the new helper', async () => {
  const helpers = [];
  const client = new WindowsProcessInspectorClient({ platform: 'win32', requestTimeoutMs: 30, maxResponseBytes: 180, idleTimeoutMs: 60_000, reaper: async () => {}, spawnImpl: () => {
    const helper = fakeHelper((request, child) => {
      if (helpers.length === 1) child.stdout.write('x'.repeat(181));
      else child.respond(request, { pid: request.arguments.pid, startedAt: 'ok' });
    });
    helpers.push(helper);
    return helper;
  } });
  await assert.rejects(client.getProcessIdentity(404, { cache: false }), { code: 'INSPECTOR_RESPONSE_TOO_LARGE' });
  const result = await client.getProcessIdentity(405, { cache: false });
  assert.equal(result.pid, 405);
  helpers[0].stdout.write(`${JSON.stringify({ requestId: 'old', generationId: 'old', ok: true, result: [] })}\n`);
  assert.ok(client.snapshotMetrics().staleGenerationResponses >= 1);
  await client.shutdown();
});

test('cache invalidation, platform dispatch, and live/dead TTL direction are explicit', async () => {
  let requests = 0;
  let now = 0;
  const helper = fakeHelper((request, child) => { requests += 1; child.respond(request, request.arguments.pid === 999 ? null : { pid: request.arguments.pid, startedAt: 'live' }); });
  const client = new WindowsProcessInspectorClient({ platform: 'win32', spawnImpl: () => helper, reaper: async () => {}, now: () => now, idleTimeoutMs: 60_000 });
  await client.getProcessIdentity(10); await client.getProcessIdentity(10);
  assert.equal(requests, 1);
  now = 101; await client.getProcessIdentity(10);
  assert.equal(requests, 2, 'live cache expires quickly');
  await client.getProcessIdentity(999); now = 1_000; await client.getProcessIdentity(999);
  assert.equal(requests, 3, 'dead cache remains valid longer');
  client.invalidatePid(10); await client.getProcessIdentity(10);
  assert.equal(requests, 4);
  await client.shutdown();

  _resetWindowsProcessInspectorDispatchForTests();
  let loads = 0;
  assert.equal(await loadWindowsProcessInspector({ platform: 'linux', loader: async () => { loads += 1; return {}; } }), null);
  assert.equal(loads, 0, 'POSIX never loads PowerShell support');
});

test('child exit and registration-token replacement eagerly invalidate process inspection', () => {
  _resetProcessIdentityCacheForTests();
  const invalidations = [];
  setProcessInspectionInvalidator((pid, reason) => invalidations.push({ pid, reason }));
  const first = new EventEmitter();
  first.exitCode = null; first.signalCode = null; first.killed = false;
  const second = new EventEmitter();
  second.exitCode = null; second.signalCode = null; second.killed = false;
  registerLiveProcessHandle({ pid: 8181, registrationToken: 'one', child: first });
  registerLiveProcessHandle({ pid: 8181, registrationToken: 'two', child: second });
  first.emit('exit', 0);
  second.emit('close', 0);
  assert.ok(invalidations.some(item => item.reason === 'registration-token-replaced'));
  assert.ok(invalidations.some(item => item.reason === 'child-exit'));
  assert.ok(invalidations.some(item => item.reason === 'child-close'));
  setProcessInspectionInvalidator(null);
});
