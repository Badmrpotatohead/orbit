import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { buildNeedsYouInventory } from '../src/needs-you.js';
import { resolve, join } from 'node:path';
import { DatabaseSync } from './helpers/sqlite.mjs';
import { correctCompletionRowFromAuthority } from '../src/completion-log.js';
import { publishCanonicalTrackedChange } from '../src/canonical-tracked-publication.js';

import {
  makeIsolationClaimHook,
  provisionRunWorktree,
  getRunLifecycle,
  transitionRunLifecycle,
  clearRunOwnerProcess,
  defaultRunGit,
  defaultRunGitAsync,
} from '../src/worktree-run-isolation.js';
import { projectCompletionEntry, projectCompletionEntries, chooseCompletionLogResidue, ensureIntegrationWorktree, integrationWorktreePathFor } from '../src/worktree-run-integration.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';
import {
  configurePublicationWriterGateRuntime,
  publicationWriterGateRuntime,
  resetPublicationWriterGateRuntimeForTests,
  waitForPublicationWriterGateHydration,
} from '../src/publication-writer-gate.js';

const TEST_ROOT = join(resolve('.'), '.orbit', 'tmp');
mkdirSync(TEST_ROOT, { recursive: true });

function git(cwd, args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env.GIT_INDEX_FILE;
  const configCount = Number.parseInt(String(env.GIT_CONFIG_COUNT || '0'), 10);
  for (let i = 0; Number.isFinite(configCount) && i < configCount; i += 1) {
    delete env[`GIT_CONFIG_KEY_${i}`];
    delete env[`GIT_CONFIG_VALUE_${i}`];
  }
  delete env.GIT_CONFIG_COUNT;
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: process.platform === 'win32' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

function fixture(prefix) {
  const root = mkdtempSync(join(TEST_ROOT, prefix));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  writeFileSync(join(repo, 'a.txt'), 'alpha\n');
  writeFileSync(join(repo, '.gitignore'), '.orbit/\n.worktrees/\n');
  writeFileSync(join(repo, 'COMPLETION_LOG.md'), '<!-- Orbit Compact Log — one line per entry, newest first -->\n<!-- Full notes: COMPLETION_LOG.archive.md -->\n<!-- Format: | #N | status | description | commit | date | -->\n\n| #5000 | ✅ | earlier work | abc5000 | 2026-08-01 |\n');
  writeFileSync(join(repo, 'COMPLETION_LOG.archive.md'), '# Historical archive\n\n## PROMPT #4999 — archived work\n\n---\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-m', 'base']);
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT, status TEXT, verdict TEXT, metadata TEXT,
    sandbox_session_id INTEGER, cwd_override TEXT, coordinator_id INTEGER,
    commit_verified_hash TEXT, commit_verified_at TEXT, reported_commit_hash TEXT,
    run_commit_hash TEXT, integrated_commit_hash TEXT, integration_push_state TEXT,
    push_confirmed_at TEXT, terminal_reason TEXT, launch_state TEXT,
    report_status TEXT, report_summary TEXT
  );`);
  const close = () => {
    try { db.close(); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  };
  return { root, repo, db, close };
}


for (const key of Object.keys(process.env)) if (/^GIT_CONFIG(_|$)/.test(key)) delete process.env[key];

function originFixture() {
  const f = fixture('drift-batch-8073-');
  f.bare = join(f.root, 'origin.git');
  git(f.root, ['init', '--bare', '-b', 'master', f.bare]);
  git(f.repo, ['remote', 'add', 'origin', f.bare]);
  git(f.repo, ['push', '-q', '-u', 'origin', 'master']);
  f.base = git(f.repo, ['rev-parse', 'HEAD']);
  f.calls = [];
  f.runGit = (cwd, args, options = {}) => {
    assert.ok(existsSync(cwd), `Git cwd exists: ${cwd}`);
    f.calls.push({ cwd, args: [...args] });
    return defaultRunGit(cwd, args, options);
  };
  f.seed = (id, { integrated = true, partial = false } = {}) => {
    f.db.prepare(`INSERT INTO prompts (id, project, status, verdict, metadata, report_status,
      run_commit_hash, commit_verified_hash, integrated_commit_hash, integration_push_state, push_confirmed_at, terminal_reason)
      VALUES (?, 'canary', ?, ?, '{}', ?, ?, ?, ?, 'pushed', 'confirmed', ?)`)
      .run(id, partial ? 'partial' : 'completed', partial ? 'partial' : 'shipped', partial ? 'Partial' : 'Shipped',
        f.base, f.base, integrated ? f.base : null,
        JSON.stringify({ state: partial ? 'PARTIAL' : 'SHIPPED', evidence: { remoteConfirmed: true, integrationCommit: integrated ? f.base : null } }));
    makeIsolationClaimHook({ slug: 'canary', projectRoot: f.repo, canonicalRef: 'refs/heads/master', baselineCommit: f.base })(f.db, id);
    transitionRunLifecycle(f.db, id, RUN_LIFECYCLE_STATES.INTEGRATED, { force: true });
    const row = f.db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(id);
    const metadata = JSON.parse(row.metadata);
    if (integrated) metadata.worktreeIntegration = { state: 'integrated', integrationCommit: f.base, implementationCommit: f.base };
    f.db.prepare('UPDATE prompts SET metadata = ? WHERE id = ?').run(JSON.stringify(metadata), id);
    return { queueRowId: id, promptNumber: id, description: `entry ${id}`, filesChanged: ['a.txt'] };
  };
  f.batch = entries => projectCompletionEntries({ db: f.db, projectRoot: f.repo, projectSlug: 'canary', entries, runGit: f.runGit });
  f.clean = () => {
    assert.equal(git(f.repo, ['status', '--porcelain', '--', 'COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md']), '');
    assert.equal(git(f.repo, ['rev-parse', 'HEAD']), git(f.bare, ['rev-parse', 'master']));
  };
  return f;
}

test('25 drift rows publish one commit and push, share evidence, and replay adds nothing', async () => {
  const f = originFixture();
  try {
    const entries = Array.from({ length: 25 }, (_, i) => f.seed(8100 + i, { partial: i === 0 }));
    const result = await f.batch(entries);
    assert.equal(result.state, 'projected', JSON.stringify(result));
    assert.equal(result.added, 25);
    assert.equal(git(f.bare, ['rev-list', '--count', `${f.base}..master`]), '1');
    assert.equal(f.calls.filter(call => call.args[0] === 'push').length, 1);
    assert.equal(git(f.bare, ['log', '-1', '--format=%s']), '[orbit skip] completion-log drift: 25 entries for canary');
    const archive = readFileSync(join(f.repo, 'COMPLETION_LOG.archive.md'), 'utf8');
    assert.match(archive, /PROMPT #8100[^]*?Status:\*\* ⚠️ Partial/);
    for (const entry of entries) {
      const metadata = JSON.parse(f.db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(entry.queueRowId).metadata);
      assert.equal(metadata.worktreeProjection.projectionCommit, result.projectionCommit);
      assert.equal(metadata.worktreeProjection.state, 'projected');
      assert.match(archive, new RegExp(`PROMPT #${entry.promptNumber}[^]*?Commit:\\*\\* ${f.base}`));
    }
    f.clean();
    const replay = await f.batch(entries);
    assert.equal(replay.state, 'already-projected', JSON.stringify(replay));
    assert.equal(f.calls.filter(call => call.args[0] === 'push').length, 1);
    assert.equal(git(f.bare, ['rev-list', '--count', `${f.base}..master`]), '1');
    f.clean();
  } finally { f.close(); }
});

