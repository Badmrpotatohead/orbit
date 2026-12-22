import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import {
  COMPLETION_LOG_MISSING_ENTRY_CLASS,
  DEFAULT_COMPLETION_LOG_ACCOUNTING_CUTOFF,
  reconcileCompletionLogAccounting,
  recordTerminalCompletionLogDisposition,
} from '../src/completion-log-accounting.js';

test('completion-log accounting excludes pre-cutoff rows while preserving newer completed or partial missing entries', () => {
  const records = [];
  const result = reconcileCompletionLogAccounting({
    project: 'orbit',
    rows: [
      { id: 1, prompt_number: '5000', status: 'completed', created_at: '2026-05-31T23:59:59.999Z' },
      { id: 2, prompt_number: '6432', status: 'completed', created_at: '2026-08-16T12:00:00.000Z' },
      { id: 3, prompt_number: '6433', status: 'partial', created_at: '2026-08-16T12:00:00.000Z' },
    ],
    content: '',
    cutoff: DEFAULT_COMPLETION_LOG_ACCOUNTING_CUTOFF,
    record: (row, flags, classes) => records.push({ row, flags, classes }),
  });

  assert.equal(result.checked, 2);
  assert.deepEqual(result.numbers, ['#6432', '#6433']);
  // #7189: the flag is retired — every reconciled row is recorded with an
  // empty flags list (never re-raised), which is what resolves any flag of
  // this class still open from before the retirement.
  assert.equal(records.find(item => item.row.id === 1).flags.length, 0);
  assert.deepEqual(records.find(item => item.row.id === 1).classes, [COMPLETION_LOG_MISSING_ENTRY_CLASS]);
  assert.equal(records.find(item => item.row.id === 2).flags.length, 0);
  assert.deepEqual(records.find(item => item.row.id === 2).classes, [COMPLETION_LOG_MISSING_ENTRY_CLASS]);
  assert.equal(records.find(item => item.row.id === 3).flags.length, 0);
  assert.deepEqual(records.find(item => item.row.id === 3).classes, [COMPLETION_LOG_MISSING_ENTRY_CLASS]);
});

