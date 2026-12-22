import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  buildProvisionalCompletionEntries,
  COMPLETION_FAST_FIRST_PAINT_LIMIT,
  formatCompletionRebuildSummary,
} from '../src/completion-fast-path.js';

test('#5634 cold first paint is capped and never exposes final-looking verdict evidence', () => {
  const input = Array.from({ length: 40 }, (_, index) => ({
    number: String(6000 - index),
    description: `Completion ${index}`,
    status: '✅ Shipped',
    commit: 'a'.repeat(40),
    finalState: 'SHIPPED',
    terminalReason: { state: 'SHIPPED', headline: 'Shipped' },
    notes: 'Status: Shipped. Commit: abcdef0.',
  }));

  const entries = buildProvisionalCompletionEntries(input, 100);
  assert.equal(entries.length, COMPLETION_FAST_FIRST_PAINT_LIMIT);
  assert.deepEqual(entries.map((entry) => entry.number), input.slice(0, 25).map((entry) => entry.number));
  for (const entry of entries) {
    assert.equal(entry.resolutionPending, true);
    assert.equal(entry.status, 'Resolving…');
    assert.equal(entry.commit, null);
    assert.equal(entry.finalState, null);
    assert.equal(entry.terminalReason.state, 'RESOLVING');
    assert.equal(entry.notes, '');
  }
});

test('#5634 rebuild instrumentation is one structured summary line', () => {
  const line = formatCompletionRebuildSummary({
    project: 'orbit', totalMs: 1432, entryCount: 925, gitVerdictMs: 811,
    workerBuildMs: 402, mainThreadHandoffMs: 11, path: 'full',
  });
  assert.equal(line.split(/\r?\n/).length, 1);
  assert.match(line, /rebuild_summary project=orbit total_ms=1432 entries_processed=925 git_verdict_ms=811/);
});

test('#5634 dashboard renders entries during warmup and preserves one ticker', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const warmupSetter = dashboard.slice(
    dashboard.indexOf('function _pdSetCompletionWarmup'),
    dashboard.indexOf('function _pdClearCompletionWarmup'),
  );
  const refresh = dashboard.slice(
    dashboard.indexOf('async function loadPdCompletionsContent'),
    dashboard.indexOf('async function requestArchiveGrooming'),
  );
  assert.match(warmupSetter, /startedAt:\s*prior\?\.startedAt\s*\|\|\s*warmup\.startedAt/);
  assert.match(warmupSetter, /if \(!state\.ticker\)/);
  assert.doesNotMatch(warmupSetter, /clearInterval\(prior\.ticker\)/);
  assert.match(refresh, /const isWarming = freshResult\?\.data\?\.warming === true/);
  assert.match(refresh, /const liveQueueRaw = isWarming \? null : await liveQueueRequest/);
  assert.doesNotMatch(refresh, /const \[freshResult, liveQueueRaw\] = await Promise\.all/);
  assert.doesNotMatch(refresh, /if \(freshResult\?\.data\?\.warming === true\)[\s\S]*?return;/);
  assert.match(dashboard, /bold-completions-__refreshing/);
  assert.match(dashboard, /entry\?\.resolutionPending === true/);
});

test('#5634 completions route uses the bounded active-log path before verdict attachment', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const route = server.slice(
    server.indexOf("app.get('/completions/:project'"),
    server.indexOf("app.post('/completions/:project/refresh'"),
  );
  const warmingBranch = route.slice(route.indexOf("projectionSnapshot?.availability === 'warming'"), route.indexOf('const number ='));
  assert.match(warmingBranch, /parseActiveOnly\(logPath, \{ limit: fastLimit \}\)/);
  assert.match(warmingBranch, /buildProvisionalCompletionEntries\(activeEntries, fastLimit\)/);
  assert.match(warmingBranch, /await _attachCompletionAgentLogAvailability\(slug, provisionalEntries\)/);
  assert.doesNotMatch(warmingBranch, /_attachTerminalReasons|_attachTerminalCardEvidence|_attachCompletionChecks|getProjectionForReadAsync/);
  assert.doesNotMatch(warmingBranch, /status\(503\)/);

  const firstPaintBranch = route.slice(route.indexOf('if (firstPaint)'), route.indexOf('const number ='));
  assert.match(firstPaintBranch, /await _attachCompletionAgentLogAvailability\(slug, firstPaintEntries\)/);
  assert.match(firstPaintBranch, /firstPaintEntries\.map\(completionListEntry\)/);
});
