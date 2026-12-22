import test from 'node:test';
import assert from 'node:assert/strict';

import { parseClaudeUsageSnapshot, parseClaudeUsageTime } from './claude-usage-panel.js';

const NOW = Date.parse('2026-07-27T12:00:00Z');

test('parses date separators used by the Claude Code CLI as the same instant', () => {
  const withAt = parseClaudeUsageTime('Jul 29 at 3:59am (America/New_York)', NOW);
  const withComma = parseClaudeUsageTime('Jul 29, 3:59am (America/New_York)', NOW);
  const withSpace = parseClaudeUsageTime('Jul 29 3:59am (America/New_York)', NOW);

  assert.equal(withAt, withComma);
  assert.equal(withAt, withSpace);
  assert.ok(withAt !== null);
});

test('parses a bare time with the Claude usage timezone suffix', () => {
  assert.notEqual(parseClaudeUsageTime('3:39pm (America/New_York)', NOW), null);
});

test('returns null for input without a parseable time', () => {
  assert.equal(parseClaudeUsageTime('sometime next week', NOW), null);
});

test('parses both usage windows and preserves the all-models weekly row', () => {
  const screen = [
    'Current session',
    '27% used',
    'Resets 3:39pm (America/New_York)',
    'Current week (all models)',
    '67% used',
    'Resets Jul 29 at 3:59am (America/New_York)',
    'Current week (Fable)',
    '12% used',
    'Resets Jul 30 at 4:00am (America/New_York)',
  ].join('\n');

  const snapshot = parseClaudeUsageSnapshot(screen, NOW);

  assert.ok(snapshot);
  assert.equal(snapshot.fiveHour.pct, 27);
  assert.equal(snapshot.fiveHour.resetsAt, parseClaudeUsageTime('3:39pm (America/New_York)', NOW));
  assert.equal(snapshot.sevenDay.pct, 67);
  assert.equal(
    snapshot.sevenDay.resetsAt,
    parseClaudeUsageTime('Jul 29 at 3:59am (America/New_York)', NOW),
  );
  assert.equal(snapshot.fable.pct, 12);
  assert.equal(
    snapshot.fable.resetsAt,
    parseClaudeUsageTime('Jul 30 at 4:00am (America/New_York)', NOW),
  );
});

test('parses the non-interactive three-line Claude usage output', () => {
  const usage = [
    'Current session: 9% used \u00b7 resets Aug 11, 2:49am (America/New_York)',
    'Current week (all models): 14% used \u00b7 resets Aug 17, 1:59am (America/New_York)',
    'Current week (Fable): 2% used \u00b7 resets Aug 17, 1:59am (America/New_York)',
  ].join('\n');

  const snapshot = parseClaudeUsageSnapshot(usage, NOW);

  assert.ok(snapshot);
  assert.equal(snapshot.fiveHour.pct, 9);
  assert.equal(snapshot.fiveHour.resetsAt, parseClaudeUsageTime('Aug 11, 2:49am (America/New_York)', NOW));
  assert.equal(snapshot.sevenDay.pct, 14);
  assert.equal(snapshot.sevenDay.resetsAt, parseClaudeUsageTime('Aug 17, 1:59am (America/New_York)', NOW));
  assert.equal(snapshot.fable.pct, 2);
  assert.equal(snapshot.fable.resetsAt, parseClaudeUsageTime('Aug 17, 1:59am (America/New_York)', NOW));
});
