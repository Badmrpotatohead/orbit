import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';

import {
  COORDINATOR_SUBTASK_PUSH_REFUSAL,
  coordinatorSubtaskPushFailure,
} from '../src/coordinator-push-gate.js';
import { getRecordedRunCommitOwner } from '../src/run-commit-record.js';

test('server-side coordinator push gate refuses a subtask even when no-verify is requested', () => {
  const failure = coordinatorSubtaskPushFailure(
    { id: 12573, content: 'child work', coordinator_id: 64 },
    { commit: 'ef24194aeabeaa0878c89c2c6147a29e14d94d57', noVerify: true },
  );
  assert.equal(failure.code, 'COORDINATOR_SUBTASK_PUSH_REFUSED');
  assert.equal(failure.noVerifyIgnored, true);
  assert.equal(failure.statusMessage, COORDINATOR_SUBTASK_PUSH_REFUSAL);
  assert.match(failure.statusMessage, /coordinator merge is the integration path/);
});

test('coordinator push gate leaves ordinary and coordinator parent rows alone', () => {
  assert.equal(coordinatorSubtaskPushFailure({ id: 1, content: 'ordinary', coordinator_id: null }), null);
  assert.equal(coordinatorSubtaskPushFailure({ id: 2, content: 'COORDINATOR EXECUTION: parent', coordinator_id: 64 }), null);
});

test('run-commit attribution resolves a coordinator child row for the server gate', () => {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (id INTEGER PRIMARY KEY, content TEXT, coordinator_id INTEGER, project TEXT);
    CREATE TABLE prompt_run_commits (
      id INTEGER PRIMARY KEY, queue_row_id INTEGER, project TEXT, commit_hash TEXT
    );
  `);
  db.prepare('INSERT INTO prompts (id, content, coordinator_id, project) VALUES (12573, ?, 64, ?)').run('child', 'orbit');
  db.prepare('INSERT INTO prompt_run_commits (queue_row_id, project, commit_hash) VALUES (12573, ?, ?)').run('orbit', 'ef24194aeabeaa0878c89c2c6147a29e14d94d57');
  const row = getRecordedRunCommitOwner(db, { project: 'orbit', commitHash: 'EF24194AEABEAA0878C89C2C6147A29E14D94D57' });
  assert.equal(row?.id, 12573);
  assert.equal(coordinatorSubtaskPushFailure(row, { noVerify: true })?.code, 'COORDINATOR_SUBTASK_PUSH_REFUSED');
  db.close();
});

test('a server-side receive gate refuses a subtask worktree push even with no-verify', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-7928-push-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, 'origin.git');
  const repo = join(root, 'subtask');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q', '--bare', '-b', 'master', origin], { cwd: root, windowsHide: true });
  execFileSync('git', ['init', '-q', '-b', 'master', repo], { cwd: root, windowsHide: true });
  const git = (...args) => execFileSync('git', ['-c', 'user.email=fixture@example.invalid', '-c', 'user.name=Fixture', '-c', 'core.hooksPath=.git/no-hooks', ...args], { cwd: repo, encoding: 'utf8', windowsHide: true });
  writeFileSync(join(repo, 'subtask.txt'), 'complete\n');
  git('add', 'subtask.txt');
  git('commit', '-q', '-m', '[Orbit] Prompt #7928 — coordinator child');
  git('remote', 'add', 'origin', origin);
  git('push', '-q', 'origin', 'HEAD:master');
  const baseline = String(git('rev-parse', 'HEAD')).trim();

  const hookPath = join(origin, 'hooks', 'pre-receive');
  const moduleUrl = new URL('../src/coordinator-push-gate.js', import.meta.url).href;
  writeFileSync(hookPath, `#!/bin/sh\nnode --input-type=module -e "import { coordinatorSubtaskPushFailure } from '${moduleUrl}'; const failure = coordinatorSubtaskPushFailure({ id: 12573, content: 'child', coordinator_id: 64 }, { noVerify: true }); if (failure) { console.error(failure.statusMessage); process.exit(1); }"\n`);
  try { chmodSync(hookPath, 0o700); } catch { /* Windows Git uses the hook file directly. */ }
  writeFileSync(join(repo, 'subtask.txt'), 'complete and still local\n');
  git('add', 'subtask.txt');
  git('commit', '-q', '-m', '[Orbit] Prompt #7928 — coordinator child update');
  let error;
  try {
    git('push', '--no-verify', 'origin', 'HEAD:master');
  } catch (caught) {
    error = caught;
  }
  assert.ok(error, 'the server-side receive gate must refuse the bypassed client hook');
  assert.match(`${error?.stdout || ''}${error?.stderr || ''}`, /coordinator merge is the integration path/);
  assert.equal(String(execFileSync('git', ['--git-dir', origin, 'rev-parse', 'master'], { encoding: 'utf8', windowsHide: true })).trim(), baseline);
});