test('the event completion-log reconcile delegates its date-bounded family read to the projection worker', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const worker = readFileSync(new URL('../src/completion-projection-worker.js', import.meta.url), 'utf8');
  const start = server.indexOf('async function _publishCompletionLogReconcile(slug');
  const end = server.indexOf('const _requestCompletionLogReconcile', start);
  const accountingQuery = server.slice(start, end);

  assert.match(accountingQuery, /await reconcileCompletionLogAccountingOffThread\(/);
  assert.equal((accountingQuery.match(/await reconcileCompletionLogAccountingOffThread\(/g) || []).length, 1);
  assert.doesNotMatch(accountingQuery, /readCompletionLogAccountingContent|p\.content|p\.metadata/);
  assert.match(worker, /datetime\(p\.created_at\) >= datetime\(\?\)/);
  assert.match(worker, /p\.status IN \('completed', 'partial'\)/);
  assert.match(worker, /f\.class = \?/);
  assert.match(worker, /f\.resolved_at IS NULL/);
  assert.match(worker, /readCompletionLogAccountingContent\(logPath\)/);
  assert.match(accountingQuery, /_isoProjectCompletionEntries\(\{/);
  assert.match(accountingQuery, /filesChanged: integration\.changedPaths \|\| integration\.verification\?\.changedPaths \|\| \[\]/);
  assert.doesNotMatch(accountingQuery, /await _isoProjectCompletionEntry\(/);
  assert.equal((accountingQuery.match(/await _isoProjectCompletionEntries\(/g) || []).length, 1);
  assert.match(accountingQuery, /before=\$\{beforeMissing\}; after=\$\{afterMissing\}/);
  assert.match(server, /await completionLogFamilyHasPromptOffThread\(/);
  assert.doesNotMatch(server, /readCompletionLogAccountingContent/);
});

const missingRows = [
  { id: 680, project: 'orbit', prompt_number: '6361', status: 'completed', report_status: 'Partial' },
  { id: 681, project: 'orbit', prompt_number: '6364', status: 'completed', report_status: 'Shipped' },
  { id: 682, project: 'orbit', prompt_number: '6368', status: 'completed', report_status: 'Shipped' },
  { id: 683, project: 'orbit', prompt_number: '6370', status: 'completed', report_status: 'Shipped' },
  { id: 685, project: 'orbit', prompt_number: '6372', status: 'completed', report_status: 'Shipped' },
];

const backfillRows = [
  '| #6372 | ✅ | Expose MCP endpoint identity | b40274e48 | 2026-08-14 |',
  '| #6370 | ✅ | Separate needs-attention header count | 5972021d2 | 2026-08-14 |',
  '| #6368 | ✅ | Recheck stale-stash concerns | 1e1422fb4 | 2026-08-14 |',
  '| #6364 | ✅ | Report errors through feedback | 330bd5532 | 2026-08-14 |',
  '| #6361 | ⚠️ | Package Image Studio build artifact | 389c70c8a | 2026-08-14 |',
];

test('known Mac recovery drift reports five before the explicit backfill and zero after', () => {
  const repositoryLog = '| #6000 | ✅ | unrelated fixture | abc6000 | 2026-08-01 |\n';
  const recorded = [];
  const logs = [];
  const before = reconcileCompletionLogAccounting({
    project: 'orbit', rows: missingRows, content: repositoryLog, trigger: 'test-before-backfill',
    record: (row, flags) => recorded.push({ row, flags }),
    log: line => logs.push(line),
  });
  assert.deepEqual(before.numbers, ['#6361', '#6364', '#6368', '#6370', '#6372']);
  // #7189: retired — the drift is still reported (numbers/log), but no flag
  // class is ever attached, since every row is recorded with an empty list.
  assert.equal(recorded.every(item => item.flags.length === 0), true);
  assert.match(logs[0], /5 completed rows have no log entry/);
  assert.doesNotMatch(logs[0], /observe-only/);

  const after = reconcileCompletionLogAccounting({
    project: 'orbit', rows: missingRows, content: `${backfillRows.join('\n')}\n${repositoryLog}`,
    trigger: 'test-after-backfill', record: () => {}, log: line => logs.push(line),
  });
  assert.equal(after.missing, 0);
  assert.match(logs[1], /0 completed rows have no log entry/);
  assert.match(backfillRows.at(-1), /#6361 \| ⚠️/);
});

test('a failed log write is logged without raising the retired flag or changing terminal status', () => {
  const row = { id: 9001, project: 'orbit', prompt_number: '6409', status: 'completed' };
  const statusBefore = row.status;
  const records = [];
  const logs = [];
  const disposition = recordTerminalCompletionLogDisposition({
    written: false,
    reason: 'simulated permission denial', project: row.project,
    promptNumber: row.prompt_number, queueRowId: row.id,
    record: (flags, classes) => records.push({ flags, classes }),
    log: line => logs.push(line),
  });
  // #7189: the flag is retired — a failed write is still logged (and any
  // stale open flag of this class still gets resolved via the empty list +
  // scanned class), but no new flag is ever attached.
  assert.equal(disposition.concernRecorded, false);
  assert.equal(records[0].flags.length, 0);
  assert.deepEqual(records[0].classes, [COMPLETION_LOG_MISSING_ENTRY_CLASS]);
  assert.match(logs[0], /DID NOT WRITE — simulated permission denial/);
  assert.match(logs[0], /retired flag not raised/);
  assert.equal(row.status, statusBefore);
});

test('startup recovery no longer skips the DB-only projection marker', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const startup = server.slice(
    server.indexOf('// Phase 3 startup catch-up'),
    server.indexOf('// Retry only integrations explicitly marked transient'),
  );
  assert.doesNotMatch(startup, /worktreeProjection\?\.source === 'db'/);
  assert.match(startup, /_isoProjectCompletionEntry\(\{/);
});
