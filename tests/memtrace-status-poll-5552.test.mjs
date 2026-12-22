import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  createMemtraceStatusFallbackBackoff,
  isWindowlessMemtraceStatusCommand,
  summarizeMemtraceRepos,
} from '../src/memtrace-status-poll.js';

test('/api/repos summary preserves panel totals, last indexed time, and active project', () => {
  const status = summarizeMemtraceRepos({ repos: [
    { repo_id: 'orbit', path: 'C:\\Sivants Projects\\Orbit', node_count: 120, edge_count: 300, last_indexed_at: '2026-07-18T10:00:00.000Z' },
    { repo_id: 'other', path: 'C:\\Sivants Projects\\Other', node_count: 30, edge_count: 45, last_indexed_at: '2026-07-19T11:00:00.000Z' },
  ] }, { projectRoot: 'C:\\Sivants Projects\\Orbit' });

  assert.deepEqual(status, {
    state: 'indexed',
    nodeCount: 150,
    edgeCount: 345,
    lastIndexedAt: '2026-07-19T11:00:00.000Z',
    activeProject: 'orbit',
    repoCount: 2,
  });
});

test('daemon-down fallback backs off instead of spawning every poll', () => {
  const backoff = createMemtraceStatusFallbackBackoff({ baseDelayMs: 300_000, maxDelayMs: 1_800_000 });
  assert.deepEqual(backoff.claimFallback(1_000), { allowed: true, retryAfterMs: 300_000, failures: 1 });
  assert.equal(backoff.claimFallback(31_000).allowed, false);
  assert.equal(backoff.claimFallback(301_000).allowed, true);
  assert.equal(backoff.snapshot(301_000).retryAfterMs, 600_000);
  backoff.noteHttpSuccess();
  assert.deepEqual(backoff.snapshot(901_000), { failures: 0, nextAttemptAt: 0, retryAfterMs: 0 });
});

test('Windows fallback rejects Electron and only permits native memtrace.exe', () => {
  const electron = 'C:\\Orbit\\node_modules\\electron\\dist\\electron.exe';
  assert.equal(isWindowlessMemtraceStatusCommand(electron, { platform: 'win32', electronExecPath: electron }), false);
  assert.equal(isWindowlessMemtraceStatusCommand('C:\\Orbit\\Orbit.exe', { platform: 'win32', electronExecPath: electron }), false);
  assert.equal(isWindowlessMemtraceStatusCommand('C:\\Tools\\memtrace.exe', { platform: 'win32', electronExecPath: electron }), true);
});

test('main-process poll uses /api/repos and does not spawn Electron for steady-state status', () => {
  const source = readFileSync(new URL('../electron/main.js', import.meta.url), 'utf8');
  const start = source.indexOf('async function _pollMemtraceStatus()');
  const end = source.indexOf('async function startImageStudio()', start);
  const poll = source.slice(start, end);
  assert.match(poll, /_readMemtraceReposStatus/);
  assert.doesNotMatch(poll, /_probeMemtraceHealth/);
  assert.doesNotMatch(poll, /_spawnMemtraceCli\(\['status', '--json'\]/);
  assert.match(poll, /30_000/);
});
