import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { resetCanonicalPatchEquivalenceCachesForTests } from '../src/canonical-patch-equivalence.js';
import {
  PUBLICATION_ABANDONED_LOCAL_ONLY,
  countNeedsYouCanonicalEvidenceWorkingSet,
  expireNeedsYouCanonicalEvidenceRows,
  refreshBoundedNeedsYouCanonicalEvidence,
} from '../src/needs-you-canonical-evidence-expiry.js';
import { buildNeedsYouInventory } from '../src/needs-you.js';
import { createPartialMasterHistoryCache } from '../src/partial-master-history-cache.js';

const NOW = Date.parse('2026-09-04T16:00:00.000Z');
const OLD = '2026-08-15 12:00:00';
const RECENT = '2026-09-03 12:00:00';

function cleanGitEnv() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(?:COUNT|KEY_|VALUE_)/.test(key)
      || ['GIT_INDEX_FILE', 'ORBIT_RUN_TOKEN', 'ORBIT_RUN_STATE_DIR', 'ORBIT_RUN_LINEAGE_DIR'].includes(key)) {
      delete env[key];
    }
  }
  return env;
}

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd, env: cleanGitEnv(), encoding: 'utf8', windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function runGit(cwd, args, options = {}) {
  try {
    return {
      ok: true,
      status: 0,
      stdout: execFileSync('git', args, {
        cwd, env: cleanGitEnv(), encoding: 'utf8', windowsHide: true,
        timeout: options.timeout || 30_000, stdio: ['ignore', 'pipe', 'pipe'],
      }),
      stderr: '',
    };
  } catch (error) {
    return {
      ok: false,
      status: Number.isInteger(error?.status) ? error.status : 1,
      stdout: String(error?.stdout || ''),
      stderr: String(error?.stderr || error?.message || ''),
    };
  }
}

function createDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY,
      project TEXT NOT NULL,
      prompt_number TEXT,
      authoritative_prompt_number TEXT,
      status TEXT NOT NULL,
      run_commit_hash TEXT,
      commit_verified_hash TEXT,
      reported_commit_hash TEXT,
      integrated_commit_hash TEXT,
      integration_push_state TEXT,
      push_confirmed_at TEXT,
      push_remote TEXT,
      push_ref TEXT,
      push_error TEXT,
      push_result TEXT,
      integrated_at TEXT,
      completed_at TEXT,
      updated_at TEXT,
      created_at TEXT,
      content TEXT,
      report_status TEXT,
      terminal_reason TEXT
    );
  `);
  return db;
}

function insertRow(db, {
  id, status = 'partial', commit, pushState = null, age = OLD,
} = {}) {
  db.prepare(`
    INSERT INTO prompts (
      id, project, prompt_number, authoritative_prompt_number, status,
      run_commit_hash, integrated_commit_hash, integration_push_state,
      completed_at, updated_at, created_at, content, report_status
    ) VALUES (?, 'fixture', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    id, String(9000 + id), String(9000 + id), status,
    commit, pushState ? commit : null, pushState,
    age, age, age, `[Orbit] Prompt #${9000 + id} — expiry fixture`,
    status === 'partial' ? 'Partial' : null,
  );
}

