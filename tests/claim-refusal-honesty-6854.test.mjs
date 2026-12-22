// The claim CAS matching nothing proves one predicate was false — not a race.
// These assertions keep the refusal explainer aligned with the live predicates.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { _describeUnmatchedClaimPredicate } from '../src/queue.js';

const ROOT = resolve(import.meta.dirname, '..');

function fixture() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL DEFAULT 'orbit',
      status TEXT NOT NULL DEFAULT 'pending',
      metadata TEXT,
      sandbox_session_id TEXT,
      next_recheck_at TEXT
    );
    CREATE TABLE prompt_launch_attempts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_row_id INTEGER NOT NULL,
      launch_attempt_id TEXT NOT NULL,
      state TEXT NOT NULL,
      owner_pid INTEGER,
      owner_boot_id TEXT
    );
  `);
  return db;
}

const CUTOFF = '2026-08-31T05:00:00.000Z';
const before = (db, id) => db.prepare('SELECT * FROM prompts WHERE id = ?').get(id);

test('an unsettled launch attempt is named with its owner', () => {
  const db = fixture();
  db.prepare('INSERT INTO prompts (id, status) VALUES (2, ?)').run('pending');
  db.prepare('INSERT INTO prompt_launch_attempts (queue_row_id, launch_attempt_id, state, owner_pid, owner_boot_id) VALUES (2, ?, ?, ?, ?)')
    .run('attempt-a', 'settling', 4242, 'boot-1');
  const verdict = _describeUnmatchedClaimPredicate(db, before(db, 2), 2, CUTOFF);
  assert.equal(verdict?.reason, 'launch-attempt-unsettled');
  assert.match(verdict.detail, /attempt-a/);
  assert.match(verdict.detail, /4242/);
});

test('a future recheck time is named with its timestamp', () => {
  const db = fixture();
  db.prepare('INSERT INTO prompts (id, status, next_recheck_at) VALUES (3, ?, ?)').run('retrying', '2026-08-31T06:00:00.000Z');
  const verdict = _describeUnmatchedClaimPredicate(db, before(db, 3), 3, CUTOFF);
  assert.equal(verdict?.reason, 'recheck-not-due');
  assert.match(verdict.detail, /2026-08-31T06:00:00\.000Z/);
});

test('a busy sandbox session names the row that holds it', () => {
  const db = fixture();
  db.prepare('INSERT INTO prompts (id, status, sandbox_session_id) VALUES (4, ?, ?)').run('pending', 'sbx-9');
  db.prepare('INSERT INTO prompts (id, status, sandbox_session_id) VALUES (5, ?, ?)').run('running', 'sbx-9');
  const verdict = _describeUnmatchedClaimPredicate(db, before(db, 4), 4, CUTOFF);
  assert.equal(verdict?.reason, 'sandbox-session-busy');
  assert.match(verdict.detail, /q5/);
});

test('a non-claimable status is named before anything else', () => {
  const db = fixture();
  db.prepare('INSERT INTO prompts (id, status) VALUES (6, ?)').run('launching');
  const verdict = _describeUnmatchedClaimPredicate(db, before(db, 6), 6, CUTOFF);
  assert.equal(verdict?.reason, 'status-not-claimable');
  assert.match(verdict.detail, /launching/);
});

test('a genuinely satisfiable row returns null so a real race can be reported', () => {
  const db = fixture();
  db.prepare('INSERT INTO prompts (id, status) VALUES (7, ?)').run('pending');
  assert.equal(_describeUnmatchedClaimPredicate(db, before(db, 7), 7, CUTOFF), null);
});

test('the invented race reason is gone from the claim path', () => {
  const source = readFileSync(resolve(ROOT, 'src', 'queue.js'), 'utf8');
  const live = source.split('\n').filter(line => !line.trim().startsWith('//')).join('\n');
  assert.equal(
    /'claim-race-or-sandbox-conflict'/.test(live),
    false,
    'the claim path must not name a race it never checked',
  );
});

test('the retired retry fence is absent from both claim CAS and refusal description', () => {
  const source = readFileSync(resolve(ROOT, 'src', 'queue.js'), 'utf8');
  const start = source.indexOf('export function _describeUnmatchedClaimPredicate');
  const end = source.indexOf('function _replaceDependsOnInContent', start);
  assert.doesNotMatch(source.slice(start, end), /retryFence|retry-fence/);
});
