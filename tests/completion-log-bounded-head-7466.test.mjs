// #7466 — the pipeline's done section reads only the newest region of each
// completion log instead of re-parsing whole archives on every poll.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  compareEntriesNewestFirst,
  dedupeCompletionEntries,
  parseCompletionEntriesInWorker,
} from '../src/parser.js';

function block(number, isoDate, notes = 'Shipped work.') {
  return `## PROMPT #${number} — Entry ${number}\n**Status:** ✅ Shipped\n**Commit:** abc${String(number).replace(/\W/g, '')}\n**Date:** ${isoDate}\n**Notes:** ${notes}\n\n---\n`;
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-7466-'));
  const logPath = join(root, 'COMPLETION_LOG.md');
  writeFileSync(logPath, '<!-- Orbit Compact Log — one line per entry, newest first -->\n');
  const newest = [
    block('12', '2026-09-13T10:00:00.000Z'),
    block('10a', '2026-09-13T09:00:00.000Z'),
    block('11', '2026-09-12T09:00:00.000Z'),
  ];
  // Old history, including a high prompt number from months ago: numbering
  // jumps must never let it outrank today's work.
  const old = [block('1970', '2026-06-10T21:17:45.746Z')];
  for (let n = 400; n > 300; n -= 1) old.push(block(String(n), `2026-05-${String((n % 27) + 1).padStart(2, '0')}T12:00:00.000Z`, 'x'.repeat(120)));
  writeFileSync(join(root, 'COMPLETION_LOG.archive.md'), newest.join('') + old.join(''));
  return logPath;
}

const newestTop = (entries, count) => dedupeCompletionEntries(entries).sort(compareEntriesNewestFirst).slice(0, count);

test('a bounded head read returns the same newest entries as the full family (#7466)', () => {
  const logPath = fixture();
  const full = parseCompletionEntriesInWorker(logPath, 0, undefined, { skipNotesSanitize: true });
  const bounded = parseCompletionEntriesInWorker(logPath, 0, undefined, { skipNotesSanitize: true, headBytes: 4096 });

  assert.ok(bounded.length < full.length, 'the head read must actually be bounded');
  assert.deepEqual(newestTop(bounded, 3).map(e => e.number), ['12', '10a', '11']);
  assert.deepEqual(newestTop(bounded, 3).map(e => e.number), newestTop(full, 3).map(e => e.number));
});

test('suffixed prompts keep their identity and a byte-split entry is never parsed as whole (#7466)', () => {
  const logPath = fixture();
  const bounded = parseCompletionEntriesInWorker(logPath, 0, undefined, { skipNotesSanitize: true, headBytes: 1500 });
  assert.ok(bounded.some(e => e.number === '10a'), '10a must not collapse into another prompt');
  for (const entry of bounded) {
    assert.ok(entry.date, `entry #${entry.number} lost its date — it was parsed from a truncated block`);
    assert.ok(entry.commit, `entry #${entry.number} lost its commit — it was parsed from a truncated block`);
  }
});

test('newest-first ranks by completion time, not prompt number (#7466)', () => {
  const logPath = fixture();
  const full = parseCompletionEntriesInWorker(logPath, 0, undefined, { skipNotesSanitize: true });
  const ranked = newestTop(full, 5).map(e => e.number);
  assert.equal(ranked[0], '12');
  assert.ok(!ranked.slice(0, 3).includes('1970'), 'a months-old high prompt number must not rank as newest');
});
