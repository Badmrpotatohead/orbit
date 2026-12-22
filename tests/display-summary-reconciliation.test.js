import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { deriveDisplaySummary, toViewEntry } from '../src/completion-projection.js';
import { resolveTerminalStatusFromProjection } from '../src/routes/queue.js';

const ROOT = new URL('../', import.meta.url);
const ORIGINAL = 'Session ended unexpectedly - needs re-run';
const EXPECTED = 'Shipped as cf4648c1 — status reconciled from Git after an interrupted session.';

function queueReportFields(note = ORIGINAL) {
  return {
    notes: note,
    fieldNotes: { text: note, source: 'queue-report', authorType: 'agent' },
  };
}

test('fresh git override derives the deterministic shipped display summary', () => {
  const view = toViewEntry({
    number: '4994',
    status: 'failed',
    finalState: 'FAILED',
    terminalReason: { state: 'FAILED', headline: ORIGINAL },
    commit: 'cf4648c123456789',
    shortCommit: 'cf4648c1',
    hasImplementationCommit: true,
    flags: ['db-failed-git-shipped'],
    ...queueReportFields(),
  });
  assert.equal(view.finalState, 'SHIPPED');
  assert.equal(view.displaySummary, EXPECTED);
  assert.equal(view.notes, ORIGINAL, 'stored note remains unchanged in the projection');
  assert.equal(view.fieldNotes.text, ORIGINAL, 'fieldNotes history remains unchanged');
});

test('existing reconciled row is backfilled idempotently whenever projected', () => {
  const input = {
    number: '4994', status: 'completed', finalState: 'SHIPPED',
    terminalReason: { state: 'SHIPPED' }, commit: 'cf4648c123456789',
    shortCommit: 'cf4648c1', hasImplementationCommit: true,
    flags: ['db-failed-git-shipped'], ...queueReportFields(),
  };
  assert.equal(toViewEntry(input).displaySummary, EXPECTED);
  assert.equal(toViewEntry(input).displaySummary, EXPECTED);
});

test('genuine failed row keeps failed status and its retry note', () => {
  const view = toViewEntry({
    number: '5001', status: 'failed', finalState: 'FAILED',
    terminalReason: { state: 'FAILED', headline: ORIGINAL },
    commit: null, flags: [], ...queueReportFields(),
  });
  assert.equal(view.status, '❌ Failed');
  assert.equal(view.finalState, 'FAILED');
  assert.equal(view.displaySummary, ORIGINAL);
  assert.equal(view.notes, ORIGINAL);
});

test('provenance and semantic signal are both required', () => {
  const base = {
    notes: ORIGINAL, flags: ['db-failed-git-shipped'], finalState: 'SHIPPED',
    commit: 'cf4648c123456789', shortCommit: 'cf4648c1',
  };
  assert.equal(deriveDisplaySummary({
    ...base, fieldNotes: { text: ORIGINAL, source: 'commit-body' },
  }), ORIGINAL);
  assert.equal(deriveDisplaySummary({
    ...base,
    notes: 'Implemented the requested behavior successfully.',
    fieldNotes: { text: 'Implemented the requested behavior successfully.', source: 'queue-report' },
  }), 'Implemented the requested behavior successfully.');
});

test('API projection summary and pipeline overlay summary stay identical', () => {
  const view = toViewEntry({
    number: '4997', status: 'completed', finalState: 'SHIPPED',
    terminalReason: { state: 'SHIPPED' }, commit: '3ba95a6b12345678',
    shortCommit: '3ba95a6b', hasImplementationCommit: true,
    flags: ['db-failed-git-shipped'],
    ...queueReportFields('Something went wrong; retry required.'),
  });
  const overlay = resolveTerminalStatusFromProjection(
    { status: 'failed', promptNumberParsed: true, promptNumber: '4997' },
    view,
  );
  assert.equal(overlay.status, 'completed');
  assert.equal(overlay.displaySummary, view.displaySummary);
});

test('static card renderers use displaySummary and preserve the earlier note in expanded history', () => {
  const pipeline = readFileSync(new URL('src/modules/pipeline.js', ROOT), 'utf8');
  const dashboard = readFileSync(new URL('src/dashboard.html', ROOT), 'utf8');
  assert.match(pipeline, /item\.displaySummary \|\| item\.notes/);
  assert.match(pipeline, /Earlier run note:/);
  assert.doesNotMatch(pipeline, /aheadCount \|\| '\?'/);
  assert.match(dashboard, /e\.displaySummary \|\| e\.notes/);
  assert.match(dashboard, /Earlier run note:/);
  // 844f44087 moved warning reconciliation into the shared server handler.
  assert.match(dashboard, /rpApplyServerUntrackedWarning\(evt\)/);
  assert.match(dashboard, /Number\(evt\.aheadCount\) > 0/);
});