test('projection and authority correction converge on the run commit without redundant publications', async () => {
  const f = originFixture();
  try {
    const entries = [f.seed(8127, { partial: true }), f.seed(8128)];
    // An integration commit can differ from the commit that performed the work.
    writeFileSync(join(f.repo, 'integration.txt'), 'integration evidence\n');
    git(f.repo, ['add', '--', 'integration.txt']);
    git(f.repo, ['commit', '-m', 'integrate work']);
    git(f.repo, ['push', '-q', 'origin', 'master']);
    const integrationCommit = git(f.repo, ['rev-parse', 'HEAD']);
    f.db.prepare('UPDATE prompts SET integrated_commit_hash = ?').run(integrationCommit);

    const correct = async () => publishCanonicalTrackedChange({
      projectSlug: 'canary',
      project: { gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' } },
      projectRoot: f.repo,
      paths: ['COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md'],
      message: '[orbit skip] completion log authority correction',
      runGit: f.runGit,
      mutate: worktreePath => {
        let changed = false;
        for (const entry of entries) {
          const row = f.db.prepare('SELECT * FROM prompts WHERE id = ?').get(entry.queueRowId);
          const result = correctCompletionRowFromAuthority(join(worktreePath, 'COMPLETION_LOG.md'), {
            ...row, prompt_number: String(entry.promptNumber),
          });
          changed = result.changed || changed;
        }
        return { changed };
      },
    });
    const snapshot = () => ['COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md']
      .map(name => readFileSync(join(f.repo, name), 'utf8'));
    const pushes = () => f.calls.filter(call => call.args[0] === 'push').length;
    const assertReplay = async () => {
      const before = snapshot();
      const tip = git(f.bare, ['rev-parse', 'master']);
      const pushCount = pushes();
      for (let pass = 0; pass < 3; pass++) {
        const correction = await correct();
        assert.equal(correction.ok, true, JSON.stringify(correction));
        assert.equal(correction.changed, false, JSON.stringify(correction));
        const projection = await f.batch(entries);
        assert.equal(projection.state, 'already-projected', JSON.stringify(projection));
      }
      assert.deepEqual(snapshot(), before, 'both log files remain byte-identical');
      assert.equal(git(f.bare, ['rev-parse', 'master']), tip, 'no redundant commits');
      assert.equal(pushes(), pushCount, 'no redundant pushes');
      f.clean();
    };

    assert.equal((await f.batch(entries)).state, 'projected');
    assert.equal(pushes(), 1);
    assert.match(snapshot()[0], new RegExp(`\\| #8127 \\| ⚠️ \\| entry 8127 \\| ${f.base} \\|`));
    assert.match(snapshot()[0], new RegExp(`\\| #8128 \\| ✅ \\| entry 8128 \\| ${f.base} \\|`));
    await assertReplay();

    // New verified task evidence must still correct an existing completion.
    // The already-published integration commit is also a real reachable commit.
    f.db.prepare("UPDATE prompts SET run_commit_hash = ?, commit_verified_hash = ?, report_status = 'Shipped', status = 'completed', verdict = 'shipped' WHERE id = 8127")
      .run(integrationCommit, integrationCommit);
    const updated = await correct();
    assert.equal(updated.ok, true, JSON.stringify(updated));
    assert.equal(updated.changed, true, JSON.stringify(updated));
    assert.equal(pushes(), 2, 'changed evidence publishes exactly once');
    assert.match(snapshot()[0], new RegExp(`\\| #8127 \\| ✅ \\| entry 8127 \\| ${integrationCommit} \\|`));
    assert.match(snapshot()[1], /PROMPT #8127[^]*?Status:\*\* ✅ Shipped/);
    assert.match(snapshot()[1], new RegExp(`PROMPT #8127[^]*?Commit:\\*\\* ${integrationCommit}`));
    await assertReplay();
  } finally { f.close(); }
});

test('rows without integration evidence are skipped and listed', async () => {
  const f = originFixture();
  try {
    const result = await f.batch([f.seed(8200, { integrated: false }), f.seed(8201)]);
    assert.equal(result.state, 'projected', JSON.stringify(result));
    assert.equal(result.added, 1);
    assert.equal(result.skipped[0].queueRowId, 8200);
    assert.doesNotMatch(readFileSync(join(f.repo, 'COMPLETION_LOG.md'), 'utf8'), /#8200/);
    f.clean();
  } finally { f.close(); }
});

test('diverged canonical refuses the whole pass without commit or mutation', async () => {
  const f = originFixture();
  try {
    const entry = f.seed(8300);
    writeFileSync(join(f.repo, 'a.txt'), 'local-only\n');
    git(f.repo, ['add', '--', 'a.txt']); git(f.repo, ['commit', '-m', 'local divergence']);
    const other = join(f.root, 'divergent-writer');
    git(f.root, ['clone', '-q', f.bare, other]);
    git(other, ['config', 'user.name', 'Other Writer']);
    git(other, ['config', 'user.email', 'other@example.invalid']);
    writeFileSync(join(other, 'b.txt'), 'remote-only\n');
    git(other, ['add', '--', 'b.txt']); git(other, ['commit', '-m', 'remote divergence']);
    git(other, ['push', 'origin', 'master']);
    const remoteBefore = git(f.bare, ['rev-parse', 'master']);
    assert.notEqual(remoteBefore, f.base);
    const before = readFileSync(join(f.repo, 'COMPLETION_LOG.md'), 'utf8');
    const result = await f.batch([entry]);
    assert.equal(result.code, 'COMPLETION_PROJECTION_CANONICAL_NOT_UPSTREAM_BASED', JSON.stringify(result));
    assert.equal(git(f.bare, ['rev-parse', 'master']), remoteBefore);
    assert.equal(f.calls.filter(call => call.args[0] === 'commit-tree' || call.args[0] === 'push').length, 0);
    assert.equal(readFileSync(join(f.repo, 'COMPLETION_LOG.md'), 'utf8'), before);
  } finally { f.close(); }
});

test('contention rebuild replays every entry once and leaves canonical level', async () => {
  const f = originFixture();
  try {
    const entries = [f.seed(8400), f.seed(8401)];
    const other = join(f.root, 'other');
    git(f.root, ['clone', '-q', f.bare, other]);
    git(other, ['config', 'user.name', 'Competitor']); git(other, ['config', 'user.email', 'other@example.invalid']);
    const run = f.runGit;
    let competed = false;
    f.runGit = (cwd, args, options) => {
      if (args[0] === 'push' && !competed) {
        competed = true;
        writeFileSync(join(other, 'b.txt'), 'competitor\n');
        git(other, ['add', '--', 'b.txt']); git(other, ['commit', '-m', 'competing writer']); git(other, ['push', 'origin', 'master']);
      }
      return run(cwd, args, options);
    };
    const result = await f.batch(entries);
    assert.equal(result.state, 'projected', JSON.stringify(result));
    const archive = readFileSync(join(f.repo, 'COMPLETION_LOG.archive.md'), 'utf8');
    for (const entry of entries) assert.equal(archive.split(`## PROMPT #${entry.promptNumber} `).length - 1, 1);
    assert.ok(existsSync(join(f.repo, 'b.txt')));
    f.clean();
  } finally { f.close(); }
});

test('per-run finalization projects independently and ignores a stale registered integration tree', async () => {
  const f = originFixture();
  try {
    const entry = f.seed(8500);
    const stale = integrationWorktreePathFor(f.repo);
    git(f.repo, ['worktree', 'add', '--detach', stale, f.base]);
    rmSync(stale, { recursive: true, force: true });
    const result = await projectCompletionEntry({ db: f.db, projectRoot: f.repo, ...entry, runGit: f.runGit });
    assert.equal(result.state, 'projected', JSON.stringify(result));
    f.clean();
    const recovered = await ensureIntegrationWorktree({ projectRoot: f.repo, tipCommit: result.projectionCommit, runGit: f.runGit });
    assert.ok(existsSync(recovered));
  } finally { f.close(); }
});

for (const action of ['keep', 'discard']) test(`unattributed residue waits for one Needs You decision then ${action}`, async () => {
  const f = originFixture();
  try {
    const entries = [f.seed(8600), f.seed(8601)];
    const logPath = join(f.repo, 'COMPLETION_LOG.md');
    writeFileSync(logPath, readFileSync(logPath, 'utf8') + '\noperator note to preserve\n');
    for (let i = 0; i < 2; i++) {
      const result = await f.batch(entries);
      assert.equal(result.code, 'COMPLETION_PROJECTION_UNATTRIBUTED_RESIDUE', JSON.stringify(result));
    }
    const incidents = f.db.prepare("SELECT * FROM autonomy_stall_incidents WHERE condition_id = 'completion-log-residue' AND cleared_at IS NULL").all();
    assert.equal(incidents.length, 1);
    assert.match(incidents[0].diagnosis, /canary.*COMPLETION_LOG.md[^]*operator note/);
    const inventory = buildNeedsYouInventory({ incidents });
    assert.equal(inventory.needsYou.filter(item => item.conditionId === 'completion-log-residue').length, 1);
    const item = inventory.needsYou.find(item => item.conditionId === 'completion-log-residue');
    assert.ok(item.actions.some(action => action.type === 'keep-completion-residue'));
    assert.ok(item.actions.some(action => action.type === 'discard-completion-residue'));
    assert.equal(git(f.bare, ['rev-parse', 'master']), f.base);
    assert.equal(f.calls.filter(call => call.args[0] === 'push' || call.args[0] === 'commit-tree').length, 0);
    chooseCompletionLogResidue({ db: f.db, incidentId: incidents[0].id, action });
    const projected = await f.batch(entries);
    assert.equal(projected.state, 'projected', JSON.stringify(projected));
    const content = readFileSync(logPath, 'utf8');
    assert.equal(content.includes('operator note to preserve'), action === 'keep');
    f.clean();
  } finally { f.close(); }
});

test('startup identity hydration defers without failed row evidence or Git writes', async () => {
  const f = originFixture();
  let releaseIdentity;
  const identityReady = new Promise(resolve => { releaseIdentity = resolve; });
  try {
    const entry = f.seed(8700);
    configurePublicationWriterGateRuntime({ db: f.db, projects: { canary: { path: f.repo } },
      identityResolver: async () => { await identityReady; return { ok: true, repositoryIdentity: `git-common-dir:${'a'.repeat(64)}`, gitCommonDir: join(f.repo, '.git'), comparisonKey: f.repo }; } });
    const result = await f.batch([entry]);
    assert.equal(result.state, 'deferred', JSON.stringify(result));
    assert.equal(f.calls.filter(call => ['push', 'commit-tree'].includes(call.args[0])).length, 0);
    const metadata = JSON.parse(f.db.prepare('SELECT metadata FROM prompts WHERE id = 8700').get().metadata);
    assert.equal(metadata.worktreeProjection, undefined);
    releaseIdentity();
    await waitForPublicationWriterGateHydration();
    assert.equal((await f.batch([entry])).state, 'projected');
    f.clean();
  } finally { releaseIdentity(); await waitForPublicationWriterGateHydration(); resetPublicationWriterGateRuntimeForTests(); f.close(); }
});

test('Needs You residue UI posts the selected action to the protected route', () => {
  const dashboard = readFileSync(resolve('src/dashboard.html'), 'utf8');
  for (const name of ['_needsYouActionLabel', 'needsYouConfirmedPost', 'needsYouRunAction']) {
    let start = dashboard.indexOf(`function ${name}(`);
    if (dashboard.slice(start - 6, start) === 'async ') start -= 6;
    const end = dashboard.indexOf('\n}', start) + 2;
    assert.ok(start >= 0 && end > start);
    assert.doesNotThrow(() => new Function(dashboard.slice(start, end)));
  }
  assert.match(dashboard, /keep-completion-residue': 'Keep as operator text'/);
  assert.match(dashboard, /body: \{ action: action.type === 'keep-completion-residue' \? 'keep' : 'discard' \}/);
  assert.match(dashboard, /JSON.stringify\(\{ \.\.\.body, confirm: true, confirmText \}\)/);
  const server = readFileSync(resolve('src/server.js'), 'utf8');
  assert.match(server, /incidents\/:id\/completion-residue', requireLocalhostOrToken, express.json\(\)/);
});

test('drift can project durable integration evidence after the lifecycle record is absent', async () => {
  const f = originFixture();
  try {
    const entry = f.seed(8800);
    f.db.prepare('DELETE FROM worktree_run_lifecycle WHERE queue_row_id = ?').run(8800);
    const metadata = JSON.parse(f.db.prepare('SELECT metadata FROM prompts WHERE id = 8800').get().metadata);
    delete metadata.worktreeIntegration;
    f.db.prepare('UPDATE prompts SET metadata = ? WHERE id = 8800').run(JSON.stringify(metadata));
    const projected = await f.batch([entry]);
    assert.equal(projected.state, 'projected', JSON.stringify(projected));
    f.clean();
  } finally { f.close(); }
});

test('a residue decision cannot authorize subsequently changed text', async () => {
  const f = originFixture();
  try {
    const entry = f.seed(8900);
    const path = join(f.repo, 'COMPLETION_LOG.md');
    writeFileSync(path, readFileSync(path, 'utf8') + '\nfirst note\n');
    assert.equal((await f.batch([entry])).state, 'needs-operator-decision');
    const incident = f.db.prepare("SELECT id FROM autonomy_stall_incidents WHERE condition_id = 'completion-log-residue'").get();
    chooseCompletionLogResidue({ db: f.db, incidentId: incident.id, action: 'discard' });
    writeFileSync(path, readFileSync(path, 'utf8') + '\nsubsequent note\n');
    assert.equal((await f.batch([entry])).state, 'needs-operator-decision');
    assert.match(readFileSync(path, 'utf8'), /subsequent note/);
    assert.equal(git(f.bare, ['rev-parse', 'master']), f.base);
    assert.equal(f.calls.filter(call => ['push', 'commit-tree'].includes(call.args[0])).length, 0);
  } finally { f.close(); }
});
