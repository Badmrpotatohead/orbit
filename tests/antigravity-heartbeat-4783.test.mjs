import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AGY_HEARTBEAT_SOURCE_COMMIT,
  AGY_HEARTBEAT_SOURCE_PROMPT_LOG,
  AGY_HEARTBEAT_SOURCE_RAW_PTY,
  resolveAntigravityHeartbeatActivity,
} from '../src/antigravity-heartbeat.js';

const NOW = Date.parse('2026-07-08T12:00:00.000Z');
const STALL_TIMEOUT_MS = 5 * 60 * 1000;
const STALE_ACTIVITY_MS = NOW - (10 * 60 * 1000);

function agyRow(overrides = {}) {
  return {
    id: 8508,
    project: 'orbit',
    started_at: new Date(STALE_ACTIVITY_MS).toISOString(),
    created_at: new Date(STALE_ACTIVITY_MS - 60_000).toISOString(),
    metadata: JSON.stringify({ launchRunner: 'antigravity' }),
    ...overrides,
  };
}

test('log-file growth alone resets antigravity staleness', () => {
  const result = resolveAntigravityHeartbeatActivity({
    row: agyRow(),
    nowMs: NOW,
    activityMs: STALE_ACTIVITY_MS,
    stallTimeoutMs: STALL_TIMEOUT_MS,
    promptLogStats: [{ path: 'prompt.log', previousSize: 800, size: 1200, mtimeMs: NOW - 30_000 }],
    commits: [],
  });

  assert.equal(result.active, true);
  assert.equal(result.source, AGY_HEARTBEAT_SOURCE_PROMPT_LOG);
});

test('commit-in-window alone resets antigravity staleness', () => {
  const result = resolveAntigravityHeartbeatActivity({
    row: agyRow(),
    nowMs: NOW,
    activityMs: STALE_ACTIVITY_MS,
    stallTimeoutMs: STALL_TIMEOUT_MS,
    promptLogStats: [],
    commits: [{ hash: 'abc1234', committedAt: new Date(NOW - 45_000).toISOString() }],
  });

  assert.equal(result.active, true);
  assert.equal(result.source, AGY_HEARTBEAT_SOURCE_COMMIT);
});

test('raw PTY bytes alone reset antigravity staleness', () => {
  const result = resolveAntigravityHeartbeatActivity({
    row: agyRow(),
    entry: {
      runner: 'antigravity',
      _ptyMode: true,
      _agyRawPtyBytes: 4096,
      _agyRawPtyActivityMs: NOW - 15_000,
    },
    nowMs: NOW,
    activityMs: STALE_ACTIVITY_MS,
    stallTimeoutMs: STALL_TIMEOUT_MS,
    promptLogStats: [],
    commits: [],
  });

  assert.equal(result.active, true);
  assert.equal(result.source, AGY_HEARTBEAT_SOURCE_RAW_PTY);
});

test('all-silent antigravity run stays stale', () => {
  const result = resolveAntigravityHeartbeatActivity({
    row: agyRow(),
    entry: {
      runner: 'antigravity',
      _ptyMode: true,
      _agyRawPtyBytes: 4096,
      _agyRawPtyActivityMs: NOW - (8 * 60 * 1000),
    },
    nowMs: NOW,
    activityMs: STALE_ACTIVITY_MS,
    stallTimeoutMs: STALL_TIMEOUT_MS,
    promptLogStats: [{ path: 'prompt.log', size: 1200, mtimeMs: NOW - (8 * 60 * 1000) }],
    commits: [{ hash: 'abc1234', committedAt: new Date(NOW - (8 * 60 * 1000)).toISOString() }],
  });

  assert.equal(result.active, false);
});
