import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import Database from 'better-sqlite3';

import {
  scanProjectOperatorConcernRowIds,
  PROJECT_OPERATOR_CONCERN_FIRST_WINDOW_SQL,
  PROJECT_OPERATOR_CONCERN_OLDER_WINDOW_SQL,
} from '../src/operator-concern-query.js';

function metadata(operatorMessages = null, padding = '') {
  return JSON.stringify({ padding, ...(operatorMessages ? { operatorMessages } : {}) });
}

test('operator-concern maintenance scans exactly one bounded id window per invocation', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT NOT NULL, metadata TEXT)');
  const insert = db.prepare('INSERT INTO prompts (id, project, metadata) VALUES (?, ?, ?)');
  const largePadding = 'historical-payload-'.repeat(120);
  db.transaction(() => {
    for (let id = 1; id <= 5_000; id += 1) insert.run(id, 'orbit', metadata(null, largePadding));
    for (let id = 5_001; id <= 5_125; id += 1) {
      insert.run(id, 'orbit', metadata({ 'stale-stash': { evidence: { id } } }, largePadding));
    }
    insert.run(5_126, 'orbit', metadata({ 'files-gate': { evidence: {} } }, largePadding));
    insert.run(5_127, 'other', metadata({ 'stale-stash': { evidence: {} } }, largePadding));
  })();

  const first = scanProjectOperatorConcernRowIds(db, { project: 'orbit', kind: 'stale-stash' });
  assert.equal(first.scanned, 100, 'one invocation may inspect only one fixed-size window');
  assert.equal(first.rowIds.length, 98);
  assert.deepEqual(first.rowIds.slice(0, 2), [5_125, 5_124]);
  assert.ok(first.nextBeforeId > 0);

  const second = scanProjectOperatorConcernRowIds(db, {
    project: 'orbit', kind: 'stale-stash', beforeId: first.nextBeforeId,
  });
  assert.equal(second.scanned, 100);
  assert.equal(second.rowIds.length, 27);
  assert.equal(second.rowIds.at(-1), 5_001);
  assert.ok(second.nextBeforeId > 0, 'the cursor persists until the bounded sweep reaches history end');

  const otherProject = scanProjectOperatorConcernRowIds(db, { project: 'other', kind: 'stale-stash' });
  assert.deepEqual(otherProject.rowIds, [5_127]);
  const otherKind = scanProjectOperatorConcernRowIds(db, { project: 'orbit', kind: 'files-gate' });
  assert.deepEqual(otherKind.rowIds, [5_126]);
  db.close();
});

test('operator-concern query shape has no schema migration or unbounded history loop', () => {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT NOT NULL, metadata TEXT)');
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${PROJECT_OPERATOR_CONCERN_OLDER_WINDOW_SQL}`)
    .all('orbit', '%"stale-stash":%', 10_000, 100)
    .map(row => String(row.detail || ''));
  assert.ok(
    plan.some(detail => /INTEGER PRIMARY KEY \(rowid<\?\)/.test(detail)),
    `expected bounded primary-key window, got: ${plan.join('; ')}`,
  );
  for (const sql of [PROJECT_OPERATOR_CONCERN_FIRST_WINDOW_SQL, PROJECT_OPERATOR_CONCERN_OLDER_WINDOW_SQL]) {
    assert.match(sql, /^\s*SELECT id,/m, 'the projection must return row identity and a scalar eligibility flag only');
    assert.doesNotMatch(sql, /SELECT\s+\*/i);
    assert.match(sql, /ORDER BY id DESC/);
    assert.match(sql, /LIMIT \?/);
    assert.doesNotMatch(sql, /CREATE\s+INDEX/i);
  }
  const queueSource = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
  assert.doesNotMatch(
    queueSource,
    /idx_prompts_project_operator_concerns|ensureProjectOperatorConcernIndex/,
    'queue startup must not build an operator-concern index over historical prompt metadata',
  );
  db.close();
});
