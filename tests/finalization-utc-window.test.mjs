// UTC run-window regression (canary q9596, 2026-07-18).
//
// SQLite CURRENT_TIMESTAMP stores bare UTC strings ('YYYY-MM-DD HH:MM:SS').
// `new Date(bare)` parses them as LOCAL time, so on a UTC-4 machine every
// run-window computed that way starts four hours in the future — the #5443c
// window scan could never contain any commit, git-finalize stayed blind, and
// Orbit wrote a synthetic Partial log entry that outvoted the agent's honest
// Shipped entry. These tests pin the UTC-safe parser and statically forbid the
// bare pattern in server.js's window computations.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { timestampMs } from '../src/canonical-completion-resolver.js';

test('bare SQLite timestamp parses as UTC, not local', () => {
  assert.equal(timestampMs('2026-07-18 14:32:00'), Date.UTC(2026, 6, 18, 14, 32, 0));
});

test('bare timestamp with fractional seconds parses as UTC', () => {
  assert.equal(timestampMs('2026-07-18 14:32:00.500'), Date.UTC(2026, 6, 18, 14, 32, 0, 500));
});

test('ISO strings with zone markers pass through unchanged', () => {
  assert.equal(timestampMs('2026-07-18T14:32:00Z'), Date.UTC(2026, 6, 18, 14, 32, 0));
  assert.equal(timestampMs('2026-07-18T10:32:00-04:00'), Date.UTC(2026, 6, 18, 14, 32, 0));
});

test('q9596 replay: a commit 17 minutes into the run falls INSIDE a UTC-parsed window', () => {
  // Real values from the failed canary: started 14:32 UTC, committed 14:49 UTC.
  const startMs = timestampMs('2026-07-18 14:32:47');
  const commitMs = Date.UTC(2026, 6, 18, 14, 49, 59);
  assert.ok(commitMs >= startMs, 'commit must be inside the window under UTC parsing');
  // The buggy local parse put the window start 4h ahead on a UTC-4 machine:
  const buggyStart = new Date('2026-07-18 14:32:47').getTime();
  if (new Date().getTimezoneOffset() !== 0) {
    assert.ok(commitMs < buggyStart, 'sanity: the local-parse bug excluded this commit (non-UTC machine)');
  }
});

test('_getCommitsInWindow uses the async git reader, not the cache-only sync reader', () => {
  // _recentCommitsSync never launches git — it serves the last async snapshot
  // and returns [] until one exists. The window scan filtered an empty list on
  // every finalization (canary q9600). The scan must await _recentCommitsAsync.
  const serverPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.js');
  const src = readFileSync(serverPath, 'utf8');
  const fnStart = src.indexOf('async function _getCommitsInWindow(');
  assert.notEqual(fnStart, -1, '_getCommitsInWindow not found');
  const body = src.slice(fnStart, src.indexOf('\n  }', fnStart));
  assert.ok(body.includes('_recentCommitsAsync('), 'must await _recentCommitsAsync');
  assert.ok(!body.includes('_recentCommitsSync('), 'must not read the cache-only sync variant');
});

test('server.js window computations never use bare new Date(row.started_at/completed_at)', () => {
  const serverPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.js');
  const src = readFileSync(serverPath, 'utf8');
  const bad = src.match(/new Date\(row\??\.\s*(started_at|completed_at)\)/g) || [];
  assert.deepEqual(bad, [], `bare local-time parse of row timestamps found: ${bad.join(', ')} — use dbTimestampMs`);
});

test('every git finalizer uses the shared run-window helper and the HEAD-only attribution pattern is gone', () => {
  const serverPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.js');
  const src = readFileSync(serverPath, 'utf8');
  assert.match(src, /async function _attributePromptCommitFromRunWindow\(/);
  assert.equal((src.match(/commitBelongsToPrompt\(/g) || []).length, 0, 'server finalizers must not classify from a single HEAD commit');
  const gitVerdictStart = src.indexOf('async function _finalizeQueueStatusThroughGitVerdict(');
  const gitVerdictBody = src.slice(gitVerdictStart, gitVerdictStart + 14000);
  assert.match(gitVerdictBody, /_attributePromptCommitFromRunWindow\(/, 'shared git-verdict chokepoint must scan the run window');
});

test('all report-bearing finalization routes gather evidence before coordinator publication', () => {
  const serverPath = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.js');
  const src = readFileSync(serverPath, 'utf8');
  for (const route of ['process-exit-pre-lock', 'terminal-failure-pre-lock', 'stall-recovery:']) {
    assert.ok(src.includes(route), `missing ingestion route ${route}`);
  }
  const parkedStart = src.indexOf('function _markPtyParkedAndScheduleCompletion');
  const parkedEnd = src.indexOf('Coordinator subtask output ring buffers', parkedStart);
  const parkedDetector = src.slice(parkedStart, parkedEnd);
  assert.ok(parkedStart >= 0 && parkedEnd > parkedStart, 'parked evidence detector missing');
  assert.doesNotMatch(parkedDetector, /_ensureTerminalReportRecovery|_appendCompletionEntry|_finalizeQueueStatusThroughGitVerdict/,
    'parked detection must gather evidence without becoming a publication route');
  assert.match(src, /stream-latch persisted agent_report evidence/);
  assert.match(src, /completion evidence unavailable — FINALIZING timeout owns terminal publication/);
  assert.match(src, /if \(!upstreamPushRequired\(publishPolicy\)\)/, 'commit-only push must be a no-op');
});
