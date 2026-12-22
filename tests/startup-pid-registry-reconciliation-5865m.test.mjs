import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createAdoptedRunnerExitPoller,
  planStartupPidRegistryReconciliation,
  reconcileStartupPidRegistry,
  removeStartupPidRegistryEntryIfExact,
} from '../src/startup-pid-registry-reconciliation.js';

function fixture(status = 'completed') {
  const queueRow = { id: 91, project: 'orbit', status };
  const registryEntry = { pid: 4242, queueId: 91, slug: 'orbit', startedAt: 20_000 };
  const processRow = {
    id: 17,
    queue_row_id: 91,
    session_id: 'orbit--q91',
    project: 'orbit',
    runner: 'codex',
    pid: 4242,
    started_at_ms: 20_000,
    os_start_identity: '4242:current',
    exited_at: null,
    exit_code: null,
    exit_signal: null,
    reaped_at: null,
  };
  return {
    sessionId: 'orbit--q91',
    registryEntry,
    queueRow,
    processRows: [processRow],
    processRow,
  };
}

test('alive queue-owned running and awaiting-input entries are exactly probed and adopted', () => {
  for (const status of ['running', 'awaiting_input']) {
    const value = fixture(status);
    const probe = planStartupPidRegistryReconciliation(value);
    assert.equal(probe.action, 'probe');
    const plan = planStartupPidRegistryReconciliation({
      ...value,
      processComparison: { verdict: 'alive', signal: 'pid-identity' },
    });
    assert.equal(plan.action, 'adopt');
    assert.equal(plan.reason, 'active-row-exact-process-alive');
  }
});

test('an exact dead child remains dead-row recovery evidence', () => {
  const value = fixture('running');
  const plan = planStartupPidRegistryReconciliation({
    ...value,
    processComparison: { verdict: 'ended', reason: 'pid-absent' },
  });
  assert.equal(plan.action, 'dead');
  assert.equal(plan.reason, 'pid-absent');
});

test('unknown, unbound, and wrong-identity entries remain registered', () => {
  const unknown = fixture();
  assert.equal(planStartupPidRegistryReconciliation({
    ...unknown,
    processComparison: { verdict: 'unknown', reason: 'probe-timeout' },
  }).action, 'retain');

  const unbound = fixture();
  unbound.queueRow = null;
  assert.equal(planStartupPidRegistryReconciliation(unbound).reason, 'queue-row-unbound');

  const wrongIdentity = fixture();
  wrongIdentity.processRow.os_start_identity = null;
  assert.equal(
    planStartupPidRegistryReconciliation(wrongIdentity).reason,
    'process-registry-unbound',
  );
});

test('only an exact terminal-row process may be probed and terminated', () => {
  const value = fixture();
  const probe = planStartupPidRegistryReconciliation(value);
  assert.equal(probe.action, 'probe');
  assert.equal(probe.processRow, value.processRow);

  const alive = planStartupPidRegistryReconciliation({
    ...value,
    processComparison: { verdict: 'alive', signal: 'pid-identity' },
  });
  assert.equal(alive.action, 'terminate');
  assert.equal(alive.processRow, value.processRow);
});

test('durable or exact OS death removes only the matching terminal registry entry', () => {
  const durable = fixture();
  durable.processRow.exited_at = 'recorded';
  assert.equal(planStartupPidRegistryReconciliation(durable).action, 'remove');

  const ended = fixture();
  assert.equal(planStartupPidRegistryReconciliation({
    ...ended,
    processComparison: { verdict: 'ended', reason: 'pid-absent' },
  }).action, 'remove');

  const wrongPid = fixture();
  wrongPid.processRow.pid = 9999;
  assert.equal(planStartupPidRegistryReconciliation(wrongPid).action, 'retain');
});

