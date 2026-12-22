import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createToolExecutor } from '../src/tools.js';
import {
  buildProjectionNoteLookup,
  getCompletionArchiveNotesMap,
  isTitleEquivalentCompletionNote,
  normalizeCompletionBaseNumber,
  realCompletionNote,
  resolveCompletionSummary,
} from '../src/completion-summary-resolver.js';

test('History and orbit_get_completions agree for a DB-note card', () => {
  const row = { metadata: JSON.stringify({ notes: 'DB summary wins.' }) };
  const entry = { number: '4621', notes: 'Archive summary.' };

  assert.equal(resolveCompletionSummary({ row, entry, description: 'Prompt title' }), 'DB summary wins.');
});

test('manual completed rows prefer their canonical terminal headline over stale projection failure notes', () => {
  const row = {
    status: 'completed',
    verdict_source: 'manual',
    report_summary: null,
    error: null,
    terminal_reason: JSON.stringify({ state: 'SHIPPED', headline: 'Manually marked shipped' }),
  };
  const summary = resolveCompletionSummary({
    row,
    projectionEntry: {
      notes: 'Session ended unexpectedly - needs re-run',
      terminalReason: { state: 'FAILED', headline: 'Session ended unexpectedly - needs re-run' },
    },
  });

  assert.equal(summary, 'Manually marked shipped');
  assert.doesNotMatch(summary, /session ended unexpectedly|failed/i);
});

test('title-repeat note returns null instead of title text', () => {
  assert.equal(
    resolveCompletionSummary({
      entry: { number: '4624', description: 'Move execution safety rules to ORBIT.md', notes: 'Move execution safety rules to ORBIT.md' },
      description: 'Move execution safety rules to ORBIT.md',
    }),
    null,
  );
  assert.equal(
    realCompletionNote('Move execution safety rules to ORBIT.md', { description: '[Orbit] Prompt #4624 - Move execution safety rules to ORBIT.md' }),
    null,
  );
});

test('History and orbit_get_completions agree for an archive/fieldNotes-only card', () => {
  const lookup = buildProjectionNoteLookup([
    { number: '889', fieldNotes: { text: 'Projection field note.' }, notes: null },
  ]);
  const archiveNotes = new Map([['889', 'Archive note.']]);

  assert.equal(
    resolveCompletionSummary({ number: '889', projectionLookup: lookup, archiveNotes, description: 'BLC visual polish' }),
    'Projection field note.',
  );
});

test('compact log entries with no notes do not erase notes from richer sources', () => {
  const compactEntry = { number: '887', notes: '', notesTruncated: true };
  const archiveNotes = new Map([['887', 'Full archive summary.']]);

  assert.equal(
    resolveCompletionSummary({ entry: compactEntry, archiveNotes }),
    'Full archive summary.',
  );
});

test('compact log entries with stale notes do not mask canonical archive notes', () => {
  const compactEntry = { number: '887', notes: 'Compact index title only.', notesTruncated: true };
  const archiveNotes = new Map([['887', 'Full archive summary.']]);

  assert.equal(
    resolveCompletionSummary({ entry: compactEntry, archiveNotes }),
    'Full archive summary.',
  );
});

test('placeholder notes are filtered', () => {
  for (const value of [
    'Agent did not produce a structured completion report',
    'no run summary captured',
    'PTY parked-completion safety-net',
    'Agent did not provide a summary',
  ]) {
    assert.equal(realCompletionNote(value), null);
  }
});

test('a blank report summary does not resurrect a canned session reason as notes', () => {
  const canned = 'Session ended unexpectedly - needs re-run';
  assert.equal(resolveCompletionSummary({
    row: {
      status: 'failed',
      report_summary: null,
      metadata: JSON.stringify({ notes: canned }),
      terminal_reason: JSON.stringify({ state: 'FAILED', headline: canned }),
    },
    projectionEntry: { notes: canned, displaySummary: canned },
  }), null);

  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(dashboard, /cannedMissingSummary[\s\S]*?primary: ''/);
});

test('#4624-style title-only archive note is filtered', () => {
  const archiveNotes = new Map([['4624', 'Move execution safety rules to ORBIT.md']]);

  assert.equal(
    resolveCompletionSummary({
      entry: { number: '4624', description: 'Move execution safety rules to ORBIT.md', notes: null },
      archiveNotes,
      description: '[Orbit] Prompt #4624 - Move execution safety rules to ORBIT.md',
    }),
    null,
  );
  assert.equal(isTitleEquivalentCompletionNote('Move execution safety rules to ORBIT.md (files: ORBIT.md)', {
    description: '[Orbit] Prompt #4624 - Move execution safety rules to ORBIT.md',
  }), true);
});

