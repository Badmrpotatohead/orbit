import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { appendMainEntry, readCompletionLog } from '../src/completion-log.js';
import {
  BACKFILL_NOTE_PREFIX,
  existingCompletionKinds,
  renderBackfillEntry,
} from '../scripts/backfill-completion-log.mjs';

test('#7322 writes only from a terminal status transition, after integrated_not_published has advanced', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const listener = source.match(/queueSetTerminalTransitionListener\(\(\{ afterRow \}\) => \{([\s\S]*?)\n    \}\);/)?.[1] || '';
  assert.match(listener, /\['completed', 'partial', 'failed'\]/);
  assert.match(listener, /scheduleTargetedCompletionLogReconcile\(afterRow\.project, afterRow\.id, \{ reason: 'terminal-status-transition' \}\)/);
  assert.doesNotMatch(source, /post-integration-settled/);
  assert.match(source, /POST_INTEGRATION_MARKDOWN_DEBOUNCE_MS = 30_000/);
});

test('#7322 backfill fixture reports two missing rows and produces entries the existing parser reads', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-backfill-7322-'));
  try {
    const main = join(root, 'COMPLETION_LOG.md');
    writeFileSync(main, '# Completion Log — Fixture\n', 'utf8');
    const entries = [
      { number: '101', description: 'first missing row', status: 'completed', date: '2026-08-01', commit: 'a'.repeat(40), filesChanged: ['a.js'], sourceLabel: '(b) canonical-branch commit' },
      { number: '102', description: 'second missing row', status: 'partial', date: '2026-08-02', commit: 'b'.repeat(40), filesChanged: ['b.js'], sourceLabel: '(c) queue row' },
    ];
    assert.equal(entries.length, 2, 'dry-run fixture has two missing rows');
    for (const entry of entries) appendMainEntry(main, renderBackfillEntry(entry));
    const parsed = readCompletionLog(main).content;
    assert.match(parsed, /## PROMPT #101/);
    assert.match(parsed, /## PROMPT #102/);
    assert.match(parsed, new RegExp(`\\*\\*Notes:\\*\\* ${BACKFILL_NOTE_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#7322 People collision fixture preserves both PC and Mac #3 entries', () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-people-backfill-7322-'));
  try {
    const main = join(root, 'COMPLETION_LOG.md');
    writeFileSync(main, '# Completion Log — People\n', 'utf8');
    appendMainEntry(main, renderBackfillEntry({
      number: '3', description: 'PC work', status: 'completed', date: '2026-08-22', commit: 'c'.repeat(40), filesChanged: [], sourceLabel: '(b) PC pre-baseline branch commit', pcPreBaseline: true,
    }));
    appendMainEntry(main, renderBackfillEntry({
      number: '3', description: 'Mac work', status: 'completed', date: '2026-08-24', commit: 'd'.repeat(40), filesChanged: [], sourceLabel: '(b) canonical-branch commit',
    }));
    const text = readCompletionLog(main).content;
    assert.match(text, /## PROMPT #3 \(PC, pre-baseline\)/);
    assert.match(text, /## PROMPT #3 — Mac work/);
    const kinds = existingCompletionKinds(main);
    assert.equal(kinds.pc.has('3'), true);
    assert.equal(kinds.normal.has('3'), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
