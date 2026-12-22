// Run: node --test src/completion-summary-resolver.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isPlaceholderCompletionNote,
  isBracketScaffoldOnlyNote,
  realCompletionNote,
  completionNoteFromProjection,
  resolveCompletionSummary,
} from './completion-summary-resolver.js';

// ── #5055 — new placeholder / garbage reject patterns ──────────────────────

test('#5055 rejects the [caveats, follow-ups, known issues …] template stub', () => {
  assert.equal(isPlaceholderCompletionNote('[caveats, follow-ups, known issues — or "none"]'), true);
  // bracket optional (upstream sometimes strips the leading "[")
  assert.equal(isPlaceholderCompletionNote('caveats, follow-ups, known issues — or "none"'), true);
  // hyphenated "follow-ups" variant
  assert.equal(isPlaceholderCompletionNote('[caveats, follow ups, known issues]'), true);
});

test('#5055 rejects the no-commit rejection string', () => {
  assert.equal(
    isPlaceholderCompletionNote('No git commit belonging to this prompt was detected; completion rejected.'),
    true,
  );
});

test('#5055 rejects a summary that is ONLY bracketed template scaffold', () => {
  assert.equal(isBracketScaffoldOnlyNote('[...]'), true);
  assert.equal(isBracketScaffoldOnlyNote('[one line summary] [what changed]'), true);
  assert.equal(isBracketScaffoldOnlyNote('[STATUS] — [SUMMARY]'), true);
  assert.equal(isPlaceholderCompletionNote('[one line summary of what was done]'), true);
});

test('#5055 bracket-scaffold check keeps a real summary that merely mentions brackets', () => {
  assert.equal(isBracketScaffoldOnlyNote('Fixed the [object Object] rendering bug in the pipeline'), false);
  assert.equal(isPlaceholderCompletionNote('Fixed the [object Object] rendering bug in the pipeline'), false);
  // no bracket at all → not scaffold
  assert.equal(isBracketScaffoldOnlyNote('Added a guarded weld pre-pass and corrected census transforms.'), false);
});

test('#5055 realCompletionNote passes a genuine agent summary through', () => {
  const note = 'Added guarded UV/material-safe weld pre-pass and corrected census transforms.';
  assert.equal(realCompletionNote(note), note);
  // template stub / rejection string are filtered to null
  assert.equal(realCompletionNote('[caveats, follow-ups, known issues — or "none"]'), null);
  assert.equal(realCompletionNote('No git commit belonging to this prompt was detected; completion rejected.'), null);
});

// ── #5055 — agentSummary threaded into the resolver source chain ────────────

test('#5055 completionNoteFromProjection surfaces entry.agentSummary over a title echo', () => {
  const entry = {
    number: '423',
    description: 'Add weld census entrypoint',
    // notes/fieldNotes degrade to the commit-subject/title when no real DB note
    notes: 'Add weld census entrypoint',
    fieldNotes: { text: 'Add weld census entrypoint', source: 'commit-subject' },
    agentSummary: 'Added guarded UV/material-safe weld pre-pass and corrected census transforms.',
  };
  const note = completionNoteFromProjection(entry, { title: 'Add weld census entrypoint' });
  assert.equal(note, 'Added guarded UV/material-safe weld pre-pass and corrected census transforms.');
});

test('#5055 agentSummary is itself filtered — a garbage agentSummary never surfaces', () => {
  const entry = {
    number: '999',
    notes: 'Some title echo',
    agentSummary: '[caveats, follow-ups, known issues — or "none"]',
  };
  // notes is a title echo (rejected) and agentSummary is garbage (rejected) → null
  const note = completionNoteFromProjection(entry, { title: 'Some title echo' });
  assert.equal(note, null);
});

test('#5055 resolveCompletionSummary prefers a real run summary over the raw-notes echo', () => {
  const summary = resolveCompletionSummary({
    projectionEntry: {
      number: '423',
      notes: 'Add weld census entrypoint',
      fieldNotes: { text: 'Add weld census entrypoint', source: 'commit-subject' },
      agentSummary: 'Added guarded UV/material-safe weld pre-pass and corrected census transforms.',
    },
    number: '423',
    title: 'Add weld census entrypoint',
    description: 'Add weld census entrypoint',
  });
  assert.equal(summary, 'Added guarded UV/material-safe weld pre-pass and corrected census transforms.');
});

test('#5055 an errored run with no summary stays blank (no title echo)', () => {
  // No agentSummary, no real note — resolver must return null (card shows blank).
  const summary = resolveCompletionSummary({
    projectionEntry: {
      number: '420',
      notes: 'Add weld census entrypoint',
      fieldNotes: { text: 'Add weld census entrypoint', source: 'commit-subject' },
      agentSummary: null,
    },
    number: '420',
    title: 'Add weld census entrypoint',
    description: 'Add weld census entrypoint',
  });
  assert.equal(summary, null);
});
