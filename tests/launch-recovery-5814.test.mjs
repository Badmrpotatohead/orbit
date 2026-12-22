import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanupExpiredLaunchLease } from '../src/queue.js';

test('#5814 cleanupExpiredLaunchLease releases same-process lease when hasLiveProcess returns false', () => {
  const row = {
    id: 10091,
    prompt_number: 5802,
    project: 'orbit',
    status: 'launching',
    claimed_by: String(process.pid),
    lease_started_at: new Date(Date.now() - 15 * 60 * 1000).toISOString(),
  };

  let releasedSession = null;
  const result = cleanupExpiredLaunchLease(row, {
    inspect: () => ({
      state: 'valid',
      verified: true,
      data: {
        pid: process.pid,
        source: 'queue',
        promptId: 10091,
        createdAt: Date.now() - 15 * 60 * 1000,
      },
    }),
    pidAlive: () => true,
    release: (sessionId) => {
      releasedSession = sessionId;
      return true;
    },
    hasLiveProcess: () => false,
  });

  assert.equal(result.cleaned, true);
  assert.equal(result.reason, 'killed-and-released');
  assert.equal(releasedSession, 'orbit--q10091');
});

test('#5814 cleanupExpiredLaunchLease retains same-process lease when hasLiveProcess returns true', () => {
  const row = {
    id: 10092,
    prompt_number: 5803,
    project: 'orbit',
    status: 'launching',
    claimed_by: String(process.pid),
    lease_started_at: new Date(Date.now() - 15 * 60 * 1000).toISOString(),
  };

  let releasedSession = null;
  const result = cleanupExpiredLaunchLease(row, {
    inspect: () => ({
      state: 'valid',
      verified: true,
      data: {
        pid: process.pid,
        source: 'queue',
        promptId: 10092,
        createdAt: Date.now() - 15 * 60 * 1000,
      },
    }),
    pidAlive: () => true,
    release: (sessionId) => {
      releasedSession = sessionId;
      return true;
    },
    hasLiveProcess: () => true,
  });

  assert.equal(result.cleaned, false);
  assert.equal(result.reason, 'self-owned-lock');
  assert.equal(releasedSession, null);
});
