import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import vm from 'node:vm';
import { runIntegrationContentAudit } from '../src/integration-content-audit.js';
import { git, spawnGit } from './helpers/git.mjs';

function fixture(t) {
  const scratch = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'content-8290-'));
  const db = new Database(':memory:');
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });
  git(root, ['init', '-b', 'master']);
  git(root, ['config', 'user.name', 'Orbit Test']);
  git(root, ['config', 'user.email', 'orbit-test@example.invalid']);
  const commit = (name, value, subject, args = []) => {
    writeFileSync(join(root, name), value);
    git(root, ['add', '.']);
    git(root, ['commit', ...args, '-m', subject]);
    return git(root, ['rev-parse', 'HEAD']);
  };
  const base = commit('base.txt', 'base\n', 'base');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT, prompt_number TEXT, status TEXT,
    verdict TEXT, completed_at TEXT, reported_commit_hash TEXT,
    commit_verified_hash TEXT, run_commit_hash TEXT, integrated_commit_hash TEXT,
    integration_method TEXT, integration_content_state TEXT,
    integration_content_checked_at TEXT, integration_content_target_ref TEXT,
    integration_content_target_hash TEXT, integration_content_input_hash TEXT,
    integration_content_evidence TEXT,
      integration_content_attempts INTEGER,
      integration_content_undetermined_attempts INTEGER,
      integration_content_next_retry_at TEXT,
      integration_content_parked_at TEXT);
    CREATE TABLE prompt_run_commits (id INTEGER PRIMARY KEY, queue_row_id INTEGER, commit_hash TEXT,
      commit_sequence INTEGER, run_branch TEXT, baseline_commit TEXT, record_source TEXT, recorded_at TEXT);`);
  const row = (id, hash) => db.prepare(`INSERT INTO prompts
    (id,project,status,verdict,completed_at,reported_commit_hash)
    VALUES (?,'orbit','completed','shipped','2026-09-03',?)`).run(id, hash);
  const ledger = (id, hash, sequence) => db.prepare(`INSERT INTO prompt_run_commits
    (queue_row_id,commit_hash,commit_sequence,run_branch,baseline_commit,record_source) VALUES (?,?,?,'run/fixture',?,'hook')`).run(id, hash, sequence, base);
  const projects = { orbit: { path: root, canonicalBranch: 'master' } };
  const runGit = async (cwd, args, options = {}) => {
    if (args[0] === 'rev-parse' && args[1] === '--verify') {
      assert.equal(options.coalesce, false, 'a batch must read its own live tip');
    }
    return spawnGit(cwd, args, {
    extraEnv: options.env || {},
    spawnOpts: { input: options.input, timeout: options.timeout, maxBuffer: 16 * 1024 * 1024 },
    });
  };
  const audit = options => runIntegrationContentAudit({ db, projects, runGit, force: true, ...options });
  return { root, db, base, commit, row, ledger, projects, audit, runGit };
}

test('a multi-batch server backfill resolves the moved target and keeps its row scope', async t => {
  const f = fixture(t);
  const a = f.commit('a.txt', 'landed\n', 'first');
  git(f.root, ['switch', '-c', 'run/unpushed']);
  const b = f.commit('b.txt', 'later\n', 'later');
  git(f.root, ['switch', 'master']);
  for (let id = 1; id <= 27; id++) f.row(id, id > 2 ? a : b);
  f.row(100, b); // outside the bounded request
  const queued = [];
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = server.indexOf('  const _integrationContentRequests = new Map();');
  const end = server.indexOf('\n  addProjectionInvalidationListener', start);
  const context = vm.createContext({
    Map, Set, Number, String, Math, setTimeout, config: { projects: f.projects },
    getDb: () => f.db, getLiveProjects: () => f.projects,
    runIntegrationContentAudit: options => runIntegrationContentAudit({ ...options, runGit: f.runGit }),
    _ioGovernor: { run: (_key, run) => run() }, BACKGROUND_MAINTENANCE_IO_LANE: 'background-maintenance',
    enqueueBackgroundRepositoryMaintenance: (_key, run) => { queued.push(run); return true; },
    notifyQueueMutation() {}, _completionsResponseCache: { bump() {} },
    _projectionDeltaRuntime: { invalidate() {} }, broadcastDeployEvent() {}, log() {}, app: {},
  });
  vm.runInContext(server.slice(start, end), context);
  context.app._scheduleIntegrationContentAudit('orbit', { rowIds: Array.from({ length: 27 }, (_, i) => i + 1), checkTargets: true });
  await queued.shift()();
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM prompts WHERE integration_content_state IS NOT NULL').get().n, 25);
  git(f.root, ['merge', '--ff-only', b]);
  await queued.shift()();
  const rows = f.db.prepare('SELECT * FROM prompts WHERE id <= 2').all();
  assert.ok(rows.every(row => row.integration_content_state === 'merged' && row.integration_content_target_hash === b));
  assert.equal(f.db.prepare('SELECT integration_content_state AS state FROM prompts WHERE id=100').get().state, null);
  const hint = await f.audit({ targetHeads: { orbit: a }, rowIds: [1] });
  assert.equal(hint.results[0].targetHash, b, 'even an explicit stale hint cannot pin a batch');
});

test('a rebased/amended run retains old ledger evidence without a false unmerged row', async t => {
  const f = fixture(t);
  git(f.root, ['switch', '-c', 'run/rewrite']);
  const old = f.commit('work.txt', 'work\n', 'implementation');
  const amended = f.commit('extra.txt', 'extra\n', 'revised implementation', ['--amend']);
  git(f.root, ['switch', 'master']);
  f.commit('upstream.txt', 'upstream\n', 'upstream advance');
  git(f.root, ['switch', 'run/rewrite']);
  git(f.root, ['rebase', 'master']);
  const rewritten = git(f.root, ['rev-parse', 'HEAD']);
  assert.notEqual(rewritten, amended);
  git(f.root, ['switch', 'master']);
  git(f.root, ['merge', '--ff-only', rewritten]);
  // Further edits make reverse replay of the old version conflict.
  f.commit('work.txt', 'work refined\n', 'follow-up');
  f.row(1, rewritten); f.ledger(1, old, 1); f.ledger(1, amended, 2); f.ledger(1, rewritten, 3);
  const result = await f.audit();
  assert.equal(result.results[0].state, 'merged');
  assert.equal(result.results[0].evidence.commits[0].supersededBy, rewritten);
});

test('a genuinely unpushed commit stays unmerged even when a different run commit landed', async t => {
  const f = fixture(t);
  git(f.root, ['switch', '-c', 'run/missing']);
  const missing = f.commit('missing.txt', 'missing\n', 'implementation');
  const trailing = f.commit('trailing.txt', 'fixture\n', 'implementation');
  git(f.root, ['switch', 'master']);
  git(f.root, ['cherry-pick', trailing]);
  f.row(1, trailing); f.ledger(1, missing, 1); f.ledger(1, trailing, 2);
  const result = await f.audit();
  assert.equal(result.results[0].state, 'unmerged');
  assert.ok(result.results[0].evidence.unmergedCommits.includes(missing));
});

test('a reachable exact commit that was reverted is undetermined with an explicit reason', async t => {
  const f = fixture(t);
  const landed = f.commit('reverted.txt', 'work\n', 'work');
  git(f.root, ['revert', '--no-edit', landed]);
  f.row(1, landed);
  const result = await f.audit();
  assert.equal(result.results[0].state, 'undetermined');
  assert.match(result.results[0].evidence.commits[0].reason, /reachable.*reverted/);
});
