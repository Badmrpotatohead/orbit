import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildProjectionNoteLookup,
  resolveCompletionSummary,
} from '../src/completion-summary-resolver.js';

const queueRouteSource = readFileSync(join(process.cwd(), 'src', 'routes', 'queue.js'), 'utf8');
const queueBuilderSource = readFileSync(join(process.cwd(), 'src', 'queue-all-builder.js'), 'utf8');
const pipelineSource = readFileSync(join(process.cwd(), 'src', 'modules', 'pipeline.js'), 'utf8');

test('/queue/all completed cards use only the canonical worker builder', () => {
  assert.match(queueRouteSource, /buildQueueAllOffThread/);
  assert.doesNotMatch(queueRouteSource, /_legacyQueueAllHandler/);
  assert.doesNotMatch(queueRouteSource, /_queueAllCompletionOverlayCache/);
});

test('/queue/all started completed rows use projection-backed completion notes', () => {
  const notes = 'Status: \u26a0\ufe0f Partial. Files changed: (none). Commit: none.';
  const projectionLookup = buildProjectionNoteLookup([
    {
      number: '893',
      notes,
      fieldNotes: {
        text: notes,
        source: 'queue-report',
      },
    },
  ]);
  const row = {
    id: 8293,
    project: 'blc',
    status: 'completed',
    prompt_number: '893',
    content: '[BLC] #893 - Admin comp duration dropdown',
    metadata: null,
  };

  assert.equal(
    resolveCompletionSummary({
      row,
      number: '893',
      description: 'Admin comp duration dropdown',
      projectionLookup,
    }),
    notes,
  );
  assert.match(queueBuilderSource, /const summary = resolveCompletionSummary\(\{/);
  assert.match(queueBuilderSource, /item\.notes = summary;/);
});

test('History renderer keeps real completion notes and reports missing capture explicitly', () => {
  const notes = 'Status: \u26a0\ufe0f Partial. Files changed: (none). Commit: none.';
  const start = pipelineSource.indexOf('const _rpBoilerplateNotes = [');
  const endMarker = 'function _rpSanitizeNotesIdSegment';
  const end = pipelineSource.indexOf(endMarker, start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);

  // eslint-disable-next-line no-eval
  const normalizeNotes = eval(`(() => { ${pipelineSource.slice(start, end)}; return _rpNormalizeNotes; })()`);
  assert.equal(normalizeNotes(notes), notes);
  assert.match(
    pipelineSource,
    /_normalizedNotes \? _rpTruncateNotes\(_normalizedNotes, item\.id\) : \(_isDoneSuccess && !item\.completionVerdict && item\.notesMissingReason\) \? '<p[^']*Completion report not captured/,
  );
});
