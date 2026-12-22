import test from 'node:test';
import assert from 'node:assert/strict';
import { detectNumberingJumps } from './verdict-integrity-scan.mjs';

const day = (n) => `2026-07-${String(n).padStart(2, '0')}T12:00:00.000Z`;
const entry = (number, n) => ({ number, date: day(n), entryMs: new Date(day(n)).getTime() });

test('NUMBERING-JUMP flags gaps above threshold', () => {
  const jumps = detectNumberingJumps([entry('100', 2), entry('111', 1)], { project: 'proj', threshold: 10 });
  assert.equal(jumps.length, 1);
  assert.equal(jumps[0].delta, 11);
  assert.deepEqual([jumps[0].fromNumber, jumps[0].toNumber], [100, 111]);
  assert.equal(jumps[0].warning, 'completion numbering for proj jumped +11 (#100 → #111)');
});

test('NUMBERING-JUMP allows gaps at threshold', () => {
  const jumps = detectNumberingJumps([entry('100', 2), entry('110', 1)], { project: 'proj', threshold: 10 });
  assert.equal(jumps.length, 0);
});

test('NUMBERING-JUMP ignores letter suffix bumps', () => {
  const jumps = detectNumberingJumps([entry('123', 2), entry('123a', 1)], { project: 'proj', threshold: 0 });
  assert.equal(jumps.length, 0);
});

test('NUMBERING-JUMP ignores suppressed ranges', () => {
  const jumps = detectNumberingJumps(
    [entry('192', 1), entry('334', 2), entry('334a', 3)],
    { project: 'sivants-api', threshold: 10, suppressedRanges: [[334, 334]] },
  );
  assert.equal(jumps.length, 0);
});
