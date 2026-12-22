import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { CompletionProjectionDeltaController } from '../src/completion-projection-incremental.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const serverSource = readFileSync(path.join(root, 'src', 'server.js'), 'utf8');

test('active completion projection delta runtime is pressure-governed after durable invalidation', () => {
  assert.match(serverSource, /createBackgroundWorkPressureGovernor/);
  const runtimeStart = serverSource.indexOf('const _projectionDeltaRuntime = createCompletionProjectionDeltaRuntime({');
  const runtimeEnd = serverSource.indexOf('\n  });', runtimeStart);
  const runtimeWiring = serverSource.slice(runtimeStart, runtimeEnd);
  assert.match(runtimeWiring, /admitBackgroundWork:/);
  assert.match(runtimeWiring, /kind:\s*'completion-projection-delta'/);
  assert.match(runtimeWiring, /lane:\s*'background'/);
  assert.match(runtimeWiring, /workId:\s*'projection-delta'/);
});

test('pressure deferral retains and coalesces the active projection batch until admission', async () => {
  const batches = [];
  const deferrals = [];
  let decisions = 0;
  const controller = new CompletionProjectionDeltaController({
    coalesceDelayMs: 0,
    admit: () => {
      decisions += 1;
      return decisions < 3
        ? { run: false, retryAfterMs: 1, pressureReason: 'event-loop', waitedMs: decisions }
        : { run: true };
    },
    onDeferred: decision => deferrals.push(decision),
    derive: async batch => {
      batches.push(batch);
      return { rows: [] };
    },
    currentInputHash: async () => null,
    apply: async () => {},
  });

  controller.invalidate({
    project: 'orbit',
    rowIds: [7],
    mutationId: 'queue:one',
    causalId: 'queue:one',
    causalStartedAtMs: 123,
    reason: 'queue-row-mutation',
  });
  controller.invalidate({ project: 'orbit', rowIds: [8], causalId: 'queue:two', reason: 'queue-row-mutation' });
  await controller.whenIdle();

  assert.equal(decisions, 3);
  assert.equal(deferrals.length, 2);
  assert.equal(batches.length, 1);
  assert.deepEqual(batches[0].rowIds, [7, 8]);
  assert.deepEqual(batches[0].causalIds, ['queue:one', 'queue:two']);
  assert.equal(batches[0].mutationId, 'queue:one');
  assert.equal(batches[0].causalStartedAtMs, 123);
});

test('pressure diagnostics expose bounded background state without the full ledger', () => {
  assert.match(serverSource, /backgroundWork:\s*\{/);
  assert.match(serverSource, /recentDecisions:\s*background\.recentDecisions\.slice\(-8\)/);
  assert.doesNotMatch(serverSource, /backgroundWork:\s*background\s*[,}]/);
});
