// Run via: node --test src/parser.test.js
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import assert from 'node:assert/strict';

import { parseCompletionEntriesAsync, parseCompletionLogAsync } from './parser.js';

test('status summary reads only the active completion-log head', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orbit-status-head-'));
  const logPath = join(dir, 'COMPLETION_LOG.md');
  const archivePath = join(dir, 'COMPLETION_LOG.archive.md');
  try {
    await writeFile(logPath, [
      '<!-- Orbit Compact Log — one line per entry, newest first -->',
      '| #6537 | ✅ | Active summary | abc6537 | 2026-08-21 |',
    ].join('\n'), 'utf8');
    // A much newer archive entry proves status does not merge or read history.
    await writeFile(archivePath, `${'historical payload\n'.repeat(50_000)}## PROMPT #9999 — Archived only\n`, 'utf8');

    const summary = await parseCompletionLogAsync(logPath);
    assert.equal(summary.count, 1);
    assert.equal(summary.lastCompleted?.number, '6537');
    assert.equal(summary.lastCompleted?.description, 'Active summary');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

async function parseSingleDescription(description) {
  const dir = await mkdtemp(join(tmpdir(), 'orbit-parser-'));
  const logPath = join(dir, 'COMPLETION_LOG.md');
  const content = [
    `## PROMPT #123 \u2014 ${description}`,
    '**Status:** \u2705 Shipped',
    '**Date:** 2026-05-22',
    '**Commit:** abcdef0',
    '**Notes:** test note',
    '',
  ].join('\n');

  try {
    await writeFile(logPath, content, 'utf8');
    const entries = await parseCompletionEntriesAsync(logPath, 0);
    return entries[0]?.description ?? '';
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('strips the euro-quote mojibake prompt prefix before a prompt number', async () => {
  const description = await parseSingleDescription('\u20ac\u201d #123 - Fix one');
  assert.equal(description, '#123 - Fix one');
});

test('strips the â€” mojibake prompt prefix before a prompt number', async () => {
  const description = await parseSingleDescription('\u00e2\u20ac\u201d #124 - Fix two');
  assert.equal(description, '#124 - Fix two');
});

test('strips the double-encoded mojibake prompt prefix before a prompt number', async () => {
  const description = await parseSingleDescription('\u00c3\u00a2\u00e2\u201a\u00ac\u00e2\u20ac\u009d #125 - Fix three');
  assert.equal(description, '#125 - Fix three');
});

test('preserves a clean bracket-led title', async () => {
  const description = await parseSingleDescription('[Feature] #126: valid desc');
  assert.equal(description, '[Feature] #126: valid desc');
});

test('preserves a clean asterisk-led title', async () => {
  const description = await parseSingleDescription('*Important #127: note');
  assert.equal(description, '*Important #127: note');
});

test('stress cases keep the prompt heading prefix strip bounded to prompt or bracket starts', async () => {
  const STRIP_CASES = [
    ['\u2014 \u20ac" #2518 - desc', '#2518 - desc'],
    ['\u00e2\u20ac" #2518 - desc', '#2518 - desc'],
    ['ÃƒÂ¢Ã¢â€šÂ¬Ã¢â€žÂ¢ #2518 - desc', '#2518 - desc'],
    ['\u00e2\u20ac" [Orbit] #2518', '[Orbit] #2518'],
    ['\u2014 \u20ac" [Orbit]', '[Orbit]'],
    ['\u2014 \u20ac\u201d #2518 - desc', '#2518 - desc'],
  ];
  const NO_STRIP_CASES = [
    '[Orbit] #2518 - desc',
    '#2518 - desc',
    '\u2705 #2518 - desc',
    '\u26a0 #2518 - desc',
    'Normal description here',
    'Fix: something \u2014 with dash',
  ];

  for (const [input, expected] of STRIP_CASES) {
    const description = await parseSingleDescription(input);
    assert.equal(description, expected, `parseCompletionEntriesAsync failed on: ${input}`);
    assert.match(description, /^[#[]/);
  }

  for (const input of NO_STRIP_CASES) {
    const description = await parseSingleDescription(input);
    assert.equal(description, input, `parseCompletionEntriesAsync changed: ${input}`);
  }
});

test('hybrid log parses both compact rows and blocks, deduping and preferring block full notes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orbit-parser-hybrid-'));
  const logPath = join(dir, 'COMPLETION_LOG.md');
  const content = [
    '<!-- Orbit Compact Log — one line per entry, newest first -->',
    '<!-- Full notes: COMPLETION_LOG.archive.md -->',
    '<!-- Format: | #N | status | description | commit | date | -->',
    '',
    '| #237 | ✅ | Desc 237 | c659c21 | 2026-05-25 |',
    '| #236 | ✅ | Desc 236 | 91dec10 | 2026-05-24 |',
    '| #235 | ✅ | Desc 235 | abc0235 | 2026-05-23 |',
    '| #234 | ✅ | Desc 234 | abc0234 | 2026-05-22 |',
    '| #233 | ✅ | Desc 233 | abc0233 | 2026-05-21 |',
    '| #232 | ✅ | Desc 232 (compact) | abc0232 | 2026-05-20 |',
    '',
    '## PROMPT #232 — Desc 232 (block)',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-05-20',
    '**Commit:** abc0232',
    '**Notes:** Full block notes for 232.',
    '---',
    '',
    '## PROMPT #231 — Desc 231',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-05-19',
    '**Commit:** abc0231',
    '**Notes:** Full block notes for 231.',
    '---',
  ].join('\n');

  try {
    await writeFile(logPath, content, 'utf8');
    const entries = await parseCompletionEntriesAsync(logPath, 0);

    assert.equal(entries.length, 7, 'Should parse all 7 unique entries');
    
    // Sort ordering newest first
    const numbers = entries.map(e => e.number);
    assert.deepEqual(numbers, ['237', '236', '235', '234', '233', '232', '231'], 'Should sort newest-first');

    // For duplicate #232, the block notes should win
    const entry232 = entries.find(e => e.number === '232');
    assert.ok(entry232, 'Entry 232 must exist');
    assert.equal(entry232.notes, 'Full block notes for 232.', 'Full notes must be preserved from block format');
    assert.ok(!entry232.notesTruncated, 'notesTruncated should be falsy for block format');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pure-block log with pipe-table in notes does not produce phantom compact entries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orbit-parser-pipe-table-'));
  const logPath = join(dir, 'COMPLETION_LOG.md');
  const content = [
    '## PROMPT #232 — Desc 232',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-05-20',
    '**Commit:** abc0232',
    '**Notes:** Here is a markdown table in my notes:',
    '| Column A | Column B |',
    '|---|---|',
    '| #1 | ✅ | short desc | abc1234 | 2026-05-31 |',
    'Some other notes content.',
    '---',
  ].join('\n');

  try {
    await writeFile(logPath, content, 'utf8');
    const entries = await parseCompletionEntriesAsync(logPath, 0);

    assert.equal(entries.length, 1, 'Should only parse the 1 real block entry');
    assert.equal(entries[0].number, '232');
    assert.ok(!entries.some(e => e.number === '1'), 'Should not produce phantom entry for #1 from notes pipe-table');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pure-compact and pure-block baselines are unchanged', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orbit-parser-baselines-'));
  const logPath = join(dir, 'COMPLETION_LOG.md');
  
  // Pure compact baseline
  const compactContent = [
    '<!-- Orbit Compact Log — one line per entry, newest first -->',
    '| #237 | ✅ | Desc 237 | c659c21 | 2026-05-25 |',
    '| #236 | ✅ | Desc 236 | 91dec10 | 2026-05-24 |',
  ].join('\n');

  // Pure block baseline
  const blockContent = [
    '## PROMPT #232 — Desc 232',
    '**Status:** ✅ Shipped',
    '**Date:** 2026-05-20',
    '**Commit:** abc0232',
    '**Notes:** notes here',
    '---',
  ].join('\n');

  try {
    await writeFile(logPath, compactContent, 'utf8');
    const compactEntries = await parseCompletionEntriesAsync(logPath, 0);
    assert.equal(compactEntries.length, 2);
    assert.equal(compactEntries[0].number, '237');
    assert.equal(compactEntries[1].number, '236');

    await writeFile(logPath, blockContent, 'utf8');
    const blockEntries = await parseCompletionEntriesAsync(logPath, 0);
    assert.equal(blockEntries.length, 1);
    assert.equal(blockEntries[0].number, '232');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
