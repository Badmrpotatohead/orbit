// Run: node --test --test-force-exit tests/cleared-row-is-not-an-error.test.mjs
//
// Clear All Failed reported success and the rows stayed red.
//
// Clearing preserves the original verdict on purpose — _clearFailedWhere stamps
// cleared_at and appends a verdict-history row rather than rewriting the verdict.
// pipeline-error-authority read finalState only, so that retained verdict kept
// resolving to FAILED and the row stayed in the Errors tab and the red badge.
// Measured on the live install: 19 of 21 remaining "errors" were rows that had
// just been cleared.
//
// queue.js's isCountableQueueError has always said a cleared row is not an open
// error ("if (row.cleared_at) return false"). This asserts the client-facing
// projection agrees, and that the marker it needs actually ships in /queue/all.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { projectPipelineOutcome } from '../src/pipeline-error-authority.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const resolved = (o) => o.kind === 'resolved' && o.actionAvailable === false;
const actionable = (o) => o.kind === 'actionable_failure' && o.actionAvailable === true;

test('a cleared row is resolved, whatever verdict it kept', () => {
  assert.ok(resolved(projectPipelineOutcome({ status: 'cleared_error', finalState: 'FAILED' })));
  assert.ok(resolved(projectPipelineOutcome({ status: 'CLEARED_ERROR', finalState: 'WORK_NOT_COMMITTED' })));
});

test('cleared_at closes a row whose status was later rewritten', () => {
  // q10677 and q10679 are exactly this: cleared_at set, status back to 'failed'.
  // _clearFailedWhere only touches rows where cleared_at IS NULL, so pressing
  // Clear again can never reach them — without this they are red forever.
  assert.ok(resolved(projectPipelineOutcome({ status: 'failed', finalState: 'FAILED', clearedAt: '2026-08-16 21:40:00' })));
  assert.ok(resolved(projectPipelineOutcome({ status: 'failed', finalState: 'FAILED', cleared_at: '2026-08-16 21:40:00' })));
});

test('an uncleared failure is still an error — the badge is fixed, not silenced', () => {
  assert.ok(actionable(projectPipelineOutcome({ status: 'failed', finalState: 'FAILED', clearedAt: null })));
  assert.ok(actionable(projectPipelineOutcome({ status: 'failed', finalState: 'FAILED' })));
});

test('resolved and review dispositions are untouched', () => {
  assert.equal(projectPipelineOutcome({ finalState: 'SHIPPED' }).kind, 'resolved');
  assert.equal(projectPipelineOutcome({ finalState: 'PARTIAL' }).kind, 'review');
  assert.equal(projectPipelineOutcome({}).kind, 'neutral');
});

test('/queue/all ships the clear marker the projection depends on', async () => {
  const source = await readFile(join(root, 'src', 'routes', 'queue.js'), 'utf8');
  assert.equal((source.match(/\.\.\.rowToItem\(row,/g) || []).length, 2);
  assert.match(source, /const rowItem = rowToItem\(row,/);
  assert.match(source, /\.\.\.rowItem,/);
  const builder = await readFile(join(root, 'src', 'queue-all-builder.js'), 'utf8');
  assert.match(builder, /clearedAt: row\.cleared_at \|\| null,/);
});
