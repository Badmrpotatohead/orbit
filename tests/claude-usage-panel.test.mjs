import test from 'node:test';
import assert from 'node:assert/strict';

import {
  hasClaudeRenderedUsagePanel,
  parseClaudeUsageSnapshot,
} from '../src/claude-usage-panel.js';

const NOW = Date.parse('2026-07-08T15:30:00.000Z');

test('Claude usage detector recognizes current content markers independent of tab position', () => {
  const screen = [
    'Settings   Status   Config   Usage   Stats',
    '',
    'Claude Usage',
    'Current session     37% used     Resets 4:00pm',
    'Current week (all models)     12% used     Resets Jul 12, 11pm',
  ].join('\n');

  assert.equal(hasClaudeRenderedUsagePanel(screen), true);
  const parsed = parseClaudeUsageSnapshot(screen, NOW);
  assert.equal(parsed.connected, true);
  assert.equal(parsed.fiveHour.usedPct, 37);
  assert.equal(parsed.sevenDay.usedPct, 12);
});

test('Claude usage detector does not accept Stats-tab landing without usage panel content', () => {
  const statsTab = [
    'Settings   Status   Config   Usage   Stats',
    '',
    "What's contributing to your limits usage?",
    'Fable 5       63% of your usage',
    'Opus          31% of your usage',
  ].join('\n');

  assert.equal(hasClaudeRenderedUsagePanel(statsTab), false);
  assert.equal(parseClaudeUsageSnapshot(statsTab, NOW), null);
});

test('Claude usage detector and parser reject garbage screens cleanly', () => {
  const garbage = '\x1b[31mnot the panel\x1b[0m\n> /usage\nloading...';

  assert.equal(hasClaudeRenderedUsagePanel(garbage), false);
  assert.equal(parseClaudeUsageSnapshot(garbage, NOW), null);
});
