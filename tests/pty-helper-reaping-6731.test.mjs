import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import test from 'node:test';

import { createPtyHelperRegistry, PTY_HELPER_KINDS } from '../src/pty-helper-registry.js';
import { reapOrphanPtyHelpers, reapOwnedPtyHelpers } from '../src/pty-helper-reaper.js';
import { PROCESS_IDENTITY_RESULTS } from '../src/process-identity-authority.js';
import { spawnProbePtyOffThread } from '../src/probe-pty-worker-client.js';
import { createAgentPtyBroker } from '../src/agent-pty-broker-client.js';

const OLD_ENOUGH = 10 * 60_000;

/**
 * Injected identity verifier. `world` maps pid -> { identity } for processes
 * that are actually running. A pid absent from `world` is DEAD; a pid present
 * with a DIFFERENT identity than expected is PID_REUSED; `unknown` pids always
 * answer UNKNOWN (probe unavailable).
 */
function makeVerifier(world, unknown = new Set()) {
  const calls = [];
  const verify = async ({ pid, expectedStartedAt }) => {
    calls.push({ pid, expectedStartedAt });
    if (unknown.has(pid)) return PROCESS_IDENTITY_RESULTS.UNKNOWN;
    const live = world.get(pid);
    if (!live) return PROCESS_IDENTITY_RESULTS.DEAD;
    if (!expectedStartedAt) return PROCESS_IDENTITY_RESULTS.UNKNOWN;
    return live.identity === expectedStartedAt
      ? PROCESS_IDENTITY_RESULTS.LIVE_SAME_PROCESS
      : PROCESS_IDENTITY_RESULTS.PID_REUSED;
  };
  verify.calls = calls;
  return verify;
}

function makeKiller() {
  const killed = [];
  const kill = async ({ record, reason }) => { killed.push({ pid: record.helperPid, reason }); return true; };
  kill.killed = killed;
  return kill;
}

// A probe helper that has served a payload, is old, and is identity-verified.
function seedProbeHelper(registry, { helperPid, helperIdentity, payloadPid, payloadIdentity, ownerKey = 'probe:a' }) {
  registry.record({
    helperPid, kind: PTY_HELPER_KINDS.PROBE_WORKER, ownerKey, label: 'agy-usage-persistent', reapWhenPayloadsGone: true,
  });
  registry.attachHelperIdentity(helperPid, helperIdentity);
  if (payloadPid) {
    registry.addPayload(helperPid, payloadPid);
    registry.attachPayloadIdentity(helperPid, payloadPid, payloadIdentity);
  }
  return registry.get(helperPid);
}

// ── bookkeeping ────────────────────────────────────────────────────────────

test('a spawn record captures the helper, its owner, and the payloads it serves', () => {
  let clock = 1_000;
  const registry = createPtyHelperRegistry({ now: () => clock });
  assert.equal(registry.size(), 0);

  const created = registry.record({
    helperPid: 700, kind: PTY_HELPER_KINDS.PROBE_WORKER, ownerKey: 'probe:one', label: 'codex-status-refresh', reapWhenPayloadsGone: true,
  });
  assert.equal(created.helperPid, 700);
  assert.equal(created.helperIdentity, null, 'identity is resolved after the fork, not at it');
  assert.equal(created.hadPayload, false);

  registry.attachHelperIdentity(700, '700:2026-08-27T00:00:00.000Z');
  registry.addPayload(700, 7001);
  registry.attachPayloadIdentity(700, 7001, '7001:2026-08-27T00:00:01.000Z');

  const record = registry.get(700);
  assert.equal(record.helperIdentity, '700:2026-08-27T00:00:00.000Z');
  assert.deepEqual(record.payloads, [{ pid: 7001, identity: '7001:2026-08-27T00:00:01.000Z' }]);
  assert.equal(record.hadPayload, true);

  // An observed payload exit clears the live set but remembers that it served one.
  registry.removePayload(700, 7001);
  assert.deepEqual(registry.get(700).payloads, []);
  assert.equal(registry.get(700).hadPayload, true);

  // An observed helper exit forgets the pid entirely — the reaper can never fire at it.
  assert.equal(registry.release(700).helperPid, 700);
  assert.equal(registry.get(700), null);
  assert.equal(registry.size(), 0);
});

test('a garbage record is refused rather than stored', () => {
  const registry = createPtyHelperRegistry();
  assert.equal(registry.record({ helperPid: 0, kind: 'x', ownerKey: 'y' }), null);
  assert.equal(registry.record({ helperPid: -3, kind: 'x', ownerKey: 'y' }), null);
  assert.equal(registry.record({ helperPid: 12, kind: '', ownerKey: 'y' }), null);
  assert.equal(registry.record({ helperPid: 12, kind: 'x', ownerKey: '' }), null);
  assert.equal(registry.size(), 0);
});

