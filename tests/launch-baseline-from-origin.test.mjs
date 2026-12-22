// Launches start from origin, and a slot is not condemned for line endings.
//
// 2026-09-12 incident (see context/pipeline-program-record.md, Section 4):
// - #7413, #7416 and #7418 waited two and a half hours after #7412 and #7424 had
//   shipped to origin. Every launch baseline came from the local canonical tip,
//   which was 97 commits behind origin and diverged by 4 local-only Orbit
//   completion-log commits, because two tracked files were dirty and blocked the
//   checkout sync. #6948's fallback accepts origin only when it is a clean
//   descendant of the local tip, so every recheck failed the same way.
// - Pool slot 3 stayed BLOCKED after #7420 shipped: 38 of its 41 "uncommitted
//   agent paths" differed from the index only by CR at end of line, and the rest
//   were Orbit's own scaffold files.
//
// Constitution 1.6: for a repository with a remote, ancestry on the remote
// canonical ref IS integration truth; a stale local checkout must never fail
// verified work. Chris, 2026-09-12: every launch starts from origin.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  ensureRunLifecycleSchema,
  prepareRunClaimContext,
  prepareRunClaimContextAsync,
  returnDependencyPoolSlot,
} from '../src/worktree-run-isolation.js';
import {
  dependencyBaselineBlockerFromError,
  dependencyBaselineWaitUserMessage,
} from '../src/dependency-baseline-wait.js';
import { withoutLineEndingOnlyChanges } from '../src/line-ending-only-changes.js';
import { assignQueueAllSections } from '../src/queue-all-builder.js';
import {
  ensureSlotOwnershipReconcilerSchema,
  reconcileSlotOwnershipInvariant,
} from '../src/slot-ownership-reconciler.js';

const TEST_ROOT = resolve('.orbit/tmp');
mkdirSync(TEST_ROOT, { recursive: true });

function git(cwd, args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env.GIT_INDEX_FILE;
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/.test(key)) delete env[key];
  }
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: process.platform === 'win32' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr || result.stdout}`);
  return String(result.stdout || '').trim();
}

function gitResult(cwd, args) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env.GIT_INDEX_FILE;
  for (const key of Object.keys(env)) {
    if (/^GIT_CONFIG_(?:COUNT|KEY_\d+|VALUE_\d+)$/.test(key)) delete env[key];
  }
  const result = spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: process.platform === 'win32' });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
  };
}

function commitOn(repo, branch, from, name, content) {
  git(repo, ['checkout', '-B', branch, from]);
  writeFileSync(join(repo, name), content);
  git(repo, ['add', '--', name]);
  git(repo, ['commit', '-m', `${branch}-${name}`]);
  return git(repo, ['rev-parse', 'HEAD']).toLowerCase();
}

function repoFixture({ remote = true } = {}) {
  const root = mkdtempSync(join(TEST_ROOT, 'launch-baseline-origin-'));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  git(repo, ['init', '-b', 'master']);
  git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
  git(repo, ['config', 'user.name', 'Orbit Test']);
  git(repo, ['config', 'core.autocrlf', 'false']);
  mkdirSync(join(repo, '.git', 'test-hooks'), { recursive: true });
  git(repo, ['config', 'core.hooksPath', '.git/test-hooks']);
  writeFileSync(join(repo, 'base.txt'), 'base\n');
  git(repo, ['add', '--', 'base.txt']);
  git(repo, ['commit', '-m', 'base']);
  const base = git(repo, ['rev-parse', 'HEAD']).toLowerCase();
  if (remote) {
    const bare = join(root, 'remote.git');
    git(root, ['init', '--bare', bare]);
    git(repo, ['remote', 'add', 'origin', bare]);
    git(repo, ['config', 'branch.master.remote', 'origin']);
    git(repo, ['config', 'branch.master.merge', 'refs/heads/master']);
    git(repo, ['update-ref', 'refs/remotes/origin/master', base]);
  }
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT NOT NULL, prompt_number TEXT, status TEXT,
    depends_on TEXT, content TEXT, launch_attempt_id TEXT, report_status TEXT,
    reported_commit_hash TEXT, commit_verified_hash TEXT, run_commit_hash TEXT,
    integrated_commit_hash TEXT, integration_method TEXT
  );`);
  const close = () => {
    try { db.close(); } catch { /* ignore */ }
    rmSync(root, { recursive: true, force: true });
  };
  return { repo, db, base, close };
}

