// #4384 — Tests for the Codex CLI rollout subscription ingester.
//
// These tests use injected temp roots/cursors only. They must never read or
// write the real ~/.codex or ~/.orbit paths.

import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createCodexSubscriptionTailer,
  startCodexSubscriptionIngest,
  _resetCodexSubscriptionIngestSingleton,
} from '../src/codex-subscription-ingest.js';

function freshTmpDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codex-subscription-ingest-${label}-`));
}

function pathsFor(dir) {
  return {
    rootDir: path.join(dir, 'codex-sessions'),
    cursorPath: path.join(dir, 'cursor.json'),
  };
}

function rolloutPath(rootDir, datePath = ['2026', '06', '30'], name = 'rollout-session-1.jsonl') {
  const sessionDir = path.join(rootDir, ...datePath);
  fs.mkdirSync(sessionDir, { recursive: true });
  return path.join(sessionDir, name);
}

function appendLine(filePath, record, { newline = true } = {}) {
  fs.appendFileSync(filePath, JSON.stringify(record) + (newline ? '\n' : ''), 'utf8');
}

function sessionMeta(overrides = {}) {
  return {
    type: 'session_meta',
    payload: {
      id: 'codex-session-1',
      model_provider: 'openai',
      ...overrides,
    },
  };
}

function turnContext(overrides = {}) {
  return {
    type: 'turn_context',
    payload: {
      turn_id: 'turn-1',
      model: 'gpt-5.4-mini',
      ...overrides,
    },
  };
}

function tokenCount(lastTokenUsage, overrides = {}) {
  return {
    timestamp: '2026-08-17T21:49:27.048Z',
    type: 'event_msg',
    payload: {
      type: 'token_count',
      info: {
        last_token_usage: {
          input_tokens: 152222,
          cached_input_tokens: 120000,
          output_tokens: 198,
          reasoning_output_tokens: 31,
          total_tokens: 152420,
          ...lastTokenUsage,
        },
        model_context_window: 400000,
      },
      ...overrides,
    },
  };
}

test('rollout scan records one row per token_count last_token_usage delta', () => {
  const dir = freshTmpDir('basic');
  const p = pathsFor(dir);
  const file = rolloutPath(p.rootDir);
  const rows = [];

  appendLine(file, sessionMeta());
  appendLine(file, turnContext());
  appendLine(file, tokenCount({ input_tokens: 152222, output_tokens: 198, cached_input_tokens: 777, reasoning_output_tokens: 11 }));
  appendLine(file, tokenCount({ input_tokens: 152562, output_tokens: 1567, cached_input_tokens: 888, reasoning_output_tokens: 22 }));

  const tailer = createCodexSubscriptionTailer({ ...p, recordFn: (row) => rows.push(row) });
  tailer.tick();

  assert.equal(rows.length, 2, 'exactly two rows');
  assert.deepEqual(rows.map((row) => row.promptTokens), [152222, 152562]);
  assert.deepEqual(rows.map((row) => row.completionTokens), [198, 1567]);
  assert.deepEqual(rows.map((row) => row.cacheReadInputTokens), [777, 888]);
  for (const row of rows) {
    assert.equal(row.model, 'gpt-5.4-mini');
    assert.equal(row.provider, 'openai');
    assert.equal(row.billingSource, 'subscription');
    assert.equal(row.callType, 'codex_subscription');
    assert.equal(row.agent, 'codex');
    assert.equal(row.usageSource, 'codex-rollout');
    assert.equal(row.sessionId, 'codex-session-1');
    assert.equal(row.ts, Date.parse('2026-08-17T21:49:27.048Z'));
    assert.equal(row.metadata.subscription.modelContextWindow, 400000);
  }
  assert.equal(rows[0].metadata.subscription.reasoningOutputTokens, 11);
  assert.equal(rows[1].metadata.subscription.reasoningOutputTokens, 22);
});

test('unchanged re-scan records nothing; identical adjacent usage is skipped; distinct append records once', () => {
  const dir = freshTmpDir('dedup');
  const p = pathsFor(dir);
  const file = rolloutPath(p.rootDir);
  const rows = [];

  appendLine(file, sessionMeta());
  appendLine(file, turnContext());
  appendLine(file, tokenCount({ input_tokens: 10, cached_input_tokens: 1, output_tokens: 2, reasoning_output_tokens: 3 }));
  appendLine(file, tokenCount({ input_tokens: 20, cached_input_tokens: 4, output_tokens: 5, reasoning_output_tokens: 6 }));

  const tailer = createCodexSubscriptionTailer({ ...p, recordFn: (row) => rows.push(row) });
  tailer.tick();
  assert.equal(rows.length, 2);

  tailer.tick();
  assert.equal(rows.length, 2, 'unchanged re-scan records nothing');

  appendLine(file, tokenCount({ input_tokens: 20, cached_input_tokens: 4, output_tokens: 5, reasoning_output_tokens: 6 }));
  tailer.tick();
  assert.equal(rows.length, 2, 'byte-identical adjacent last_token_usage is skipped');

  appendLine(file, tokenCount({ input_tokens: 21, cached_input_tokens: 4, output_tokens: 5, reasoning_output_tokens: 6 }));
  tailer.tick();
  assert.equal(rows.length, 3, 'distinct append records one new row');
  assert.equal(rows[2].promptTokens, 21);
});

test('partial trailing line is retried without cursor advance until newline completes it', () => {
  const dir = freshTmpDir('partial');
  const p = pathsFor(dir);
  const file = rolloutPath(p.rootDir);
  const rows = [];
  const tailer = createCodexSubscriptionTailer({ ...p, recordFn: (row) => rows.push(row) });

  appendLine(file, sessionMeta());
  appendLine(file, turnContext());
  tailer.tick();
  const cursorAfterContext = tailer._debug.getCursors()[file];

  appendLine(file, tokenCount({ input_tokens: 33, output_tokens: 7 }), { newline: false });
  tailer.tick();

  assert.equal(rows.length, 0);
  assert.equal(tailer._debug.getCursors()[file], cursorAfterContext, 'cursor must not advance past an incomplete line');

  fs.appendFileSync(file, '\n', 'utf8');
  tailer.tick();

  assert.equal(rows.length, 1);
  assert.ok(tailer._debug.getCursors()[file] > cursorAfterContext, 'cursor advances after newline completes the line');
});

test('malformed complete line is skipped and cursor advances to valid following line', () => {
  const dir = freshTmpDir('malformed');
  const p = pathsFor(dir);
  const file = rolloutPath(p.rootDir);
  const rows = [];
  const tailer = createCodexSubscriptionTailer({ ...p, recordFn: (row) => rows.push(row) });

  appendLine(file, sessionMeta());
  appendLine(file, turnContext());
  fs.appendFileSync(file, '{ not json }\n', 'utf8');
  appendLine(file, tokenCount({ input_tokens: 44, output_tokens: 8 }));

  assert.doesNotThrow(() => tailer.tick());
  assert.equal(rows.length, 1);
  assert.ok(tailer._debug.getCursors()[file] > 0, 'cursor advances past malformed complete line');
});

test('multi-file scan keeps provider/session/model state per file', () => {
  const dir = freshTmpDir('multi');
  const p = pathsFor(dir);
  const a = rolloutPath(p.rootDir, ['2026', '06', '30'], 'rollout-a.jsonl');
  const b = rolloutPath(p.rootDir, ['2026', '07', '01'], 'rollout-b.jsonl');
  const rows = [];

  appendLine(a, sessionMeta({ id: 'session-a', model_provider: 'openai' }));
  appendLine(a, turnContext({ model: 'gpt-5.4-mini' }));
  appendLine(a, tokenCount({ input_tokens: 1, output_tokens: 2 }));
  appendLine(b, sessionMeta({ id: 'session-b', model_provider: 'openai' }));
  appendLine(b, turnContext({ model: 'gpt-5.4-codex' }));
  appendLine(b, tokenCount({ input_tokens: 3, output_tokens: 4 }));

  const tailer = createCodexSubscriptionTailer({ ...p, recordFn: (row) => rows.push(row) });
  tailer.tick();

  rows.sort((left, right) => String(left.sessionId).localeCompare(String(right.sessionId)));
  assert.deepEqual(rows.map((row) => row.sessionId), ['session-a', 'session-b']);
  assert.deepEqual(rows.map((row) => row.model), ['gpt-5.4-mini', 'gpt-5.4-codex']);
  assert.deepEqual(rows.map((row) => row.promptTokens), [1, 3]);
});

test('singleton: startCodexSubscriptionIngest does not start two intervals', () => {
  const dir = freshTmpDir('singleton');
  const p = pathsFor(dir);
  _resetCodexSubscriptionIngestSingleton();
  const recordFn = () => {};
  const a = startCodexSubscriptionIngest({ ...p, scanIntervalMs: 3_600_000, recordFn });
  const b = startCodexSubscriptionIngest({ ...p, scanIntervalMs: 3_600_000, recordFn });
  try {
    assert.equal(a, b, 'second start returns the same controller');
  } finally {
    a.stop();
    _resetCodexSubscriptionIngestSingleton();
  }
});