// ── teardown kills exactly its own ─────────────────────────────────────────

test('teardown kills exactly the helpers its own session recorded and nothing else', async () => {
  let clock = 0;
  const registry = createPtyHelperRegistry({ now: () => clock });
  seedProbeHelper(registry, { helperPid: 10, helperIdentity: '10:A', payloadPid: 101, payloadIdentity: '101:A', ownerKey: 'mine' });
  seedProbeHelper(registry, { helperPid: 11, helperIdentity: '11:A', payloadPid: 111, payloadIdentity: '111:A', ownerKey: 'mine' });
  seedProbeHelper(registry, { helperPid: 12, helperIdentity: '12:A', payloadPid: 121, payloadIdentity: '121:A', ownerKey: 'someone-else' });

  const world = new Map([[10, { identity: '10:A' }], [11, { identity: '11:A' }], [12, { identity: '12:A' }]]);
  const kill = makeKiller();
  const summary = await reapOwnedPtyHelpers({
    registry, ownerKey: 'mine', verifyIdentity: makeVerifier(world), killHelper: kill, reason: 'session-teardown',
  });

  assert.deepEqual(kill.killed.map(k => k.pid).sort(), [10, 11]);
  assert.equal(summary.killed.length, 2);
  // The sibling session's helper is untouched and still tracked.
  assert.ok(registry.get(12), 'another session\'s helper must survive this teardown');
  assert.equal(registry.get(10), null);
  assert.equal(registry.get(11), null);
});

test('teardown refuses a helper pid it cannot identify, and kills nothing', async () => {
  const registry = createPtyHelperRegistry();
  registry.record({ helperPid: 20, kind: PTY_HELPER_KINDS.PROBE_WORKER, ownerKey: 'mine', reapWhenPayloadsGone: true });
  // No attachHelperIdentity — the fork-time identity probe failed.
  const kill = makeKiller();
  const summary = await reapOwnedPtyHelpers({
    registry, ownerKey: 'mine', verifyIdentity: makeVerifier(new Map([[20, { identity: '20:A' }]])), killHelper: kill,
  });
  assert.deepEqual(kill.killed, []);
  assert.equal(summary.refused[0].refusedBecause, 'helper-identity-unknown');
});

test('teardown on an owner with no recorded helpers is a no-op', async () => {
  const registry = createPtyHelperRegistry();
  seedProbeHelper(registry, { helperPid: 30, helperIdentity: '30:A', payloadPid: 301, payloadIdentity: '301:A', ownerKey: 'other' });
  const kill = makeKiller();
  const verify = makeVerifier(new Map([[30, { identity: '30:A' }]]));
  const summary = await reapOwnedPtyHelpers({ registry, ownerKey: 'nobody', verifyIdentity: verify, killHelper: kill });
  assert.deepEqual(kill.killed, []);
  assert.deepEqual(summary.killed, []);
  assert.equal(registry.size(), 1);
});

// ── orphan detection ───────────────────────────────────────────────────────

test('the sweep is a no-op when the bookkeeping is empty — nothing probed, nothing killed', async () => {
  const registry = createPtyHelperRegistry();
  const kill = makeKiller();
  const verify = makeVerifier(new Map());
  const summary = await reapOrphanPtyHelpers({ registry, verifyIdentity: verify, killHelper: kill });
  assert.deepEqual(summary, { scanned: 0, killed: [], refused: [], dropped: [] });
  assert.equal(verify.calls.length, 0, 'an empty registry must not trigger a single identity probe');
  assert.deepEqual(kill.killed, []);
});

test('an orphaned probe helper whose payload is verifiably gone is reaped', async () => {
  let clock = 0;
  const registry = createPtyHelperRegistry({ now: () => clock });
  seedProbeHelper(registry, { helperPid: 40, helperIdentity: '40:A', payloadPid: 401, payloadIdentity: '401:A' });
  clock += OLD_ENOUGH;

  // The payload (agy.exe) is gone; the node helper and its console host are not.
  const world = new Map([[40, { identity: '40:A' }]]);
  const kill = makeKiller();
  const summary = await reapOrphanPtyHelpers({
    registry, verifyIdentity: makeVerifier(world), killHelper: kill, nowMs: clock,
  });
  assert.deepEqual(kill.killed.map(k => k.pid), [40]);
  assert.equal(summary.killed.length, 1);
  assert.equal(registry.size(), 0, 'a reaped helper is forgotten so it can never be killed twice');
});