test('#7110 reachable rows settle published and unreachable rows become visible local-only terminal work', async (t) => {
  const scratch = resolve('.orbit/tmp');
  mkdirSync(scratch, { recursive: true });
  const root = mkdtempSync(join(scratch, 'needs-you-expiry-7110-'));
  const origin = join(root, 'origin.git');
  const work = join(root, 'work');
  t.after(() => rmSync(root, { recursive: true, force: true }));

  git(root, ['init', '--bare', origin]);
  git(root, ['clone', origin, work]);
  git(work, ['config', 'user.email', 'orbit-fixture@example.invalid']);
  git(work, ['config', 'user.name', 'Orbit Fixture']);
  writeFileSync(join(work, 'fixture.txt'), 'base\n');
  git(work, ['add', '--', 'fixture.txt']);
  git(work, ['commit', '-m', 'fixture base']);
  git(work, ['push', '-u', 'origin', 'master']);

  writeFileSync(join(work, 'fixture.txt'), 'base\npublished\n');
  git(work, ['commit', '-am', '[Orbit] Prompt #9001 — published fixture']);
  const reachable = git(work, ['rev-parse', 'HEAD']);
  git(work, ['push', 'origin', 'master']);

  writeFileSync(join(work, 'local-only.txt'), 'not on the remote\n');
  git(work, ['add', '--', 'local-only.txt']);
  git(work, ['commit', '-m', '[Orbit] Prompt #9002 — local-only fixture']);
  const unreachable = git(work, ['rev-parse', 'HEAD']);

  const db = createDb();
  t.after(() => db.close());
  insertRow(db, { id: 1, commit: reachable, status: 'partial' });
  insertRow(db, { id: 2, commit: unreachable, status: 'completed', pushState: 'integrated-awaiting-push' });

  const summary = await expireNeedsYouCanonicalEvidenceRows({
    db,
    projects: { fixture: { path: work, gitPublish: { remote: 'origin', branch: 'master' } } },
    runGit,
    now: () => NOW,
  });
  assert.deepEqual(
    { selected: summary.selected, published: summary.published, abandoned: summary.abandoned, skipped: summary.skipped },
    { selected: 2, published: 1, abandoned: 1, skipped: 0 },
  );
  assert.equal(countNeedsYouCanonicalEvidenceWorkingSet(db), 0, 'both outcomes leave the evidence working set');

  const published = db.prepare('SELECT * FROM prompts WHERE id = 1').get();
  assert.equal(published.integration_push_state, 'pushed');
  assert.ok(published.push_confirmed_at);
  assert.equal(published.push_remote, 'origin');
  assert.equal(published.push_ref, 'refs/remotes/origin/master');
  assert.equal(published.push_error, null);

  const abandoned = db.prepare('SELECT * FROM prompts WHERE id = 2').get();
  assert.equal(abandoned.integration_push_state, PUBLICATION_ABANDONED_LOCAL_ONLY);
  assert.equal(abandoned.push_confirmed_at, null);
  assert.match(abandoned.push_error, /not reachable.*refs\/remotes\/origin\/master/i);
  assert.match(abandoned.push_result, /publication-abandoned-local-only/);

  const audit = db.prepare(`
    SELECT queue_row_id, outcome, evidence_json
      FROM needs_you_canonical_evidence_expiry_log ORDER BY queue_row_id
  `).all();
  assert.deepEqual(audit.map(row => row.outcome), ['published', PUBLICATION_ABANDONED_LOCAL_ONLY]);
  assert.equal(JSON.parse(audit[0].evidence_json).determination, 'reachable');
  assert.equal(JSON.parse(audit[1].evidence_json).determination, 'unreachable');

  const inventory = buildNeedsYouInventory({ rows: [abandoned] });
  assert.equal(inventory.needsYou.length, 1, 'local-only terminal work remains operator-visible');
  assert.equal(inventory.needsYou[0].kind, 'push_pending');
});

test('#7110 a 500-row working set spends Git only on the 20-row active batch', async (t) => {
  resetCanonicalPatchEquivalenceCachesForTests();
  const db = createDb();
  t.after(() => db.close());
  const insert = db.transaction(() => {
    for (let id = 1; id <= 500; id += 1) {
      insertRow(db, { id, commit: id.toString(16).padStart(40, '0'), age: RECENT });
    }
  });
  insert();

  const gitCalls = [];
  const scriptedGit = async (_cwd, args) => {
    gitCalls.push(args.join(' '));
    if (args[0] === 'rev-parse') return { ok: true, status: 0, stdout: `${'a'.repeat(40)}\n`, stderr: '' };
    if (args[0] === 'merge-base') return { ok: false, status: 1, stdout: '', stderr: '' };
    return { ok: true, status: 0, stdout: '', stderr: '' };
  };
  const cache = createPartialMasterHistoryCache({
    getProject: () => ({ path: 'fixture-root', gitPublish: { remote: 'origin', branch: 'master' } }),
    runGit: scriptedGit,
    ttlMs: 0,
  });
  const result = await refreshBoundedNeedsYouCanonicalEvidence({ db, cache, now: () => NOW });

  assert.equal(result.selected, 20);
  assert.equal(countNeedsYouCanonicalEvidenceWorkingSet(db), 500);
  // The assertion that carries the test's intent is the second one: Git here
  // scales with the *active batch* (20 selected rows), never with the 500-row
  // working set. The first line pins the fixed batch overhead so a future
  // per-sweep cost cannot hide inside it.
  //
  // 26 = 6 fixed + 20 ancestry. Counted by replaying this exact fixture
  // (.orbit/tmp/q7570-count-calls.mjs, 2026-09-16), the six fixed processes are:
  //   rev-parse --verify refs/remotes/origin/master^{commit}   (resolve tip)
  //   log --grep=Prompt #N ...                                 (subject linkage)
  //   ls-tree -r --name-only <canonical>                       (tracked files)
  //   show --no-ext-diff --pretty=format:commit %H <runCommits>(batched patch text)
  //   patch-id --stable                                        (over that stream)
  //   log --no-walk=sorted -z --root --format=%H --name-only    (per-commit paths)
  // The previous 27 was 7 fixed + 20: the old probe paid `log -p --no-ext-diff
  // -n 500` plus its `patch-id` (2 processes) to materialise the fixed window
  // before it could conclude anything. The bounded probe (#7570) replaces those
  // two with one path enumeration, and on this fixture the enumerated path set
  // is empty, so the probe settles as a proven negative without scanning the
  // window at all -- the saving is real work avoided, not an assertion relaxed.
  assert.equal(gitCalls.length, 26, `expected fixed 6-process batch overhead plus 20 ancestry checks, got ${gitCalls.length}`);
  assert.equal(
    gitCalls.filter(call => call.startsWith('merge-base --is-ancestor')).length,
    result.selected,
    'ancestry checks must scale with the selected active batch, not the working set',
  );
  console.log(`[needs-you #7110 bounded sweep] seeded=500 selected=${result.selected} git_processes=${gitCalls.length}`);
});
