// #4382 — Tests for the Claude Code subscription transcript ingester.
//
// These tests use injected temp roots/cursors/ledgers only. They must never read
// or write the real ~/.claude or ~/.orbit paths.

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createClaudeSubscriptionTailer,
  startClaudeSubscriptionIngest,
  _resetClaudeSubscriptionIngestSingleton,
} from '../src/claude-subscription-ingest.js';

function freshTmpDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `claude-subscription-ingest-${label}-`));
}

function pathsFor(dir) {
  return {
    rootDir: path.join(dir, 'claude-projects'),
    cursorPath: path.join(dir, 'cursor.json'),
    uuidLedgerPath: path.join(dir, 'uuid-ledger.json'),
  };
}

function sessionPath(rootDir, project = 'C--Sivants-Projects--Orbit', sessionId = 'session-1') {
  const projectDir = path.join(rootDir, project);
  fs.mkdirSync(projectDir, { recursive: true });
  return path.join(projectDir, `${sessionId}.jsonl`);
}

function appendLine(filePath, record, { newline = true } = {}) {
  fs.appendFileSync(filePath, JSON.stringify(record) + (newline ? '\n' : ''), 'utf8');
}

function assistantLine(overrides = {}) {
  return {
    type: 'assistant',
    uuid: 'turn-1',
    sessionId: 'session-1',
    timestamp: '2026-08-17T21:49:27.048Z',
    message: {
      model: 'claude-sonnet-4-6',
      usage: {
        input_tokens: 100,
        output_tokens: 40,
        cache_creation_input_tokens: 7,
        cache_read_input_tokens: 3,
        service_tier: 'standard',
      },
    },
    ...overrides,
  };
}

test('multi-file scan records one row per assistant usage line and ignores non-assistant lines', async () => {
  const dir = freshTmpDir('multi');
  const p = pathsFor(dir);
  const a = sessionPath(p.rootDir, 'proj-a', 'session-a');
  const b = sessionPath(p.rootDir, 'nested\\proj-b', 'session-b');
  const rows = [];

  appendLine(a, assistantLine({ uuid: 'turn-a1', sessionId: 'session-a' }));
  appendLine(a, { type: 'user', uuid: 'user-a1', message: { usage: { input_tokens: 999, output_tokens: 999 } } });
  appendLine(b, assistantLine({
    uuid: 'turn-b1',
    sessionId: 'session-b',
    message: {
      model: 'claude-opus-4-5',
      usage: {
        input_tokens: 5,
        output_tokens: 200,
        cache_creation_input_tokens: 11,
        cache_read_input_tokens: 13,
        service_tier: 'priority',
      },
    },
  }));

  const tailer = createClaudeSubscriptionTailer({ ...p, recordFn: (row) => rows.push(row) });
  await tailer.tick();

  assert.equal(rows.length, 2, 'exactly two assistant usage rows');
  rows.sort((left, right) => String(left.sessionId).localeCompare(String(right.sessionId)));
  assert.deepEqual(rows.map((r) => r.promptTokens), [100, 5]);
  assert.deepEqual(rows.map((r) => r.completionTokens), [40, 200]);
  assert.deepEqual(rows.map((r) => r.model), ['claude-sonnet-4-6', 'claude-opus-4-5']);
  for (const row of rows) {
    assert.equal(row.billingSource, 'subscription');
    assert.equal(row.provider, 'anthropic');
    assert.equal(row.callType, 'claude_subscription');
    assert.equal(row.agent, 'claude-code');
    assert.equal(row.usageSource, 'claude-transcript');
    assert.equal(row.ts, Date.parse('2026-08-17T21:49:27.048Z'));
  }
  assert.equal(rows[0].cacheReadInputTokens, 3, 'cache_read_input_tokens maps to cacheReadInputTokens');
  assert.equal(rows[1].cacheReadInputTokens, 13);
  assert.equal(rows[1].metadata.subscription.cacheCreationInputTokens, 11);
  assert.equal(rows[1].metadata.subscription.serviceTier, 'priority');
});

test('discovery yields before processing transcript records', async () => {
  const dir = freshTmpDir('async-discovery');
  const p = pathsFor(dir);
  const file = sessionPath(p.rootDir, 'proj', 'session-async-discovery');
  const rows = [];
  appendLine(file, assistantLine({ uuid: 'async-discovery-1', sessionId: 'session-async-discovery' }));

  const tailer = createClaudeSubscriptionTailer({ ...p, recordFn: (row) => rows.push(row) });
  const scan = tailer.tick();
  assert.equal(rows.length, 0, 'directory discovery must not synchronously monopolize the caller');
  await scan;
  assert.equal(rows.length, 1);
});