test('a helper whose payload is still alive is NEVER killed', async () => {
  let clock = 0;
  const registry = createPtyHelperRegistry({ now: () => clock });
  seedProbeHelper(registry, { helperPid: 50, helperIdentity: '50:A', payloadPid: 501, payloadIdentity: '501:A' });
  clock += OLD_ENOUGH;

  const world = new Map([[50, { identity: '50:A' }], [501, { identity: '501:A' }]]);
  const kill = makeKiller();
  const summary = await reapOrphanPtyHelpers({ registry, verifyIdentity: makeVerifier(world), killHelper: kill, nowMs: clock });
  assert.deepEqual(kill.killed, []);
  assert.equal(summary.refused[0].refusedBecause, 'payload-still-live');
  assert.equal(summary.refused[0].livePayloadPid, 501);
  assert.equal(registry.size(), 1, 'a live session keeps its record for the next pass');
});

test('an UNKNOWN payload probe counts as alive and preserves the helper', async () => {
  let clock = 0;
  const registry = createPtyHelperRegistry({ now: () => clock });
  seedProbeHelper(registry, { helperPid: 55, helperIdentity: '55:A', payloadPid: 551, payloadIdentity: '551:A' });
  clock += OLD_ENOUGH;

  const kill = makeKiller();
  const summary = await reapOrphanPtyHelpers({
    registry,
    verifyIdentity: makeVerifier(new Map([[55, { identity: '55:A' }]]), new Set([551])),
    killHelper: kill,
    nowMs: clock,
  });
  assert.deepEqual(kill.killed, []);
  assert.equal(summary.refused[0].refusedBecause, 'payload-still-live');
});

test('PID REUSE refuses the kill: the pid now belongs to an innocent process', async () => {
  let clock = 0;
  const registry = createPtyHelperRegistry({ now: () => clock });
  seedProbeHelper(registry, { helperPid: 60, helperIdentity: '60:FORKED-AT-T0', payloadPid: 601, payloadIdentity: '601:A' });
  clock += OLD_ENOUGH;

  // pid 60 is alive, but it started later — the helper died and the OS handed the
  // number to something else entirely.
  const world = new Map([[60, { identity: '60:RECYCLED-AT-T9' }]]);
  const kill = makeKiller();
  const summary = await reapOrphanPtyHelpers({ registry, verifyIdentity: makeVerifier(world), killHelper: kill, nowMs: clock });

  assert.deepEqual(kill.killed, [], 'a reused pid must never be killed');
  assert.equal(summary.refused.length, 1);
  assert.equal(summary.refused[0].refusedBecause, 'pid-reused');
  assert.equal(registry.size(), 0, 'the stale record is forgotten rather than retried forever');
});

test('a helper that already exited is dropped without a kill', async () => {
  let clock = 0;
  const registry = createPtyHelperRegistry({ now: () => clock });
  seedProbeHelper(registry, { helperPid: 70, helperIdentity: '70:A', payloadPid: 701, payloadIdentity: '701:A' });
  clock += OLD_ENOUGH;

  const kill = makeKiller();
  const summary = await reapOrphanPtyHelpers({ registry, verifyIdentity: makeVerifier(new Map()), killHelper: kill, nowMs: clock });
  assert.deepEqual(kill.killed, []);
  assert.equal(summary.dropped[0].droppedBecause, 'already-exited');
  assert.equal(registry.size(), 0);
});

test('an UNKNOWN helper probe defers rather than guessing, and keeps the record', async () => {
  let clock = 0;
  const registry = createPtyHelperRegistry({ now: () => clock });
  seedProbeHelper(registry, { helperPid: 75, helperIdentity: '75:A', payloadPid: 751, payloadIdentity: '751:A' });
  clock += OLD_ENOUGH;

  const kill = makeKiller();
  const summary = await reapOrphanPtyHelpers({
    registry,
    verifyIdentity: makeVerifier(new Map([[75, { identity: '75:A' }]]), new Set([75])),
    killHelper: kill,
    nowMs: clock,
  });
  assert.deepEqual(kill.killed, []);
  assert.equal(summary.refused[0].refusedBecause, `identity-${PROCESS_IDENTITY_RESULTS.UNKNOWN}`);
  assert.equal(registry.size(), 1, 'an unreadable helper is retried on a later pass, not forgotten');
});

