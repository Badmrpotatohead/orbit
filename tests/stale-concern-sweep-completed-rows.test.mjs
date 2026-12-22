import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const serverSource = fs.readFileSync(path.join(root, 'src/server.js'), 'utf8');
const queueSource = fs.readFileSync(path.join(root, 'src/queue.js'), 'utf8');

function fnBody(source, name) {
  const start = source.indexOf(`function ${name}`);
  assert.ok(start > -1, `${name} must exist`);
  return source.slice(start, start + 1400);
}

test('the stale-concern sweep and clearer use narrow concern projections', () => {
  // _recordProjectOperatorConcern writes concerns onto PENDING rows. Those rows
  // later complete. getQueue()'s SQL allowlist has never included 'completed', so
  // a sweep built on getQueue() goes blind the moment the row it annotated
  // finishes — and the concern becomes permanent. Observed 2026-08-16 with 17
  // concerns stranded on completed rows, and earlier as a stale-stash card that
  // outlived its stash and survived every restart.
  const getQueue = fnBody(queueSource, 'getQueue()');
  assert.ok(
    !/'completed'/.test(getQueue),
    "getQueue() still excludes 'completed' — if this ever changes, re-evaluate the sweep",
  );

  const sweep = fnBody(serverSource, '_sweepResolvedStaleStashConcerns');
  assert.ok(
    !/for \(const row of getQueue\(\)\)/.test(sweep),
    'the sweep must not iterate getQueue(): it cannot see the completed rows that carry concerns',
  );
  assert.match(
    sweep,
    /queueGetStaleStashConcernRows\(/,
    'the sweep must use the bounded stale-stash concern projection',
  );

  const clearer = fnBody(serverSource, '_clearProjectOperatorConcerns');
  assert.doesNotMatch(clearer, /getQueueAll\(/, 'the clearer must never materialize full project history');
  assert.match(
    clearer,
    /queueScanProjectOperatorConcernRows\(/,
    'the clearer must scan one bounded row-id window for the requested concern',
  );
  assert.match(clearer, /_operatorConcernClearCursors\.get\(/, 'the next poll must resume from the prior window');
  assert.match(clearer, /_operatorConcernClearCursors\.set\(/, 'an incomplete window sweep must persist its cursor');
  assert.doesNotMatch(clearer, /while\s*\(/, 'one maintenance invocation must not loop through queue history');
});