test('registry compare-and-delete preserves replacements and concurrent additions', () => {
  const expectedEntry = { pid: 4242, queueId: 91, slug: 'orbit', startedAt: 20_000 };
  let registry = {
    'orbit--q91': { ...expectedEntry },
  };
  let writes = 0;
  registry['orbit--q91'] = {
    pid: 5252,
    queueId: 92,
    slug: 'orbit',
    startedAt: 30_000,
  };
  const replaced = removeStartupPidRegistryEntryIfExact({
    sessionId: 'orbit--q91',
    expectedEntry,
    readRegistry: () => structuredClone(registry),
    writeRegistry: next => { writes++; registry = next; },
  });
  assert.equal(replaced.removed, false);
  assert.equal(replaced.reason, 'registry-entry-changed');
  assert.equal(writes, 0);
  assert.equal(registry['orbit--q91'].pid, 5252);

  registry = {
    'orbit--q91': { ...expectedEntry },
    'orbit--q-new': {
      pid: 6262,
      queueId: 93,
      slug: 'orbit',
      startedAt: 40_000,
    },
  };
  const removed = removeStartupPidRegistryEntryIfExact({
    sessionId: 'orbit--q91',
    expectedEntry,
    readRegistry: () => structuredClone(registry),
    writeRegistry: next => { writes++; registry = next; },
  });
  assert.equal(removed.removed, true);
  assert.equal(registry['orbit--q91'], undefined);
  assert.equal(registry['orbit--q-new'].pid, 6262);
});

test('unclean startup reconciliation publishes one reusable live-runner adoption snapshot', async () => {
  const value = fixture('running');
  const db = {
    prepare(sql) {
      if (sql.includes('FROM prompts')) return { get: () => value.queueRow };
      if (sql.includes('FROM agent_cli_processes')) return { all: () => value.processRows };
      throw new Error(`unexpected SQL: ${sql}`);
    },
  };
  const result = await reconcileStartupPidRegistry({
    db,
    registry: { [value.sessionId]: value.registryEntry },
    compareProcess: async (pid, identity) => {
      assert.equal(pid, value.processRow.pid);
      assert.equal(identity, value.processRow.os_start_identity);
      return { verdict: 'alive', signal: 'pid-identity' };
    },
  });
  assert.equal(result.adopted.length, 1);
  assert.equal(result.protected.length, 1);
  assert.equal(result.dead.length, 0);
  assert.equal(result.adopted[0].queueRowId, value.queueRow.id);
});

test('active registry ownership that the exact probe cannot bind remains protected, never terminalized', async () => {
  const value = fixture('running');
  value.processRow.os_start_identity = null;
  const db = {
    prepare(sql) {
      if (sql.includes('FROM prompts')) return { get: () => value.queueRow };
      if (sql.includes('FROM agent_cli_processes')) return { all: () => value.processRows };
      throw new Error(`unexpected SQL: ${sql}`);
    },
  };
  const result = await reconcileStartupPidRegistry({
    db,
    registry: { [value.sessionId]: value.registryEntry },
    compareProcess: async () => { throw new Error('an unbound identity must not be probed'); },
  });
  assert.equal(result.adopted.length, 0);
  assert.equal(result.dead.length, 0);
  assert.equal(result.protected.length, 1);
  assert.equal(result.protected[0].reason, 'process-registry-unbound');
});

test('an adopted runner that exits later is handed to the normal evidence finalizer', async () => {
  const value = fixture('running');
  const adoption = {
    queueRowId: value.queueRow.id,
    pid: value.processRow.pid,
    sessionId: value.sessionId,
    processRow: value.processRow,
  };
  let verdict = 'alive';
  const finalized = [];
  const poller = createAdoptedRunnerExitPoller({
    adoptions: [adoption],
    compareProcess: async () => ({ verdict }),
    onExit: async (item, comparison) => {
      finalized.push({ item, comparison });
      return true;
    },
  });

  const first = await poller.pollOnce();
  assert.deepEqual(first, { finalized: [], remaining: 1 });
  verdict = 'ended';
  const second = await poller.pollOnce();
  assert.deepEqual(second, { finalized: [value.queueRow.id], remaining: 0 });
  assert.equal(finalized.length, 1);
  assert.equal(finalized[0].item.sessionId, value.sessionId);
  assert.equal(finalized[0].comparison.verdict, 'ended');
});
