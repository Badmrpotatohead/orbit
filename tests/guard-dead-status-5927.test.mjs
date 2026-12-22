import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('..', import.meta.url);
const read = (path) => readFile(new URL(path, root), 'utf8');

test('PROMPT #5927 keeps a destructive-guard refusal distinct and retryable', async () => {
  const [server, queue, route, pipeline, contract, finalization] = await Promise.all([
    read('src/server.js'), read('src/queue.js'), read('src/routes/queue.js'),
    read('src/modules/pipeline.js'), read('src/modules/pipeline-item-contract.js'),
    read('src/queue-finalization.js'),
  ]);

  assert.match(server, /queueMarkLaunchFailed\(row\.id, _guardRefusal, \{ status: 'guard_dead' \}\)/);
  assert.match(queue, /retryableSetupFailure = \['failed_setup', 'launch_failed', 'guard_dead'\]/);
  assert.match(route, /entry\.status !== 'guard_dead'/);
  assert.match(route, /row\.status !== 'guard_dead'/);
  assert.match(contract, /'guard_dead'/);
  assert.match(finalization, /rawStatus === 'guard_dead'/);
  assert.match(finalization, /DESTRUCTIVE_GUARD_UNAVAILABLE/);
  assert.match(pipeline, /guard_dead: 'Blocked — Safety Guard Unavailable'/);
  assert.match(pipeline, /status === 'guard_dead'.*rpPipelineRetryFailedPrompt/s);
  assert.match(pipeline, /item\.status === 'guard_dead' \? 'Launch blocked — safety guard unavailable\.'/);
  assert.match(pipeline, /superseded: 'Completed elsewhere'/);
});
