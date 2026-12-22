import test from 'node:test';
import assert from 'node:assert/strict';
import {
  inspectFinalizationTrace,
  recordFinalizationTrace,
  summarizeFinalizationTrace,
} from '../src/finalization-trace.js';

test('finalization trace uses one grep-friendly prefix and ordered summary', () => {
  const lines = [];
  const log = line => lines.push(line);
  recordFinalizationTrace({ rowId: 5549, event: 'finalizer-enter', detail: 'normal exit', path: 'normal-exit', log });
  recordFinalizationTrace({ rowId: 5549, event: 'commit-detection', detail: 'madeCommit=true source=agent', path: 'commit-detected(agent)', log });
  recordFinalizationTrace({ rowId: 5549, event: 'publish', detail: 'reached=true', path: 'publish-reached', log });
  assert.equal(summarizeFinalizationTrace({ rowId: 5549, verdict: 'SHIPPED', detail: 'terminal writer', log }), true);
  assert.equal(summarizeFinalizationTrace({ rowId: 5549, verdict: 'PARTIAL', detail: 'racing writer', log }), false);

  assert.equal(lines.length, 4);
  assert.ok(lines.every(line => line.startsWith('[finalize-trace] q5549 ')));
  assert.equal(lines.at(-1), '[finalize-trace] q5549 path=normal-exit > commit-detected(agent) > publish-reached > verdict=SHIPPED detail=terminal writer');
  assert.deepEqual(inspectFinalizationTrace(5549), {
    path: ['normal-exit', 'commit-detected(agent)', 'publish-reached', 'verdict=SHIPPED'],
    summarized: true,
  });
});

test('finalization trace flattens multiline reasons without changing control flow', () => {
  const lines = [];
  const result = recordFinalizationTrace({
    rowId: 5550,
    event: 'early-return',
    detail: 'first line\nsecond line',
    path: 'return(report-recovery)',
    log: line => lines.push(line),
  });
  assert.equal(result, true);
  assert.equal(lines[0], '[finalize-trace] q5550 event=early-return detail=first line second line');
});

