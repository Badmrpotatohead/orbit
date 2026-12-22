import test from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';

import { createProjectSlotCapacityAuthority } from '../src/project-slot-capacity-authority.js';

function fastDb() {
  return {
    prepare() {
      return { get: () => ({ row_count: 0, max_updated_at: '' }) };
    },
  };
}

test('slot-capacity projection from a runtime snapshot stays under the route budget', async () => {
  const authority = createProjectSlotCapacityAuthority({
    readRevision: () => 'runtime-snapshot-revision',
    loadProjection: async (_db, { slug, inspectProcess }) => ({
      project: slug,
      source: 'in-memory-runtime-snapshot',
      processCheck: await inspectProcess?.(4211),
      slots: [],
    }),
  });
  const started = performance.now();
  const result = await authority.get({
    db: fastDb(),
    slug: 'capacity-fixture',
    inspectProcess: async () => 'LIVE_SAME_PROCESS',
  });
  const elapsed = performance.now() - started;

  assert.equal(result.value.source, 'in-memory-runtime-snapshot');
  assert.equal(result.value.processCheck, 'LIVE_SAME_PROCESS');
  assert.ok(elapsed < 50, `runtime snapshot took ${elapsed}ms`);
});