function addDependency(db, { id, number, runCommit }) {
  db.prepare(`INSERT INTO prompts (id, project, prompt_number, status, launch_attempt_id, report_status,
    reported_commit_hash, commit_verified_hash, run_commit_hash, integrated_commit_hash, integration_method)
    VALUES (?, 'orbit', ?, 'completed', ?, 'shipped', ?, ?, ?, NULL, 'commits_already_reachable')`)
    .run(id, String(number), `attempt-${id}`, runCommit, runCommit, runCommit);
}

function candidate(dependsOn = null) {
  return {
    id: 100,
    project: 'orbit',
    prompt_number: '100',
    depends_on: dependsOn,
    content: `[Orbit] Prompt #100 — launch\ncomplexity: low${dependsOn ? `\ndepends_on: ${dependsOn}` : ''}`,
  };
}

const entry = (mode = 'push-upstream') => ({
  gitPublish: { mode, remote: 'origin', branch: 'master' },
  settings: { worktree: { isolation: 'required', dependencyMode: 'none', nativeRuntime: 'node', nativeModules: [] } },
});
const prepareAsync = (f, row, mode) => prepareRunClaimContextAsync({ projectRoot: f.repo, projectEntry: entry(mode), db: f.db, candidateRow: row });
const prepareSync = (f, row, mode) => prepareRunClaimContext({ projectRoot: f.repo, projectEntry: entry(mode), db: f.db, candidateRow: row });

test('a launch with no dependencies starts from origin when the local checkout is behind, without touching it', async () => {
  const f = repoFixture();
  try {
    const originTip = commitOn(f.repo, 'published', f.base, 'published.txt', 'on origin\n');
    git(f.repo, ['checkout', 'master']);
    git(f.repo, ['update-ref', 'refs/remotes/origin/master', originTip]);
    const headBefore = git(f.repo, ['rev-parse', 'refs/heads/master']);
    const statusBefore = git(f.repo, ['status', '--porcelain=v1']);

    for (const context of [await prepareAsync(f, candidate()), prepareSync(f, candidate())]) {
      assert.equal(context.baselineCommit, originTip);
      assert.equal(context.upstreamRef, 'refs/remotes/origin/master');
    }
    assert.equal(git(f.repo, ['rev-parse', 'refs/heads/master']), headBefore);
    assert.equal(git(f.repo, ['status', '--porcelain=v1']), statusBefore);
  } finally { f.close(); }
});

test('the 2026-09-12 shape: a diverged, dirty local checkout does not stop a dependent whose dependency is on origin', async () => {
  const f = repoFixture();
  try {
    // Local canonical: Orbit's own completion-log commits that never pushed.
    commitOn(f.repo, 'master', f.base, 'COMPLETION_LOG.md', 'local-only log row\n');
    // Origin: the dependency shipped there.
    const dependency = commitOn(f.repo, 'shipped', f.base, 'dependency.txt', 'dependency\n');
    git(f.repo, ['checkout', 'master']);
    git(f.repo, ['update-ref', 'refs/remotes/origin/master', dependency]);
    // An operator edit in a tracked file, uncommitted.
    writeFileSync(join(f.repo, 'base.txt'), 'operator edit in progress\n');
    addDependency(f.db, { id: 1, number: 7412, runCommit: dependency });
    const headBefore = git(f.repo, ['rev-parse', 'refs/heads/master']);
    const statusBefore = git(f.repo, ['status', '--porcelain=v1']);

    for (const context of [await prepareAsync(f, candidate('7412')), prepareSync(f, candidate('7412'))]) {
      assert.equal(context.baselineCommit, dependency);
      assert.equal(context.upstreamRef, 'refs/remotes/origin/master');
      assert.equal(context.dependencyCommits[0].commit, dependency);
    }
    assert.equal(git(f.repo, ['rev-parse', 'refs/heads/master']), headBefore);
    assert.equal(git(f.repo, ['status', '--porcelain=v1']), statusBefore);
  } finally { f.close(); }
});