test('no-db-row historical cards can still get archive/projection notes', () => {
  const archiveNotes = new Map([['372', 'Historical archive summary.']]);

  assert.equal(
    resolveCompletionSummary({ row: null, entry: { number: '372', notes: null }, archiveNotes }),
    'Historical archive summary.',
  );
});

test('BLC-style real archive/projection notes are preserved while filtering titles', () => {
  const archiveNotes = new Map([
    ['887', 'Reworked the prototype card layout and fixed the mobile overflow state.'],
    ['889', 'Adjusted color swatches and preserved the prototype source of truth.'],
  ]);

  assert.equal(
    resolveCompletionSummary({
      entry: { number: '887', description: 'BLC card layout', notes: 'BLC card layout', notesTruncated: true },
      archiveNotes,
      description: 'BLC card layout',
    }),
    'Reworked the prototype card layout and fixed the mobile overflow state.',
  );
  assert.equal(
    resolveCompletionSummary({
      entry: { number: '889', description: 'BLC color swatches', notes: null },
      archiveNotes,
      description: 'BLC color swatches',
    }),
    'Adjusted color swatches and preserved the prototype source of truth.',
  );
});

test('orbit_get_completions and queue resolver agree for compact row plus archive note', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-tool-notes-'));
  const logPath = join(dir, 'COMPLETION_LOG.md');
  const archivePath = join(dir, 'COMPLETION_LOG.archive.md');
  writeFileSync(logPath, [
    '<!-- Orbit Compact Log — one line per entry, newest first -->',
    '<!-- Full notes: COMPLETION_LOG.archive.md -->',
    '| #900 | ✅ Shipped | Compact title | abc1234 | 2026-07-05T10:00:00.000Z |',
    '',
  ].join('\n'), 'utf8');
  writeFileSync(archivePath, [
    '## PROMPT #900 — Compact title',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-07-05T10:00:00.000Z',
    '**Commit:** abc1234',
    '**Queue Row ID:** q77',
    '**Notes:** Archive recovered a real implementation summary.',
    '',
    '---',
    '',
  ].join('\n'), 'utf8');

  const archiveNotes = getCompletionArchiveNotesMap(archivePath);
  const queueNote = resolveCompletionSummary({
    entry: { number: '900', description: 'Compact title', notes: null, notesTruncated: true },
    archiveNotes,
    description: 'Compact title',
  });
  const executor = createToolExecutor({
    projects: {
      fixture: {
        path: dir,
        completion_log: 'COMPLETION_LOG.md',
      },
    },
  });
  const result = await executor('orbit_get_completions', { project: 'fixture', number: '900' });

  assert.equal(queueNote, 'Archive recovered a real implementation summary.');
  assert.equal(result.entries[0].notes, queueNote);
  assert.equal(result.entries[0].queueRowId, 77);
});

test('startup grace / preferActiveOnly does not permanently suppress notes after the feed loads', () => {
  const activeOnlyEntry = { number: '80', notes: null, notesTruncated: true };
  const laterArchiveNotes = new Map([['80', 'Hydrated after overlay resumes.']]);

  assert.equal(resolveCompletionSummary({ entry: activeOnlyEntry, archiveNotes: null }), null);
  assert.equal(
    resolveCompletionSummary({ entry: activeOnlyEntry, archiveNotes: laterArchiveNotes }),
    'Hydrated after overlay resumes.',
  );
});

test('archive notes reader caches by mtime/size and filters placeholders', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-notes-'));
  const archivePath = join(dir, 'COMPLETION_LOG.archive.md');
  writeFileSync(archivePath, [
    '## PROMPT #10 — Placeholder',
    '**Notes:** Agent did not provide a summary',
    '',
    '---',
    '',
    '## PROMPT #11 — Real',
    '**Notes:** Real archived notes.',
    '',
    '---',
    '',
  ].join('\n'), 'utf8');

  const notes = getCompletionArchiveNotesMap(archivePath);
  assert.equal(notes.has('10'), false);
  assert.equal(notes.get('11'), 'Real archived notes.');
});

test('suffix numbers normalize to base lookup keys', () => {
  assert.equal(normalizeCompletionBaseNumber('4611a'), '4611');
  assert.equal(normalizeCompletionBaseNumber('4611'), '4611');
  assert.equal(normalizeCompletionBaseNumber('4611A'), '4611');
  assert.equal(normalizeCompletionBaseNumber('1402b'), '1402');
});
