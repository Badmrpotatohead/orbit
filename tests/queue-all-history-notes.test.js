import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  normalizeHistoryCardNotes,
  normalizeQueueAllHistoryCardNotes,
} from '../src/routes/queue.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');
const queueRoutesSrc = readFileSync(path.join(projectRoot, 'src/routes/queue.js'), 'utf8');
const pipelineSrc = readFileSync(path.join(projectRoot, 'src/modules/pipeline.js'), 'utf8');

test('#4643 shape: failed queue-stub keeps projection-backed completion notes', () => {
  const notes = 'Artifact-only commit\nNo implementation files changed\n\nRecovered stalled running row: no live agent process and no commit landed.';
  const item = {
    id: 'queued-orbit-8302',
    project: 'orbit',
    status: 'failed',
    promptNumber: '4643',
    promptNumberParsed: true,
    notes: null,
  };
  const row = {
    id: 8302,
    project: 'orbit',
    status: 'failed',
    prompt_number: '4643',
    content: '[Orbit] #4643 - recovered stalled row',
  };

  normalizeHistoryCardNotes({
    item,
    row,
    project: 'orbit',
    promptNumber: '4643',
    projectionLookup: new Map([['4643', notes]]),
  });

  assert.equal(item.notes, notes);
  assert.equal(item.notesMissingReason, undefined);
});

test('#894 shape: shipped prompt with no completion notes stays null with diagnostic', () => {
  const item = {
    id: 'done-blc-q8298',
    project: 'blc',
    status: 'completed',
    promptNumber: '894',
    promptNumberParsed: true,
    description: 'Build launch copy',
    notes: null,
  };
  const row = {
    id: 8298,
    project: 'blc',
    status: 'completed',
    prompt_number: '894',
    content: '[BLC] #894 - Build launch copy',
  };

  normalizeHistoryCardNotes({
    item,
    row,
    project: 'blc',
    promptNumber: '894',
    projectionLookup: new Map(),
  });

  assert.equal(item.notes, null);
  assert.equal(item.notesMissingReason, 'completion_notes_missing');
});

test('#4646/#4645a/#4642 controls keep completion API notes through final pass', () => {
  const projectionNotes = new Map([
    ['4646', 'Real note for Orbit #4646 from completion projection.'],
    ['4645a', 'Real note for Orbit #4645a from completion projection.'],
    ['4642', 'Real note for Orbit #4642 from completion projection.'],
  ]);
  const rows = new Map([
    [8305, { id: 8305, project: 'orbit', status: 'completed', prompt_number: '4646' }],
    [8304, { id: 8304, project: 'orbit', status: 'completed', prompt_number: '4645a' }],
    [8301, { id: 8301, project: 'orbit', status: 'completed', prompt_number: '4642' }],
  ]);
  const items = [
    { id: 'done-orbit-q8305', queueRowId: 8305, project: 'orbit', status: 'completed', promptNumber: '4646', promptNumberParsed: true, notes: null },
    { id: 'done-orbit-q8304', queueRowId: 8304, project: 'orbit', status: 'completed', promptNumber: '4645a', promptNumberParsed: true, notes: null },
    { id: 'done-orbit-q8301', queueRowId: 8301, project: 'orbit', status: 'completed', promptNumber: '4642', promptNumberParsed: true, notes: null },
  ];

  normalizeQueueAllHistoryCardNotes(items, {
    getRow: (item) => rows.get(Number(item.queueRowId)),
    getProjectionLookup: () => projectionNotes,
  });

  assert.equal(items[0].notes, projectionNotes.get('4646'));
  assert.equal(items[1].notes, projectionNotes.get('4645a'));
  assert.equal(items[2].notes, projectionNotes.get('4642'));
  assert.ok(items.every((item) => item.notesMissingReason === undefined));
});

test('/queue/all terminal History factories and final pass use shared normalizer', () => {
  const factoryCalls = queueRoutesSrc.match(/normalizeHistoryCardNotes\(\{/g) || [];
  assert.ok(factoryCalls.length >= 3, 'completion-log, terminal-row, and started-row factories must call normalizeHistoryCardNotes');
  // The final pass moved with the feed: routes/queue.js hands the payload build to
  // queue-all-build-worker-client -> queue-all-builder.js, and the cooperative
  // normalizer in the route is no longer on that path. The guarantee is unchanged —
  // every terminal item is normalized before serialization and a miss still records
  // the completion_notes_missing diagnostic — so the assertion follows the owner.
  const builderSrc = readFileSync(path.join(projectRoot, 'src', 'queue-all-builder.js'), 'utf8');
  assert.match(
    builderSrc,
    /if \(!isTerminalPipelineStatus\(item\.status\)\) continue;[\s\S]*?resolveCompletionSummary\(\{[\s\S]*?if \(summary\) item\.notes = summary;[\s\S]*?else if \(!item\.notes\) item\.notesMissingReason = 'completion_notes_missing';/,
    'final queue/all pass must normalize every terminal item before serialization',
  );
});

test('frontend placeholder is gated by backend missing-note diagnostic', () => {
  assert.match(
    pipelineSrc,
    /_normalizedNotes \? _rpTruncateNotes\(_normalizedNotes, item\.id\) : \(_isDoneSuccess && !item\.completionVerdict && item\.notesMissingReason\) \? '<p[^']*Completion report not captured/,
  );
});