test('a dependency that exists only in the local checkout waits, and says it is not on origin yet', async () => {
  const f = repoFixture();
  try {
    const localOnly = commitOn(f.repo, 'master', f.base, 'dependency.txt', 'local only\n');
    addDependency(f.db, { id: 1, number: 7412, runCommit: localOnly });

    await assert.rejects(prepareAsync(f, candidate('7412')), error => {
      assert.equal(error.code, 'DEPENDENCY_BASELINE_BLOCKED');
      assert.match(error.message, new RegExp(`orbit#7412 commit ${localOnly}`));
      assert.match(error.message, /not on refs\/remotes\/origin\/master yet/);
      assert.doesNotMatch(error.message, /clean descendant/);
      return true;
    });
    assert.throws(() => prepareSync(f, candidate('7412')), /not on refs\/remotes\/origin\/master yet/);
  } finally { f.close(); }
});

test('an explicitly local-only project launches a dependent from a clean local canonical commit ahead of stale upstream', async () => {
  const f = repoFixture();
  try {
    const localOnly = commitOn(f.repo, 'master', f.base, 'dependency.txt', 'integrated locally\n');
    addDependency(f.db, { id: 1, number: 2, runCommit: localOnly });

    for (const context of [
      await prepareAsync(f, candidate('2'), 'commit-only'),
      prepareSync(f, candidate('2'), 'commit-only'),
    ]) {
      assert.equal(context.baselineCommit, localOnly);
      assert.equal(context.upstreamRef, null);
      assert.equal(context.publicationContract.authority, 'local-canonical');
      assert.equal(context.dependencyCommits[0].commit, localOnly);
    }
  } finally { f.close(); }
});

test('a remote-backed dependent stays waiting until publication advances the authority, then launches without requeue', async () => {
  const f = repoFixture();
  try {
    const integratedLocally = commitOn(f.repo, 'master', f.base, 'dependency.txt', 'integrated locally\n');
    addDependency(f.db, { id: 1, number: 2, runCommit: integratedLocally });
    const dependent = candidate('2');

    await assert.rejects(prepareAsync(f, dependent, 'push-upstream'), error => {
      assert.equal(error.code, 'DEPENDENCY_BASELINE_BLOCKED');
      assert.equal(error.publicationContract.authority, 'remote-canonical');
      assert.match(dependencyBaselineWaitUserMessage(dependencyBaselineBlockerFromError(error)), /Waiting for/);
      return true;
    });

    git(f.repo, ['push', 'origin', `${integratedLocally}:refs/heads/master`]);
    git(f.repo, ['fetch', 'origin', 'master']);

    const context = await prepareAsync(f, dependent, 'push-upstream');
    assert.equal(context.baselineCommit, integratedLocally);
    assert.equal(context.dependencyCommits[0].commit, integratedLocally);
    assert.equal(dependent.id, 100, 'the same queued row is released; no requeue is required');
  } finally { f.close(); }
});

test('a true canonical divergence is a needs-attention dependency block with exact local-only commits', async () => {
  const f = repoFixture();
  try {
    const localOnly = commitOn(f.repo, 'master', f.base, 'local-log.txt', 'local projection\n');
    const upstream = commitOn(f.repo, 'published', f.base, 'published.txt', 'upstream work\n');
    const dependency = commitOn(f.repo, 'dependency-only', f.base, 'dependency.txt', 'not published\n');
    git(f.repo, ['checkout', 'master']);
    git(f.repo, ['update-ref', 'refs/remotes/origin/master', upstream]);
    addDependency(f.db, { id: 1, number: 7412, runCommit: dependency });

    for (const invoke of [() => prepareAsync(f, candidate('7412')), () => Promise.resolve().then(() => prepareSync(f, candidate('7412')))]) {
      await assert.rejects(invoke(), error => {
        assert.equal(error.code, 'DEPENDENCY_BASELINE_BLOCKED');
        assert.deepEqual(error.canonicalDivergence.localOnlyCommits, [{
          hash: localOnly,
          subject: 'master-local-log.txt',
        }]);
        const blocker = dependencyBaselineBlockerFromError(error);
        const message = dependencyBaselineWaitUserMessage(blocker);
        assert.match(message, /Needs attention/);
        assert.match(message, new RegExp(localOnly));
        assert.match(message, /master-local-log\.txt/);
        assert.match(message, /merge origin\/master into master/i);
        assert.doesNotMatch(message, /recheck automatically|starts automatically/i);

        const [item] = assignQueueAllSections([{
          status: 'waiting',
          dependsOn: '7412',
          metadata: {
            prelaunchDeferral: {
              state: 'needs-attention',
              reason: 'dependency_baseline',
              waitingReason: message,
            },
          },
        }]);
        assert.equal(item.section, 'needs-attention');
        assert.equal(item.needsAttentionReason, message);
        return true;
      });
    }
  } finally { f.close(); }
});