test('unchanged re-scan records nothing; append records exactly one new assistant turn', async () => {
  const dir = freshTmpDir('append');
  const p = pathsFor(dir);
  const file = sessionPath(p.rootDir, 'proj', 'session-append');
  const rows = [];

  appendLine(file, assistantLine({ uuid: 'turn-1', sessionId: 'session-append' }));
  appendLine(file, assistantLine({
    uuid: 'turn-2',
    sessionId: 'session-append',
    message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 5, output_tokens: 200, cache_read_input_tokens: 0 } },
  }));

  const tailer = createClaudeSubscriptionTailer({ ...p, recordFn: (row) => rows.push(row) });
  await tailer.tick();
  assert.equal(rows.length, 2);

  await tailer.tick();
  assert.equal(rows.length, 2, 'unchanged re-scan records nothing');

  appendLine(file, assistantLine({
    uuid: 'turn-3',
    sessionId: 'session-append',
    message: { model: 'claude-haiku-4-5', usage: { input_tokens: 12, output_tokens: 8, cache_read_input_tokens: 4 } },
  }));
  await tailer.tick();

  assert.equal(rows.length, 3, 'append records exactly one new row');
  assert.equal(rows[2].model, 'claude-haiku-4-5');
  assert.equal(rows[2].promptTokens, 12);
  assert.equal(rows[2].completionTokens, 8);
});

test('partial trailing line is retried without cursor advance until newline completes it', async () => {
  const dir = freshTmpDir('partial');
  const p = pathsFor(dir);
  const file = sessionPath(p.rootDir, 'proj', 'session-partial');
  const rows = [];
  const tailer = createClaudeSubscriptionTailer({ ...p, recordFn: (row) => rows.push(row) });

  appendLine(file, assistantLine({ uuid: 'partial-1', sessionId: 'session-partial' }), { newline: false });
  await tailer.tick();

  assert.equal(rows.length, 0);
  assert.equal(tailer._debug.getCursors()[file] || 0, 0, 'cursor must not advance past an incomplete line');

  fs.appendFileSync(file, '\n', 'utf8');
  await tailer.tick();

  assert.equal(rows.length, 1);
  assert.ok(tailer._debug.getCursors()[file] > 0, 'cursor advances after newline completes the line');
});

test('malformed complete line is skipped and cursor advances to valid following line', async () => {
  const dir = freshTmpDir('malformed');
  const p = pathsFor(dir);
  const file = sessionPath(p.rootDir, 'proj', 'session-malformed');
  const rows = [];
  const tailer = createClaudeSubscriptionTailer({ ...p, recordFn: (row) => rows.push(row) });

  fs.appendFileSync(file, '{ not json }\n', 'utf8');
  appendLine(file, assistantLine({ uuid: 'valid-after-malformed', sessionId: 'session-malformed' }));

  await assert.doesNotReject(() => tailer.tick());
  assert.equal(rows.length, 1);
  assert.ok(tailer._debug.getCursors()[file] > 0, 'cursor advances past malformed complete line');
});

test('uuid ledger prevents duplicate recording after cursor reset or file truncation', async () => {
  const dir = freshTmpDir('ledger');
  const p = pathsFor(dir);
  const file = sessionPath(p.rootDir, 'proj', 'session-ledger');
  const rows = [];

  appendLine(file, assistantLine({ uuid: 'dedup-1', sessionId: 'session-ledger' }));
  const first = createClaudeSubscriptionTailer({ ...p, recordFn: (row) => rows.push(row) });
  await first.tick();
  assert.equal(rows.length, 1);

  fs.writeFileSync(p.cursorPath, JSON.stringify({ files: { [file]: 0 } }), 'utf8');
  const second = createClaudeSubscriptionTailer({ ...p, recordFn: (row) => rows.push(row) });
  await second.tick();
  assert.equal(rows.length, 1, 'cursor reset does not re-record a known uuid');

  fs.truncateSync(file, 0);
  appendLine(file, assistantLine({ uuid: 'dedup-1', sessionId: 'session-ledger' }));
  await second.tick();
  assert.equal(rows.length, 1, 'file shrink reset still does not re-record a known uuid');
});

test('singleton: startClaudeSubscriptionIngest does not start two intervals', () => {
  const dir = freshTmpDir('singleton');
  const p = pathsFor(dir);
  _resetClaudeSubscriptionIngestSingleton();
  const recordFn = () => {};
  const a = startClaudeSubscriptionIngest({ ...p, scanIntervalMs: 3_600_000, recordFn });
  const b = startClaudeSubscriptionIngest({ ...p, scanIntervalMs: 3_600_000, recordFn });
  try {
    assert.equal(a, b, 'second start returns the same controller');
  } finally {
    a.stop();
    _resetClaudeSubscriptionIngestSingleton();
  }
});