test('a young helper is never an orphan candidate, however empty its payload set', async () => {
  let clock = 0;
  const registry = createPtyHelperRegistry({ now: () => clock });
  seedProbeHelper(registry, { helperPid: 80, helperIdentity: '80:A', payloadPid: 801, payloadIdentity: '801:A' });
  clock += 5_000; // still inside the spawn window

  const kill = makeKiller();
  const verify = makeVerifier(new Map([[80, { identity: '80:A' }]]));
  const summary = await reapOrphanPtyHelpers({ registry, verifyIdentity: verify, killHelper: kill, nowMs: clock });
  assert.equal(summary.scanned, 0);
  assert.equal(verify.calls.length, 0);
  assert.deepEqual(kill.killed, []);
});

test('a helper with no recorded identity is never a candidate', async () => {
  let clock = 0;
  const registry = createPtyHelperRegistry({ now: () => clock });
  registry.record({ helperPid: 85, kind: PTY_HELPER_KINDS.PROBE_WORKER, ownerKey: 'o', reapWhenPayloadsGone: true });
  registry.addPayload(85, 851);
  clock += OLD_ENOUGH;
  const kill = makeKiller();
  const summary = await reapOrphanPtyHelpers({
    registry, verifyIdentity: makeVerifier(new Map([[85, { identity: '85:A' }]])), killHelper: kill, nowMs: clock,
  });
  assert.equal(summary.scanned, 0);
  assert.deepEqual(kill.killed, []);
});

test('an idle but CURRENT broker is not an orphan; a superseded one is', async () => {
  let clock = 0;
  const registry = createPtyHelperRegistry({ now: () => clock });
  registry.record({ helperPid: 90, kind: PTY_HELPER_KINDS.AGENT_BROKER, ownerKey: 'agent-pty-broker:gen1', reapWhenPayloadsGone: false });
  registry.attachHelperIdentity(90, '90:A');
  clock += OLD_ENOUGH;

  const world = new Map([[90, { identity: '90:A' }]]);
  const kill = makeKiller();
  let summary = await reapOrphanPtyHelpers({ registry, verifyIdentity: makeVerifier(world), killHelper: kill, nowMs: clock });
  assert.equal(summary.scanned, 0, 'the shared broker idles legitimately between agent sessions');
  assert.deepEqual(kill.killed, []);

  registry.supersede(90, 'broker-generation-replaced');
  summary = await reapOrphanPtyHelpers({ registry, verifyIdentity: makeVerifier(world), killHelper: kill, nowMs: clock });
  assert.deepEqual(kill.killed.map(k => k.pid), [90]);
});

test('a superseded broker still holding a live agent pty is kept, not killed', async () => {
  let clock = 0;
  const registry = createPtyHelperRegistry({ now: () => clock });
  registry.record({ helperPid: 95, kind: PTY_HELPER_KINDS.AGENT_BROKER, ownerKey: 'agent-pty-broker:gen1', reapWhenPayloadsGone: false });
  registry.attachHelperIdentity(95, '95:A');
  registry.addPayload(95, 951);
  registry.attachPayloadIdentity(95, 951, '951:A');
  registry.supersede(95, 'broker-shutdown-requested');
  clock += OLD_ENOUGH;

  const world = new Map([[95, { identity: '95:A' }], [951, { identity: '951:A' }]]);
  const kill = makeKiller();
  const summary = await reapOrphanPtyHelpers({ registry, verifyIdentity: makeVerifier(world), killHelper: kill, nowMs: clock });
  assert.deepEqual(kill.killed, [], 'the durable post-server-loss lease enforcer must outlive supersession');
  assert.equal(summary.refused[0].refusedBecause, 'payload-still-live');
});

test('each pass is bounded', async () => {
  let clock = 0;
  const registry = createPtyHelperRegistry({ now: () => clock });
  const world = new Map();
  for (let i = 0; i < 20; i += 1) {
    seedProbeHelper(registry, { helperPid: 200 + i, helperIdentity: `${200 + i}:A`, payloadPid: 9000 + i, payloadIdentity: `${9000 + i}:A`, ownerKey: `probe:${i}` });
    world.set(200 + i, { identity: `${200 + i}:A` });
  }
  clock += OLD_ENOUGH;
  const kill = makeKiller();
  const summary = await reapOrphanPtyHelpers({ registry, verifyIdentity: makeVerifier(world), killHelper: kill, nowMs: clock, limit: 3 });
  assert.equal(summary.scanned, 3);
  assert.equal(kill.killed.length, 3);
  assert.equal(registry.size(), 17);
});

// ── client wiring ──────────────────────────────────────────────────────────

class FakeWorker extends EventEmitter {
  constructor(pid, onSend = null) {
    super();
    this.connected = true;
    this.pid = pid;
    this.stderr = new EventEmitter();
    this.messages = [];
    this.killed = false;
    this.onSend = onSend;
  }

