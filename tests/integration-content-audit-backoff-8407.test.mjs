import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { AUDIT_COLUMNS, CONTENT_RETRY_DELAYS_MS, runIntegrationContentAudit } from '../src/integration-content-audit.js';

function fixture(t, count = 1) {
  const db = new Database(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT,
    status TEXT, verdict TEXT, completed_at TEXT, reported_commit_hash TEXT,
    commit_verified_hash TEXT, run_commit_hash TEXT, integrated_commit_hash TEXT,
    integration_method TEXT, ${AUDIT_COLUMNS.map(c => `${c} ${c.endsWith('attempts') ? 'INTEGER' : 'TEXT'}`).join(',')});`);
  const insert = db.prepare(`INSERT INTO prompts(id,project,status,completed_at,reported_commit_hash)
    VALUES (?,'orbit','completed','2026-01-01',?)`);
  for (let id = 1; id <= count; id++) insert.run(id, id.toString(16).padStart(40, 'b'));
  let time = Date.parse('2026-01-01T00:00:00Z');
  let head = 'a'.repeat(40), mode = 'timeout', changedPaths = 'owned.txt\0';
  const calls = [];
  const runGit = async (_cwd, args) => {
    calls.push(args);
    if (args[0] === 'rev-parse') return { status: 0, stdout: head };
    if (args[0] === 'show') return mode === 'timeout'
      ? { status: 1, stderr: 'Git worker pressure / timeout' }
      : { status: 0, stdout: 'diff --git a/owned.txt b/owned.txt\n--- a/owned.txt\n+++ b/owned.txt\n@@ -1 +1 @@\n-old\n+new\n' };
    if (args[0] === 'merge-base') return { status: 1, stdout: '' };
    if (args[0] === 'apply' && args.includes('--reverse')) return { status: mode === 'merged' ? 0 : 1, stdout: '' };
    if (args[0] === 'log') return mode === 'diff-timeout'
      ? { status: 1, stderr: 'timeout' } : { status: 0, stdout: changedPaths };
    return { status: 0, stdout: '' };
  };
  return { db, calls,
    audit: options => runIntegrationContentAudit({ db, projects: { orbit: { path: process.cwd(), canonicalBranch: 'master' } },
      runGit, checkTargets: true, now: () => new Date(time).toISOString(), ...options }),
    row: () => db.prepare('SELECT * FROM prompts WHERE id=1').get(),
    advance: () => { head = head === 'a'.repeat(40) ? 'c'.repeat(40) : 'a'.repeat(40); },
    wait: ms => { time += ms; }, mode: value => { mode = value; }, paths: value => { changedPaths = value; },
  };
}

test('timeout rows skip advances inside backoff, retry at expiry without movement, and bypass on input change or force', async t => {
  const f = fixture(t);
  assert.equal((await f.audit()).results[0].state, 'undetermined');
  const first = f.row();
  f.advance(); f.wait(CONTENT_RETRY_DELAYS_MS[0] - 1);
  const skipped = await f.audit();
  assert.equal(skipped.results.length, 0);
  assert.equal(skipped.skipped.backoff, 1);
  assert.equal(skipped.spawns.total, 0, 'backoff must avoid even target resolution');
  assert.deepEqual(f.row(), first, 'skips cannot reset eligibility or checked_at');
  f.wait(1);
  assert.equal((await f.audit()).results.length, 1);
  assert.equal(f.row().integration_content_attempts, 2);
  f.wait(CONTENT_RETRY_DELAYS_MS[1]);
  assert.equal((await f.audit()).results.length, 1, 'expired timeout retries without a target advance');
  f.db.prepare('UPDATE prompts SET reported_commit_hash=? WHERE id=1').run('d'.repeat(40));
  assert.equal((await f.audit()).results.length, 1);
  assert.equal(f.row().integration_content_attempts, 1, 'new inputs reset the sequence');
  assert.equal((await f.audit({ force: true })).results.length, 1);
});

test('five consecutive undetermined attempts park; only input change, force or bounded backstop re-admits', async t => {
  const f = fixture(t);
  for (let attempt = 0; attempt < 5; attempt++) {
    assert.equal((await f.audit()).results.length, 1);
    f.wait(CONTENT_RETRY_DELAYS_MS[Math.min(attempt, 3)]);
  }
  assert.ok(f.row().integration_content_parked_at);
  assert.equal(f.row().integration_content_next_retry_at, null);
  f.advance(); f.wait(10 * CONTENT_RETRY_DELAYS_MS[3]);
  assert.equal((await f.audit()).skipped.parked, 1);
  assert.equal((await f.audit({ revertBackstopLimit: 1 })).results.length, 1);
  assert.equal((await f.audit({ force: true })).results.length, 1);
  f.db.prepare('UPDATE prompts SET reported_commit_hash=? WHERE id=1').run('d'.repeat(40));
  assert.equal((await f.audit()).results.length, 1);
  assert.equal(f.row().integration_content_parked_at, null);
  assert.equal(f.row().integration_content_undetermined_attempts, 1);
});

test('unmerged results clear the undetermined streak and retries cap at one day', async t => {
  const f = fixture(t);
  await f.audit();
  f.mode('unmerged');
  for (let attempt = 1; attempt <= 7; attempt++) {
    await f.audit({ force: true });
    const row = f.row();
    assert.equal(row.integration_content_undetermined_attempts, 0);
    assert.equal(row.integration_content_parked_at, null);
    assert.equal(Date.parse(row.integration_content_next_retry_at) - Date.parse(row.integration_content_checked_at),
      CONTENT_RETRY_DELAYS_MS[Math.min(attempt, 3)]);
  }
});

test('path disjointness skips replay, overlap replays, unknown paths or failed diff fall back safely', async t => {
  const f = fixture(t);
  f.mode('unmerged'); await f.audit();
  f.wait(CONTENT_RETRY_DELAYS_MS[0]); f.advance(); f.paths('completion-log.md\0');
  const skipped = await f.audit();
  assert.equal(skipped.results.length, 0);
  assert.equal(skipped.skipped.paths, 1);
  assert.equal(skipped.spawns.total, 2, 'one tip read and one shared path diff');
  f.paths('owned.txt\0');
  assert.equal((await f.audit()).results[0].state, 'unmerged');
  f.wait(CONTENT_RETRY_DELAYS_MS[1]); f.advance(); f.mode('diff-timeout');
  assert.equal((await f.audit()).results.length, 1, 'failed path diff must not hide a row');
  f.wait(CONTENT_RETRY_DELAYS_MS[2]); f.advance();
  f.db.exec(`UPDATE prompts SET integration_content_evidence='{}'`);
  assert.equal((await f.audit()).results.length, 1, 'legacy evidence remains retryable');
});

test('25 unsettled rows over frequent advances spawn no Git inside their backoff window', async t => {
  const f = fixture(t, 25);
  const baseline = await f.audit();
  assert.equal(baseline.results.length, 25);
  let spawns = 0;
  for (let i = 0; i < 9; i++) {
    f.wait(60_000); f.advance();
    const batch = await f.audit();
    assert.equal(batch.skipped.backoff, 25);
    assert.equal(batch.hasMore, false);
    spawns += batch.spawns.total;
  }
  assert.equal(spawns, 0);
});
