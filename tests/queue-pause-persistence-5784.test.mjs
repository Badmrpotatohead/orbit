import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import {
  claimPromptForRunnerWithDb,
  getQueueProjectPauseStateWithDb,
  listQueueProjectPauseStatesWithDb,
  setQueueProjectPauseStateWithDb,
} from '../src/queue.js';

function openFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-pause-5784-'));
  const path = join(dir, 'queue.db');
  const db = new Database(path);
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      metadata TEXT,
      coordinator_id INTEGER,
      cwd_override TEXT,
      sandbox_session_id TEXT,
      claimed_by TEXT,
      launch_state TEXT,
      launch_stage TEXT,
      launch_stage_started_at TEXT,
      launch_stage_deadline_at TEXT,
      launch_stage_reason TEXT,
      lease_started_at TEXT,
      launch_attempt_id TEXT,
      source_queue_id INTEGER,
      expected_worktree TEXT,
      owner_pid INTEGER,
      owner_session_id TEXT,
      state_entered_at TEXT,
      state_deadline_at TEXT,
      next_recheck_at TEXT,
      started_at TEXT,
      completed_at TEXT,
      error TEXT,
      stderr TEXT
    );
  `);
  return { db, path, dir };
}

test('project user pause survives reopening queue.db and system recovery leaves it paused', () => {
  const fixture = openFixture();
  try {
    setQueueProjectPauseStateWithDb(fixture.db, 'orbit', {
      userPaused: true,
      userReason: { type: 'user-pause', reason: 'dirty tree', pauseSource: 'user-pause' },
      source: 'pause-api',
    });
    fixture.db.close();

    const reopened = new Database(fixture.path);
    try {
      const restored = getQueueProjectPauseStateWithDb(reopened, 'orbit');
      assert.equal(restored.paused, true);
      assert.equal(restored.userPaused, true);
      assert.equal(restored.reason.reason, 'dirty tree');

      setQueueProjectPauseStateWithDb(reopened, 'orbit', {
        systemPaused: true,
        systemReason: { type: 'commit-quarantine', reason: 'unsafe commit' },
        source: 'quarantine',
      });
      setQueueProjectPauseStateWithDb(reopened, 'orbit', {
        systemPaused: false,
        systemReason: null,
        source: 'quarantine-recovery',
      });
      const afterRecovery = getQueueProjectPauseStateWithDb(reopened, 'orbit');
      assert.equal(afterRecovery.userPaused, true);
      assert.equal(afterRecovery.systemPaused, false);
      assert.equal(afterRecovery.paused, true);
    } finally {
      reopened.close();
    }
  } finally {
    try { fixture.db.close(); } catch { /* already closed */ }
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('atomic claim blocks a project pause and resumes only after explicit user unpause', () => {
  const fixture = openFixture();
  try {
    fixture.db.prepare("INSERT INTO prompts (id, project, status) VALUES (1, 'orbit', 'pending')").run();
    setQueueProjectPauseStateWithDb(fixture.db, 'orbit', {
      userPaused: true,
      userReason: { type: 'user-pause', reason: 'manual', pauseSource: 'user-pause' },
      source: 'pause-api',
    });
    assert.equal(claimPromptForRunnerWithDb(fixture.db, 1, { source: 'queue-runner' }).reason, 'project-pause');
    assert.equal(fixture.db.prepare('SELECT status FROM prompts WHERE id = 1').get().status, 'pending');

    setQueueProjectPauseStateWithDb(fixture.db, 'orbit', { userPaused: false, source: 'pause-api' });
    assert.equal(claimPromptForRunnerWithDb(fixture.db, 1, { source: 'queue-runner' }).ok, true);
  } finally {
    fixture.db.close();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('project pause listing exposes only active user or system pauses for boot restore', () => {
  const fixture = openFixture();
  try {
    setQueueProjectPauseStateWithDb(fixture.db, 'paused-user', { userPaused: true, source: 'pause-api' });
    setQueueProjectPauseStateWithDb(fixture.db, 'paused-system', { systemPaused: true, source: 'quarantine' });
    setQueueProjectPauseStateWithDb(fixture.db, 'resumed', { userPaused: false, systemPaused: false, source: 'resume' });
    assert.deepEqual(listQueueProjectPauseStatesWithDb(fixture.db).map(row => row.project), ['paused-system', 'paused-user']);
  } finally {
    fixture.db.close();
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});