test('an explicitly local-only repository with no remote keeps launching from the local canonical tip', async () => {
  const f = repoFixture({ remote: false });
  try {
    const local = commitOn(f.repo, 'master', f.base, 'local.txt', 'local\n');
    addDependency(f.db, { id: 1, number: 7412, runCommit: local });
    for (const context of [await prepareAsync(f, candidate('7412'), 'commit-only'), prepareSync(f, candidate('7412'), 'commit-only')]) {
      assert.equal(context.baselineCommit, local);
      assert.equal(context.upstreamRef, null);
    }
  } finally { f.close(); }
});

test('a required remote authority that is unavailable becomes a named dependency wait', async () => {
  const f = repoFixture({ remote: false });
  try {
    const local = commitOn(f.repo, 'master', f.base, 'local.txt', 'local\n');
    addDependency(f.db, { id: 1, number: 7412, runCommit: local });
    await assert.rejects(prepareAsync(f, candidate('7412'), 'push-upstream'), error => {
      assert.equal(error.code, 'DEPENDENCY_BASELINE_BLOCKED');
      assert.equal(error.publicationContract.authority, 'remote-canonical');
      assert.match(error.message, /remote publication authority/i);
      const message = dependencyBaselineWaitUserMessage(dependencyBaselineBlockerFromError(error));
      assert.match(message, /Waiting for Authoritative dependency baseline/);
      assert.match(message, /no agent has been started/);
      return true;
    });
  } finally { f.close(); }
});

// ── slot reuse: line-ending-only differences are not agent work ────────────────

const RUN_TIP = 'b'.repeat(40);
const CANONICAL_TIP = 'c'.repeat(40);

function slotFixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT, launch_attempt_id TEXT);`);
  ensureRunLifecycleSchema(db);
  ensureSlotOwnershipReconcilerSchema(db);
  const worktreePath = mkdtempSync(join(tmpdir(), 'orbit-slot-line-endings-'));
  const ownership = {
    slug: 'orbit', queueRowId: 12054, runToken: 'token-12054', canonicalRef: 'refs/heads/master',
    baselineCommit: 'a'.repeat(40), runBranch: 'run/q12054', worktreePath, slotId: 3,
  };
  db.prepare(`INSERT INTO prompts (id, project, status, metadata, launch_attempt_id)
    VALUES (12054, 'orbit', 'completed', '{}', 'attempt-12054')`).run();
  db.prepare(`INSERT INTO worktree_dependency_pool
    (slug, slot_id, worktree_path, state, owner_queue_row_id, owner_run_token, owner_pid, owner_process_started_at, created_at, updated_at)
    VALUES ('orbit', 3, ?, 'owned', 12054, 'token-12054', NULL, NULL, '2030-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z')`).run(worktreePath);
  db.prepare(`INSERT INTO worktree_run_lifecycle
    (queue_row_id, slug, state, ownership_json, owner_pid, owner_process_started_at, created_at, updated_at)
    VALUES (12054, 'orbit', 'finalizing', ?, NULL, NULL, '2030-01-01T00:00:00.000Z', '2030-01-01T00:00:00.000Z')`).run(JSON.stringify(ownership));
  return { db, worktreePath };
}

// status: what `git status` reports. contentChanged: the tracked paths that still
// differ when CR at end of line is ignored (`git diff --ignore-cr-at-eol`). The
// plain `git diff HEAD` names every tracked modification in the status.
function slotGit(status, contentChanged) {
  const modified = status.split('\n').filter(line => /^( M|M |MM)/.test(line)).map(line => line.slice(3));
  const listing = (list, z) => {
    const out = list.join(z ? '\0' : '\n');
    return out ? `${out}${z ? '\0' : '\n'}` : '';
  };
  return async (_cwd, args) => {
    const joined = args.join(' ');
    const z = args.includes('-z');
    if (args[0] === 'status') return { ok: true, status: 0, stdout: z ? status.replace(/\n/g, '\0') : status, stderr: '' };
    if (args[0] === 'diff' && args.includes('--ignore-cr-at-eol')) return { ok: true, status: 0, stdout: listing(contentChanged, z), stderr: '' };
    if (args[0] === 'diff') return { ok: true, status: 0, stdout: listing(modified, z), stderr: '' };
    if (joined.startsWith('show-ref --verify')) return { ok: true, status: 0, stdout: '', stderr: '' };
    if (joined.includes('refs/heads/run/q12054') && args[0] === 'rev-parse') return { ok: true, status: 0, stdout: RUN_TIP, stderr: '' };
    if (joined.includes('refs/heads/master') && args[0] === 'rev-parse') return { ok: true, status: 0, stdout: CANONICAL_TIP, stderr: '' };
    if (args[0] === 'rev-parse' && joined.includes('HEAD^{commit}')) return { ok: true, status: 0, stdout: RUN_TIP, stderr: '' };
    if (joined.startsWith('merge-base --is-ancestor')) return { ok: true, status: 0, stdout: '', stderr: '' };
    if (args[0] === 'checkout') return { ok: true, status: 0, stdout: '', stderr: '' };
    return { ok: false, status: 1, stdout: '', stderr: `unexpected git command: ${joined}` };
  };
}

const slot3Status = ' M AGENTS.md\n M CLAUDE.md\n M ORBIT.md\n M tests/audit-list-pagination.test.mjs\n M scripts/server-supervisor-maintenance.mjs\n M orbit-mobile/src/hooks/useAuth.ts\n?? .orbit-pool-owner.json\n';

test('the slot-3 shape: a finished slot dirty only by scaffold files and line endings is released', async () => {
  const f = slotFixture();
  try {
    const result = await reconcileSlotOwnershipInvariant({
      db: f.db,
      projectRootsBySlug: { orbit: f.worktreePath },
      canonicalRefsBySlug: { orbit: 'refs/heads/master' },
      graceMs: 0,
      runGit: slotGit(slot3Status, ['AGENTS.md', 'CLAUDE.md', 'ORBIT.md']),
      detectWorktreeProcesses: async () => ({ processes: [], diagnostics: [] }),
      detectPersistentServices: async () => ({ services: [], diagnostics: [] }),
    });
    assert.equal(result.repaired.length, 1);
    assert.equal(f.db.prepare('SELECT state FROM worktree_dependency_pool WHERE slot_id = 3').get().state, 'available');
  } finally {
    f.db.close();
    rmSync(f.worktreePath, { recursive: true, force: true });
  }
});

test('a real content edit among line-ending-only files still blocks the slot, naming only the real edit', async () => {
  const f = slotFixture();
  try {
    const status = `${slot3Status} M src/unfinished.js\n`;
    const result = await reconcileSlotOwnershipInvariant({
      db: f.db,
      projectRootsBySlug: { orbit: f.worktreePath },
      canonicalRefsBySlug: { orbit: 'refs/heads/master' },
      graceMs: 0,
      runGit: slotGit(status, ['AGENTS.md', 'src/unfinished.js']),
      detectWorktreeProcesses: async () => ({ processes: [], diagnostics: [] }),
      detectPersistentServices: async () => ({ services: [], diagnostics: [] }),
    });
    assert.equal(result.retained[0]?.reason, 'dirty-working-tree');
    const held = f.db.prepare('SELECT state, last_error FROM worktree_dependency_pool WHERE slot_id = 3').get();
    assert.equal(held.state, 'blocked');
    assert.match(held.last_error, /src\/unfinished\.js/);
    assert.doesNotMatch(held.last_error, /audit-list-pagination|useAuth/);
  } finally {
    f.db.close();
    rmSync(f.worktreePath, { recursive: true, force: true });
  }
});

test('the process-exit return path also ignores line-ending-only files', async () => {
  const f = slotFixture();
  try {
    const result = await returnDependencyPoolSlot({
      db: f.db,
      projectRoot: f.worktreePath,
      queueRowId: 12054,
      baselineCommit: 'a'.repeat(40),
      ownerIsLive: () => false,
      runGit: slotGit(`${slot3Status} M src/not-committed.js\n`, ['CLAUDE.md', 'src/not-committed.js']),
    });
    assert.equal(result.reason, 'dirty-working-tree');
    assert.deepEqual(result.changedPaths, ['src/not-committed.js']);
  } finally {
    f.db.close();
    rmSync(f.worktreePath, { recursive: true, force: true });
  }
});

test('drops status-modified/no-diff text=auto files while keeping content and untracked paths', async () => {
  const root = mkdtempSync(join(TEST_ROOT, 'line-ending-no-diff-'));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  try {
    git(repo, ['init', '-b', 'master']);
    git(repo, ['config', 'user.email', 'orbit-test@example.invalid']);
    git(repo, ['config', 'user.name', 'Orbit Test']);
    git(repo, ['config', 'core.autocrlf', 'false']);
    writeFileSync(join(repo, '.gitattributes'), '* text=auto\n');
    writeFileSync(join(repo, 'mixed.txt'), 'alpha\nbeta\n');
    writeFileSync(join(repo, 'content.txt'), 'before\n');
    git(repo, ['add', '--', '.gitattributes', 'mixed.txt', 'content.txt']);
    git(repo, ['commit', '-m', 'base']);

    writeFileSync(join(repo, 'mixed.txt'), Buffer.from('alpha\r\nbeta\n'));
    writeFileSync(join(repo, 'content.txt'), 'after\n');
    writeFileSync(join(repo, 'untracked.txt'), 'untracked\n');

    assert.equal(gitResult(repo, ['status', '--porcelain']).stdout.trimEnd(), ' M content.txt\n M mixed.txt\n?? untracked.txt');
    assert.equal(git(repo, ['diff', '--name-only', 'HEAD']), 'content.txt');
    assert.equal(git(repo, ['diff', '--ignore-cr-at-eol', '--name-only', 'HEAD']), 'content.txt');

    const result = await withoutLineEndingOnlyChanges({
      worktreePath: repo,
      entries: [
        { path: 'content.txt', code: ' M' },
        { path: 'mixed.txt', code: ' M' },
        { path: 'untracked.txt', code: '??' },
      ],
      runGit: gitResult,
    });
    assert.deepEqual(result, ['content.txt', 'untracked.txt']);

    const allPaths = ['content.txt', 'mixed.txt', 'untracked.txt'];
    assert.deepEqual(await withoutLineEndingOnlyChanges({
      worktreePath: repo,
      entries: allPaths.map(path => ({ path, code: path === 'untracked.txt' ? '??' : ' M' })),
      runGit: async () => ({ ok: false, status: 128, stdout: '', stderr: 'git unavailable' }),
    }), allPaths);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('judges truncated whole-tree diff results per candidate path', async () => {
  const entries = Array.from({ length: 200 }, (_, index) => ({ path: `line-${String(index).padStart(3, '0')}.txt`, code: ' M' }));
  entries.push({ path: 'real.txt', code: ' M' });
  const calls = [];
  const result = await withoutLineEndingOnlyChanges({
    worktreePath: 'C:/fixture',
    entries,
    runGit: async (_cwd, args) => {
      calls.push(args);
      return { ok: true, status: 0, stdout: 'real.txt\0', stderr: '' };
    },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls.every(args => args.at(-1) === '--'), true);
  assert.deepEqual(result, ['real.txt']);
});

test('.gitattributes normalizes every text file, not a file literally named text=auto', () => {
  const firstLine = readFileSync(resolve('.gitattributes'), 'utf8').split(/\r?\n/)[0];
  assert.equal(firstLine, '* text=auto');
});
