// The completion-log commit is built on current origin, published through the
// normal writer gate/hooks, and only then fast-forwarded into local canonical.
//
// 2026-09-12: every completion-log commit was built on the LOCAL canonical tip,
// fast-forwarded into the operator's checked-out master, and then pushed from it.
// With that checkout 97 commits behind origin (tracked files dirty, so the checkout
// sync refused to advance), each push was rejected:
//   [queue] Auto-push #7412: Committed locally; push failed ... (publish state:
//   commit is not on refs/remotes/origin/master)
// Four orbit-auto commits stranded locally, diverged the checkout from origin, and
// fed the dependency-baseline refusal that parked #7413, #7416 and #7418.
//
// Constitution 1.6: for a repository with a remote, origin's canonical ref is the
// truth. Commit 1a1764c39c77c2de988178113b520f31a56f4d80 introduced the stale
// local-base behavior; the regression test below preserves its exact topology.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, get } from 'node:http';
import { resolve, join } from 'node:path';
import { DatabaseSync } from './helpers/sqlite.mjs';

import {
  makeIsolationClaimHook,
  provisionRunWorktree,
  getRunLifecycle,
  transitionRunLifecycle,
  clearRunOwnerProcess,
  defaultRunGit,
  defaultRunGitAsync,
} from '../src/worktree-run-isolation.js';
import { integrateIsolatedRun, projectCompletionEntry } from '../src/worktree-run-integration.js';
import { RUN_LIFECYCLE_STATES } from '../src/worktree-isolation-contracts.js';
import {
  configurePublicationWriterGateRuntime,
  publicationWriterGateRuntime,
  resetPublicationWriterGateRuntimeForTests,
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

async function integratedRun({ db, repo, rowId, promptNumber }) {
  db.prepare("INSERT INTO prompts (id, project, status, metadata, report_status) VALUES (?, 'canary', 'completed', '{}', 'Shipped')").run(rowId);
  const baseline = git(repo, ['rev-parse', 'refs/heads/master']).toLowerCase();
  makeIsolationClaimHook({ slug: 'canary', projectRoot: repo, canonicalRef: 'refs/heads/master', baselineCommit: baseline })(db, rowId);
  const ownership = getRunLifecycle(db, rowId).ownership;
  provisionRunWorktree({ db, projectRoot: repo, ownership });
  transitionRunLifecycle(db, rowId, RUN_LIFECYCLE_STATES.RUNNING);
  writeFileSync(join(ownership.worktreePath, 'a.txt'), `work ${promptNumber}\n`);
  git(ownership.worktreePath, ['add', '--', 'a.txt']);
  git(ownership.worktreePath, ['commit', '-m', `[Canary] Prompt #${promptNumber} — work`]);
  const runCommit = git(repo, ['rev-parse', `refs/heads/${ownership.runBranch}`]).toLowerCase();
  db.prepare('UPDATE prompts SET commit_verified_hash = ?, commit_verified_at = CURRENT_TIMESTAMP WHERE id = ?').run(runCommit, rowId);
  clearRunOwnerProcess(db, rowId);
  const integrated = await integrateIsolatedRun({ db, projectRoot: repo, queueRowId: rowId, promptNumber, description: 'origin projection' });
  assert.equal(integrated.state, 'integrated', JSON.stringify(integrated));
  return db.prepare('SELECT integrated_commit_hash FROM prompts WHERE id = ?').get(rowId).integrated_commit_hash;
}

test('the incident shape: a run publishes, then projection fast-forwards a stale canonical without leaving local-only commits', async () => {
  const { root, repo, db, close } = fixture('proj-origin-');
  try {
    const integratedCommit = await integratedRun({ db, repo, rowId: 301, promptNumber: 7412 });

    // origin exists, and master tracks it.
    const bare = join(root, 'origin.git');
    git(root, ['init', '--bare', '-b', 'master', bare]);
    git(repo, ['remote', 'add', 'origin', bare]);
    git(repo, ['push', '-q', '--no-verify', '-u', 'origin', 'master']);
    db.prepare(`UPDATE prompts
      SET integration_push_state = 'pushed', push_confirmed_at = 'confirmed',
          terminal_reason = ?
      WHERE id = 301`).run(JSON.stringify({
        state: 'SHIPPED',
        evidence: { integrationCommit: integratedCommit, remoteConfirmed: true },
      }));

    // Another writer advances origin; this repo has NOT fetched, so its
    // refs/remotes/origin/master is stale and its local master is behind.
    const other = join(root, 'other');
    git(root, ['clone', '-q', bare, other]);
    git(other, ['config', 'user.email', 'other@example.invalid']);
    git(other, ['config', 'user.name', 'Other Writer']);
    writeFileSync(join(other, 'b.txt'), 'someone else shipped\n');
    git(other, ['add', '--', 'b.txt']);
    git(other, ['commit', '-m', 'other writer ships']);
    git(other, ['push', '-q', '--no-verify', 'origin', 'master']);
    const otherTip = git(other, ['rev-parse', 'HEAD']).toLowerCase();

    // The operator has an uncommitted edit in a tracked file.
    writeFileSync(join(repo, 'a.txt'), 'operator edit in progress\n');
    const localBefore = git(repo, ['rev-parse', 'refs/heads/master']).toLowerCase();
    const statusBefore = git(repo, ['status', '--porcelain=v1']);

    const projected = await projectCompletionEntry({
      db, projectRoot: repo, queueRowId: 301, promptNumber: 7412, description: 'origin projection',
      status: 'completed', filesChanged: ['a.txt'], sourceNode: 'ChrisPC',
    });

    assert.equal(projected.state, 'projected', JSON.stringify(projected));
    assert.equal(projected.publishedTo, 'upstream');
    assert.equal(projected.upstreamRef, 'refs/remotes/origin/master');

    const originTip = git(bare, ['rev-parse', 'refs/heads/master']).toLowerCase();
    assert.equal(originTip, projected.projectionCommit, 'origin holds the projection commit');
    git(bare, ['merge-base', '--is-ancestor', otherTip, originTip]);
    git(bare, ['merge-base', '--is-ancestor', localBefore, originTip]);
    const projectedLog = git(bare, ['show', `${originTip}:COMPLETION_LOG.md`]);
    assert.match(projectedLog, /^\| #7412 \| ✅ \|/m);
    assert.match(git(bare, ['show', `${originTip}:COMPLETION_LOG.archive.md`]), new RegExp(`\\*\\*Commit:\\*\\* ${integratedCommit}`));
    assert.match(git(bare, ['show', `${originTip}:b.txt`]), /someone else shipped/);

    assert.equal(git(repo, ['rev-parse', 'refs/heads/master']).toLowerCase(), originTip, 'canonical fast-forwards after remote publication');
    assert.equal(git(repo, ['rev-list', '--count', 'refs/remotes/origin/master..refs/heads/master']), '0');
    assert.equal(git(repo, ['rev-list', '--count', 'refs/heads/master..refs/remotes/origin/master']), '0');
    assert.equal(git(repo, ['status', '--porcelain=v1']), statusBefore, 'the operator edit is untouched');
    assert.equal(readFileSync(join(repo, 'a.txt'), 'utf8'), 'operator edit in progress\n');
    assert.equal(git(repo, ['rev-parse', 'refs/remotes/origin/master']).toLowerCase(), originTip, 'the tracking ref reflects the push');
  } finally { close(); }
});

test('a repository with no remote keeps publishing the projection to the local canonical branch', async () => {
  const { repo, db, close } = fixture('proj-local-');
  try {
    await integratedRun({ db, repo, rowId: 302, promptNumber: 7413 });
    const localBefore = git(repo, ['rev-parse', 'refs/heads/master']).toLowerCase();
    const projected = await projectCompletionEntry({
      db, projectRoot: repo, queueRowId: 302, promptNumber: 7413, description: 'local projection',
      status: 'completed', filesChanged: ['a.txt'], sourceNode: 'ChrisPC',
    });
    assert.equal(projected.state, 'projected', JSON.stringify(projected));
    assert.notEqual(projected.publishedTo, 'upstream');
    const localAfter = git(repo, ['rev-parse', 'refs/heads/master']).toLowerCase();
    assert.equal(localAfter, projected.projectionCommit);
    assert.notEqual(localAfter, localBefore);
  } finally { close(); }
});

test('a run that pushes its own commit projects the settled Shipped verdict, run commit, and files', async () => {
  const { root, repo, db, close } = fixture('proj-already-reachable-');
  try {
    writeFileSync(join(repo, 'COMPLETION_LOG.md'), `${readFileSync(join(repo, 'COMPLETION_LOG.md'), 'utf8')}| #308 | ⚠️ Partial | agent push | none | 2026-09-23 |\n`);
    writeFileSync(join(repo, 'COMPLETION_LOG.archive.md'), `${readFileSync(join(repo, 'COMPLETION_LOG.archive.md'), 'utf8')}## PROMPT #308 — agent push\n**Status:** ⚠️ Partial\n**Commit:** none\n**Files changed:** none\n**Queue Row ID:** q308\n\n---\n`);
    git(repo, ['add', '--', 'COMPLETION_LOG.md', 'COMPLETION_LOG.archive.md']);
    git(repo, ['commit', '-m', 'fixture stale projection']);
    const bare = join(root, 'origin.git');
    git(root, ['init', '--bare', '-b', 'master', bare]);
    git(repo, ['remote', 'add', 'origin', bare]);
    git(repo, ['push', '-q', '--no-verify', '-u', 'origin', 'master']);
    const baseline = git(repo, ['rev-parse', 'HEAD']).toLowerCase();
    db.prepare("INSERT INTO prompts (id, project, status, metadata, report_status) VALUES (308, 'canary', 'completed', '{}', 'Shipped')").run();
    makeIsolationClaimHook({ slug: 'canary', projectRoot: repo, canonicalRef: 'refs/heads/master', baselineCommit: baseline })(db, 308);
    const ownership = getRunLifecycle(db, 308).ownership;
    provisionRunWorktree({ db, projectRoot: repo, ownership });
    writeFileSync(join(ownership.worktreePath, 'a.txt'), 'agent pushed this\n');
    git(ownership.worktreePath, ['add', '--', 'a.txt']);
    git(ownership.worktreePath, ['commit', '-m', '[Canary] Prompt #308 — work']);
    const runCommit = git(ownership.worktreePath, ['rev-parse', 'HEAD']).toLowerCase();
    git(ownership.worktreePath, ['push', '-q', '--no-verify', 'origin', 'HEAD:master']);
    git(bare, ['merge-base', '--is-ancestor', runCommit, 'refs/heads/master']);
    db.prepare(`UPDATE prompts SET status = 'completed', verdict = 'shipped',
      commit_verified_hash = ?, run_commit_hash = ?, integrated_commit_hash = ?,
      integration_push_state = 'pushed', push_confirmed_at = 'confirmed',
      terminal_reason = ?, metadata = ? WHERE id = 308`).run(
      runCommit, runCommit, runCommit,
      JSON.stringify({ state: 'SHIPPED', evidence: { remoteConfirmed: true } }),
      JSON.stringify({
        worktreeIntegration: {
          state: 'already-done', mode: 'commits-already-reachable', citedCommit: runCommit,
          integrationCommit: runCommit, changedPaths: [],
        },
        worktreeProjection: { state: 'projected', projectionCommit: baseline },
      }),
    );
    transitionRunLifecycle(db, 308, RUN_LIFECYCLE_STATES.INTEGRATED, { force: true });
    const projected = await projectCompletionEntry({
      db, projectRoot: repo, queueRowId: 308, promptNumber: 308,
      description: 'agent push', filesChanged: [], status: 'failed', explicitRetry: true,
    });
    assert.equal(projected.state, 'projected', JSON.stringify(projected));
    const row = db.prepare('SELECT status, verdict, run_commit_hash FROM prompts WHERE id = 308').get();
    assert.deepEqual(row, { status: 'completed', verdict: 'shipped', run_commit_hash: runCommit });
    const tip = git(bare, ['rev-parse', 'refs/heads/master']);
    assert.match(git(bare, ['show', `${tip}:COMPLETION_LOG.md`]), /^\| #308 \| ✅/m);
    const archive = git(bare, ['show', `${tip}:COMPLETION_LOG.archive.md`]);
    assert.match(archive, /\*\*Status:\*\* ✅ Shipped/);
    assert.match(archive, new RegExp(`\\*\\*Commit:\\*\\* ${runCommit}`));
    assert.match(archive, /\*\*Files changed:\*\* a\.txt/);
  } finally { close(); }
});

test('both server call sites skip the local-master auto-push when the projection already reached origin', () => {
  const server = readFileSync(resolve('src/server.js'), 'utf8');
  const guards = server.match(/publishedTo !== 'upstream'/g) || [];
  assert.equal(guards.length, 2, 'the finalize path and the terminal-row path both guard runPostCompletionAutoPush');
});

function deferred() {
  let resolvePromise;
  const promise = new Promise(resolvePromise_ => { resolvePromise = resolvePromise_; });
  return { promise, resolve: resolvePromise };
}

function listenForProjectionResponsiveness() {
  const server = createServer((request, response) => {
    if (request.url === '/health') response.end('healthy');
    else if (request.url === '/mcp') response.end('{"jsonrpc":"2.0","result":"responsive"}');
    else response.writeHead(404).end();
  });
  return new Promise(resolveServer => {
    server.listen(0, '127.0.0.1', () => resolveServer(server));
  });
}

function requestProjectionEndpoint(server, path) {
  return new Promise((resolveRequest, rejectRequest) => {
    const { port } = server.address();
    const request = get({ host: '127.0.0.1', port, path }, response => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolveRequest({ status: response.statusCode, body }));
    });
    request.on('error', rejectRequest);
  });
}

function closeServer(server) {
  return new Promise(resolveServer => server.close(resolveServer));
}

test('held fake remote Git leaves health, MCP, and timers responsive while every projection remote operation bypasses runGit', {
  timeout: 120_000,
}, async () => {
  const cases = [
    { name: 'success', push: { ok: true, status: 0, stdout: '', stderr: '' }, state: 'projected', completion: 'completion-projection-push-complete' },
    { name: 'rejection', push: { ok: false, status: 1, stdout: '[rejected] non-fast-forward', stderr: '' }, state: 'retryable-failure', completion: 'completion-projection-push-refused', contention: true },
    { name: 'timeout', push: { ok: false, status: null, stdout: '', stderr: 'fake Git timed out', error: { code: 'ETIMEDOUT' } }, state: 'retryable-failure', completion: 'completion-projection-push-refused' },
    { name: 'failure', push: { ok: false, status: 128, stdout: '', stderr: 'fake Git failure' }, state: 'retryable-failure', completion: 'completion-projection-push-refused' },
  ];

  for (const scenario of cases) {
    const { root, repo, db, close } = fixture(`projection-remote-offload-${scenario.name}-`);
    const gateDb = new DatabaseSync(':memory:');
    let server;
    let releasePath;
    try {
      const integratedCommit = await integratedRun({ db, repo, rowId: 75330, promptNumber: 7533 });
      const bare = join(root, 'origin.git');
      git(root, ['init', '--bare', '-b', 'master', bare]);
      git(repo, ['remote', 'add', 'origin', bare]);
      git(repo, ['push', '-q', '--no-verify', '-u', 'origin', 'master']);
      db.prepare(`UPDATE prompts SET integration_push_state = 'pushed', push_confirmed_at = 'confirmed', terminal_reason = ? WHERE id = 75330`).run(JSON.stringify({
        state: 'SHIPPED', evidence: { integrationCommit: integratedCommit, remoteConfirmed: true },
      }));

      const identity = {
        ok: true,
        repositoryIdentity: `git-common-dir:${({ success: 'a', rejection: 'b', timeout: 'c', failure: 'd' })[scenario.name].repeat(64)}`,
        gitCommonDir: join(repo, '.git'),
        comparisonKey: `projection-remote-offload-${scenario.name}`,
      };
      configurePublicationWriterGateRuntime({
        db: gateDb,
        projects: { canary: { path: repo } },
        identityResolver: () => identity,
      });

      const pushStarted = deferred();
      releasePath = join(root, `release-fake-git-${scenario.name}`);
      const fakeGit = join(root, `fake-git-${scenario.name}.mjs`);
      writeFileSync(fakeGit, [
        "import { existsSync } from 'node:fs';",
        "const releasePath = process.argv[2];",
        "process.stdout.write('started\\n');",
        "const wait = () => existsSync(releasePath) ? process.exit(0) : setTimeout(wait, 5);",
        'wait();',
        '',
      ].join('\n'));
      const synchronousRemoteCalls = [];
      const asynchronousRemoteCalls = [];
      const runGit = (cwd, args, options) => {
        if (args[0] === 'push' || args[0] === 'fetch') {
          synchronousRemoteCalls.push([...args]);
          throw new Error(`remote Git must not use the synchronous seam: ${args.join(' ')}`);
        }
        return defaultRunGit(cwd, args, options);
      };
      const runGitAsync = async (cwd, args, options) => {
        if (args[0] === 'fetch') {
          asynchronousRemoteCalls.push([...args]);
          return { ok: true, status: 0, stdout: '', stderr: '', error: null };
        }
        if (args[0] === 'push') {
          asynchronousRemoteCalls.push([...args]);
          return await new Promise((resolvePush, rejectPush) => {
            const fake = spawn(process.execPath, [fakeGit, releasePath], {
              cwd,
              stdio: ['ignore', 'pipe', 'pipe'],
              windowsHide: process.platform === 'win32',
            });
            fake.stdout.once('data', () => pushStarted.resolve());
            fake.once('error', rejectPush);
            fake.once('close', () => resolvePush(scenario.push));
          });
        }
        return defaultRunGitAsync(cwd, args, options);
      };

      const projection = projectCompletionEntry({
        db, projectRoot: repo, queueRowId: 75330, promptNumber: 7533,
        description: `held fake Git ${scenario.name}`, status: 'completed', filesChanged: ['a.txt'],
        runGit, runGitAsync, maxCasRetries: 1, maxCasRetryDurationMs: 1_000,
        syncCanonicalWorktree: async () => ({ syncedPaths: [], skippedPaths: [] }),
      });

      await pushStarted.promise;
      server = await listenForProjectionResponsiveness();
      let timerFired = false;
      const timer = new Promise(resolveTimer => setTimeout(() => { timerFired = true; resolveTimer(); }, 20));
      const [health, mcp] = await Promise.all([
        requestProjectionEndpoint(server, '/health'),
        requestProjectionEndpoint(server, '/mcp'),
      ]);
      await timer;
      assert.deepEqual(health, { status: 200, body: 'healthy' }, `${scenario.name}: health request was blocked`);
      assert.deepEqual(mcp, { status: 200, body: '{"jsonrpc":"2.0","result":"responsive"}' }, `${scenario.name}: MCP request was blocked`);
      assert.equal(timerFired, true, `${scenario.name}: main-thread timer was blocked`);
      writeFileSync(releasePath, 'release\n');

      const result = await projection;
      assert.equal(result.state, scenario.state, `${scenario.name}: ${JSON.stringify(result)}`);
      assert.deepEqual(synchronousRemoteCalls, [], `${scenario.name}: synchronous remote Git calls`);
      assert.ok(asynchronousRemoteCalls.some(args => args[0] === 'fetch'), `${scenario.name}: upstream refresh must use fake async Git`);
      assert.ok(asynchronousRemoteCalls.some(args => args[0] === 'push'), `${scenario.name}: push must use fake async Git`);
      if (scenario.contention) {
        assert.ok(result.diagnostics.contentionCount >= 1, `${scenario.name}: rejection must remain ordinary contention`);
      }
      const gateSnapshot = publicationWriterGateRuntime().store.snapshot();
      const projectionPermit = gateSnapshot.permits.find(permit => permit.writerSite === 'worktree-run-integration:completion-projection-push');
      const projectionCompletion = gateSnapshot.completions.find(completion => completion.permitId === projectionPermit?.permitId);
      assert.ok(projectionCompletion, `${scenario.name}: writer gate must always complete the projection permit`);
      assert.equal(projectionCompletion.detail.outcome, scenario.completion, `${scenario.name}: writer gate completion outcome`);
    } finally {
      if (releasePath && !existsSync(releasePath)) writeFileSync(releasePath, 'release\n');
      if (server) await closeServer(server);
      resetPublicationWriterGateRuntimeForTests();
      try { gateDb.close(); } catch { /* best effort */ }
      close();
    }
  }
});