  send(message, callback) {
    this.messages.push(message);
    this.onSend?.(message, this);
    callback?.(null);
  }

  kill() { this.killed = true; this.connected = false; }
  disconnect() { this.connected = false; }
  unref() {}
}

test('the probe client records its worker at fork and forgets it on the worker exit', async () => {
  const registry = createPtyHelperRegistry();
  const worker = new FakeWorker(4321, (message, target) => {
    if (message.type !== 'spawn') return;
    queueMicrotask(() => target.emit('message', { type: 'spawned', pid: 9876 }));
  });
  const proxy = await spawnProbePtyOffThread(
    { command: 'fake-agent', args: [], env: {} },
    {
      spawnWorker: () => worker,
      workerPath: 'fake.js',
      timeoutMs: 200,
      helperRegistry: registry,
      resolveHelperIdentity: async pid => `${pid}:IDENT`,
      ownerKey: 'probe:test',
      label: 'agy-usage-persistent',
    },
  );
  assert.equal(proxy.pid, 9876);
  // Identity resolution is DEFERRED off the spawn path (the platform inspector is
  // expensive and must not land inside a PTY spawn), so wait past that delay.
  await new Promise(resolve => setTimeout(resolve, 400));

  const record = registry.get(4321);
  assert.ok(record, 'the helper Orbit forked must be in the bookkeeping');
  assert.equal(record.kind, PTY_HELPER_KINDS.PROBE_WORKER);
  assert.equal(record.label, 'agy-usage-persistent');
  assert.equal(record.reapWhenPayloadsGone, true);
  assert.equal(record.helperIdentity, '4321:IDENT');
  assert.deepEqual(record.payloads, [{ pid: 9876, identity: '9876:IDENT' }]);

  // The payload dies but the worker does not follow it out: this is the leak.
  worker.emit('message', { type: 'exit', exitCode: 0, signal: 0 });
  const stranded = registry.get(4321);
  assert.deepEqual(stranded.payloads, [], 'the dead payload leaves the live set');
  assert.equal(stranded.superseded, true, 'the stranded helper is retired for the sweep');

  // ...and once the worker really does exit, the record goes away entirely.
  worker.emit('exit', 0, null);
  assert.equal(registry.get(4321), null);
  assert.equal(registry.size(), 0);
});

test('a wedged probe worker is retired before the kill that may not take', async () => {
  const registry = createPtyHelperRegistry();
  const worker = new FakeWorker(555);
  await assert.rejects(
    spawnProbePtyOffThread(
      { command: 'wedged', args: [], env: {} },
      {
        spawnWorker: () => worker,
        workerPath: 'fake.js',
        timeoutMs: 10,
        helperRegistry: registry,
        resolveHelperIdentity: async pid => `${pid}:IDENT`,
      },
    ),
    error => error?.code === 'PROBE_PTY_WORKER_TIMEOUT',
  );
  assert.equal(worker.killed, true);
  assert.equal(registry.get(555)?.superseded, true);
});

test('the broker client supersedes the generation it abandons before forking a replacement', async () => {
  const registry = createPtyHelperRegistry();
  const workers = [new FakeWorker(1001), new FakeWorker(1002)];
  let index = 0;
  const broker = createAgentPtyBroker({
    spawnWorker: () => workers[index++],
    workerPath: 'fake.js',
    spawnTimeoutMs: 50,
    helperRegistry: registry,
    resolveHelperIdentity: async pid => `${pid}:IDENT`,
  });

  // Broker bookkeeping is queued and replayed on a deferred timer so that nothing
  // about reaping lands inside a PTY spawn; every assertion below waits past it.
  // The fake worker never answers, so each spawn rejects on its own timeout;
  // claim the rejection immediately so it is never an unhandled one.
  const first = assert.rejects(broker.spawn({ command: 'agent' }));
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(registry.get(1001)?.kind, PTY_HELPER_KINDS.AGENT_BROKER);
  assert.equal(registry.get(1001)?.reapWhenPayloadsGone, false, 'the shared broker is not reapable merely for idling');
  assert.equal(registry.get(1001)?.superseded, false);
  await first;

  // The broker loses IPC but the DETACHED process keeps running.
  workers[0].connected = false;
  const second = assert.rejects(broker.spawn({ command: 'agent' }));
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(registry.get(1001)?.superseded, true, 'the abandoned detached broker must be retired, not forgotten');
  assert.equal(registry.get(1002)?.superseded, false);
  await second;

  // An explicit shutdown retires the current generation too: after disconnect the
  // broker child can no longer be asked to leave.
  broker.shutdown();
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(registry.get(1002)?.superseded, true);
});
