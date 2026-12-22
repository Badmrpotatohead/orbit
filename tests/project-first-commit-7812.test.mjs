import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import vm from 'node:vm';
import policy from '../src/modules/pipeline-action-policy.cjs';

const scratch = resolve('.orbit/tmp');
mkdirSync(scratch, { recursive: true });
const root = mkdtempSync(join(scratch, 'first-commit-'));
const priorConfig = process.env.ORBIT_CONFIG_DIR;
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
mkdirSync(process.env.ORBIT_CONFIG_DIR);
writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify({ projects: {}, projectsRoot: root }));
const { prepareRunClaimContext, prepareRunClaimContextAsync, defaultRunGit, defaultRunGitAsync } = await import('../src/worktree-run-isolation.js');
const { createProjectFirstCommit, PROJECT_HAS_NO_COMMITS_MESSAGE } = await import('../src/project-first-commit.js');
const queue = await import('../src/queue.js');
await queue.initQueue();
const entry = { settings: { worktree: { dependencyMode: 'none', nativeRuntime: 'node', nativeModules: [] } } };
const env = { GIT_CONFIG_GLOBAL: join(root, 'no-global-config'), GIT_CONFIG_NOSYSTEM: '1', ORBIT_TEST_DISABLE_GIT_HOOKS: '1' };
const runGit = (cwd, args, options = {}) => defaultRunGit(cwd, args, { ...options, env: { ...env, ...options.env } });
const runGitAsync = (cwd, args, options = {}) => defaultRunGitAsync(cwd, args, { ...options, env: { ...env, ...options.env } });
function git(repo, args) {
  const result = runGit(repo, args);
  assert.equal(result.ok, true, `${args.join(' ')}: ${result.stderr}`);
  return result.stdout;
}
let sequence = 0;
function fixture(branch, identity = true) {
  const repo = join(root, `repo-${++sequence}`);
  mkdirSync(repo);
  git(repo, ['init', '-b', branch]);
  if (identity) {
    git(repo, ['config', 'user.name', 'Fixture User']);
    git(repo, ['config', 'user.email', 'fixture@example.invalid']);
  }
  return repo;
}
test.after(() => {
  queue.getDb().close();
  if (priorConfig === undefined) delete process.env.ORBIT_CONFIG_DIR;
  else process.env.ORBIT_CONFIG_DIR = priorConfig;
  rmSync(root, { recursive: true, force: true });
});

for (const branch of ['master', 'main']) {
  test(`empty ${branch}: actual sync/async launch, first-attempt terminal state, explicit empty commit and launch`, async () => {
    const repo = fixture(branch);
    assert.equal(git(repo, ['symbolic-ref', '-q', 'HEAD']), `refs/heads/${branch}`);
    assert.equal(runGit(repo, ['rev-parse', `refs/heads/${branch}^{commit}`]).status, 128);
    let failure;
    const check = error => {
      assert.equal(error.code, 'project_has_no_commits');
      assert.equal(error.retryable, false);
      assert.equal(error.message, PROJECT_HAS_NO_COMMITS_MESSAGE);
      failure = error;
      return true;
    };
    assert.throws(() => prepareRunClaimContext({ projectRoot: repo, projectEntry: entry, runGit }), check);
    await assert.rejects(prepareRunClaimContextAsync({ projectRoot: repo, projectEntry: entry, runGit: runGitAsync }), check);
    const id = queue.enqueue('fixture', `[Orbit] Prompt #7812 — empty ${branch}`, null, 'pending');
    const settled = queue.recordLaunchDeferral(id, { gate: 'claim-context', reason: failure.message, terminalReason: failure.terminalReason });
    assert.equal(settled.status, 'launch_failed');
    assert.equal(settled.launchState, 'terminal');
    assert.equal(settled.count, 1);
    assert.equal(settled.nextRecheckAt, null);
    const row = queue.getById(id);
    assert.equal(policy.evaluatePipelineAction('retry', row).allowed, false);
    assert.equal(queue.createRetrySuccessor(id).ok, false);
    assert.equal(queue.recordLaunchDeferral(id, { gate: 'claim-context', reason: failure.message }).ok, false);
    const { buildNeedsYouInventory } = await import('../src/needs-you.js');
    const inventory = buildNeedsYouInventory({ rows: [row] });
    assert.match(JSON.stringify(inventory), /create-first-commit/);
    assert.doesNotMatch(JSON.stringify(inventory), /"type":"retry"/);
    assert.equal(git(repo, ['rev-list', '--all', '--max-count=1']), '', 'launch never auto-commits');
    writeFileSync(join(repo, 'staged.txt'), 'keep staged\n');
    git(repo, ['add', 'staged.txt']);
    const index = git(repo, ['ls-files', '--stage']);
    const [a, b] = await Promise.all([
      createProjectFirstCommit(repo, { runGit: runGitAsync }),
      createProjectFirstCommit(repo, { runGit: runGitAsync }),
    ]);
    assert.equal(a.created, true);
    assert.deepEqual(a, b);
    assert.equal(git(repo, ['rev-list', '--count', 'HEAD']), '1');
    assert.equal(git(repo, ['ls-tree', '-r', '--name-only', 'HEAD']), '');
    assert.equal(git(repo, ['log', '-1', '--format=%an <%ae> %s']), 'Fixture User <fixture@example.invalid> Initial commit');
    assert.equal(git(repo, ['ls-files', '--stage']), index);
    assert.equal(git(repo, ['status', '--porcelain']), 'A  staged.txt');
    assert.equal((await createProjectFirstCommit(repo, { runGit: runGitAsync })).created, false);
    const sync = prepareRunClaimContext({ projectRoot: repo, projectEntry: entry, runGit });
    const asyncContext = await prepareRunClaimContextAsync({ projectRoot: repo, projectEntry: entry, runGit: runGitAsync });
    assert.equal(sync.baselineCommit, git(repo, ['rev-parse', 'HEAD']));
    assert.equal(asyncContext.baselineCommit, sync.baselineCommit);
  });
}

test('main with commits and configured master names existing branches in both launch paths', async () => {
  const repo = fixture('main');
  git(repo, ['commit', '--allow-empty', '-m', 'base']);
  const projectEntry = { settings: { worktree: { ...entry.settings.worktree, canonicalBranch: 'master' } } };
  const check = error => error.code === 'project_branch_missing' && error.retryable === false
    && error.message.includes('"master"') && error.message.includes('Available branches: main');
  assert.throws(() => prepareRunClaimContext({ projectRoot: repo, projectEntry, runGit }), check);
  await assert.rejects(prepareRunClaimContextAsync({ projectRoot: repo, projectEntry, runGit: runGitAsync }), check);
  assert.equal(git(repo, ['rev-list', '--count', 'HEAD']), '1');
});

for (const key of ['user.name', 'user.email']) {
  test(`missing ${key}: no invented identity, commit or index mutation`, async () => {
    const repo = fixture('main');
    git(repo, ['config', '--unset', key]);
    await assert.rejects(createProjectFirstCommit(repo, { runGit: runGitAsync }), error => error.message.includes(`${key} is not configured`));
    assert.equal(git(repo, ['rev-list', '--all', '--max-count=1']), '');
  });
}

test('worker launch preserves the typed terminal reason', async () => {
  const repo = fixture('main');
  const { prepareLaunchClaimOffThread } = await import('../src/launch-worker-tasks.js');
  await assert.rejects(prepareLaunchClaimOffThread({ db: queue.getDb(), projectRoot: repo, projectEntry: entry }), error => {
    assert.equal(error.code, 'project_has_no_commits');
    assert.equal(error.terminalReason.retryable, false);
    return true;
  });
});

test('static card waits for live first-commit eligibility without Retry', () => {
  const source = readFileSync('src/modules/pipeline.js', 'utf8');
  const start = source.indexOf('function _rpLaunchFailureEvidenceHtml(');
  const end = source.indexOf('\n// #5761', start);
  const context = { esc: value => String(value) };
  vm.runInNewContext(source.slice(start, end), context);
  const html = context._rpLaunchFailureEvidenceHtml({ queueRowId: 1, terminalReason: {
    reason: 'project_has_no_commits', headline: PROJECT_HAS_NO_COMMITS_MESSAGE,
  } });
  assert.match(html, /data-rp-project-first-commit="1"/);
  assert.doesNotMatch(html, /<button|rpPipelineCreateFirstCommit/);
  assert.doesNotMatch(html, /Retry|Attempts|status=128/);
  assert.ok(html.includes(PROJECT_HAS_NO_COMMITS_MESSAGE));
});

test('first-commit HTTP handler scopes the row, creates only on action, and enables one-click launch', async () => {
  const repo = fixture('main');
  const id = queue.enqueue('click-project', '[Orbit] Prompt #7812 — click', null, 'pending');
  let terminalReason;
  try { prepareRunClaimContext({ projectRoot: repo, projectEntry: entry, runGit }); }
  catch (error) { terminalReason = error.terminalReason; }
  queue.recordLaunchDeferral(id, { gate: 'claim-context', reason: PROJECT_HAS_NO_COMMITS_MESSAGE, terminalReason });
  let handler;
  const source = readFileSync('src/routes/queue.js', 'utf8');
  const start = source.indexOf("  app.post('/queue/:project/:id/first-commit'");
  const end = source.indexOf('\n  app.get(', start);
  const context = {
    app: { post: (_path, _auth, callback) => { handler = callback; } },
    requireLocalhostOrToken() {}, queueGetById: queue.getById, getDb: queue.getDb,
    recoveryProjectRoot: () => repo, config: { projects: { 'click-project': entry } },
    broadcastDeployEvent() {},
    assertGitCapability: (await import('../src/git-capability.js')).assertGitCapability,
    getGitCapability: (await import('../src/git-capability.js')).getGitCapability,
    createProjectFirstCommit: root => createProjectFirstCommit(root, { runGit: runGitAsync }),
    prepareRunClaimContextAsync: input => prepareRunClaimContextAsync({ ...input, runGit: runGitAsync }),
  };
  vm.runInNewContext(source.slice(start, end), context);
  const response = () => ({ statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } });
  const rejected = response();
  await handler({ params: { project: 'other-project', id } }, rejected);
  assert.equal(rejected.statusCode, 404);
  assert.equal(git(repo, ['rev-list', '--all', '--max-count=1']), '');
  const accepted = response();
  await handler({ params: { project: 'click-project', id } }, accepted);
  assert.equal(accepted.statusCode, 200, JSON.stringify(accepted.body));
  assert.equal(accepted.body.created, true);
  const row = queue.getById(id);
  assert.equal(policy.evaluatePipelineAction('retry', row).allowed, true);
  assert.equal(git(repo, ['rev-list', '--count', 'HEAD']), '1');
  const replay = response();
  await handler({ params: { project: 'click-project', id } }, replay);
  assert.equal(replay.statusCode, 409);
  assert.equal(queue.createRetrySuccessor(id).ok, true);
});

test('setup creates empty and ignored-only first commits with the shared message and preserves the normal index', async () => {
  const { initializeProjectGit, ORBIT_INITIAL_COMMIT_MESSAGE } = await import('../src/project-git-initializer.js');
  const { runGitInWorker } = await import('../src/git-executor.js');
  for (const ignoredOnly of [false, true]) {
    const repo = fixture('main');
    if (ignoredOnly) {
      writeFileSync(join(repo, '.git/info/exclude'), '*\n');
      writeFileSync(join(repo, 'ignored.txt'), 'ignored\n');
    }
    const result = await initializeProjectGit(repo, {
      mergeGitignore: async () => {},
      runGit: (cwd, args, options) => runGitInWorker(cwd, args, { ...options,
        env: { ...options.env, ...env, GIT_CONFIG_COUNT: '0' },
      }),
    });
    assert.equal(result.state, 'initialized_committed', JSON.stringify(result));
    assert.equal(git(repo, ['ls-tree', '-r', '--name-only', 'HEAD']), '');
    assert.equal(git(repo, ['log', '-1', '--format=%s']), ORBIT_INITIAL_COMMIT_MESSAGE);
    assert.equal(git(repo, ['rev-list', '--count', 'HEAD']), '1');
  }
});

test('initial setup force-stages and verifies Orbit-owned files that normal ignores omit', async () => {
  const { initializeProjectGit, ORBIT_INITIAL_COMMIT_REQUIRED_PATHS } = await import('../src/project-git-initializer.js');
  const { runGitInWorker } = await import('../src/git-executor.js');
  const repo = fixture('main');
  writeFileSync(join(repo, '.git/info/exclude'), '.codex/orbit-mcp-managed.json\n');
  for (const path of ORBIT_INITIAL_COMMIT_REQUIRED_PATHS) {
    const target = join(repo, ...path.split('/'));
    mkdirSync(resolve(target, '..'), { recursive: true });
    writeFileSync(target, `Orbit owns ${path}\n`);
  }
  const result = await initializeProjectGit(repo, {
    mergeGitignore: async () => {},
    requiredPaths: ORBIT_INITIAL_COMMIT_REQUIRED_PATHS,
    runGit: (cwd, args, options) => runGitInWorker(cwd, args, { ...options,
      env: { ...options.env, ...env, GIT_CONFIG_COUNT: '0' },
    }),
  });
  assert.equal(result.state, 'initialized_committed', JSON.stringify(result));
  for (const path of ORBIT_INITIAL_COMMIT_REQUIRED_PATHS) {
    assert.equal(git(repo, ['cat-file', '-e', `HEAD:${path}`]), '');
  }
  assert.equal(git(repo, ['status', '--porcelain', '--untracked-files=all']), '');
});

test('setup reports missing identity, saves only entered identity on click, and retries registration', async () => {
  const { registerProject, getProjectGitSetupStatus, retryProjectGitSetup, PROJECT_REGISTRATION_SOURCES, projectGitSetupPresentation } = await import('../src/project-registration.js');
  const { configureUserGitIdentity } = await import('../src/project-git-initializer.js');
  const repo = fixture('main', false);
  const globalConfig = join(root, 'clicked-gitconfig');
  const overrides = { GIT_CONFIG_GLOBAL: globalConfig, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_COUNT: '0' };
  const prior = Object.fromEntries(Object.keys(overrides).map(key => [key, process.env[key]]));
  Object.assign(process.env, overrides);
  try {
    const registration = registerProject({ slug: 'identity-setup', path: repo, displayName: 'Identity setup', source: PROJECT_REGISTRATION_SOURCES.NEW_LOCAL_IMPORT });
    await registration.settlement;
    const blocked = await getProjectGitSetupStatus('identity-setup');
    assert.equal(blocked.setupReady, false);
    assert.equal(blocked.failureStage, 'identity_missing');
    assert.match(blocked.message, /Choose the name and email/);
    assert.match(blocked.fix, /name and email/);
    assert.equal(git(repo, ['rev-list', '--all', '--max-count=1']), '');
    await assert.rejects(configureUserGitIdentity(repo, { name: 'Entered User', email: 'entered@example.invalid' }));
    await assert.rejects(configureUserGitIdentity(repo, { name: '', email: 'entered@example.invalid', confirmed: true }));
    await configureUserGitIdentity(repo, { name: 'Entered User', email: 'entered@example.invalid', confirmed: true });
    assert.match(readFileSync(globalConfig, 'utf8'), /Entered User/);
    const ready = await retryProjectGitSetup('identity-setup');
    assert.equal(ready.setupReady, true, JSON.stringify(ready));
    assert.equal(git(repo, ['log', '-1', '--format=%an <%ae>']), 'Entered User <entered@example.invalid>');
    await retryProjectGitSetup('identity-setup');
    assert.equal(git(repo, ['rev-list', '--count', 'HEAD']), '1');
    for (const stage of ['secret_gate', 'stage', 'gitignore_write']) {
      const failure = projectGitSetupPresentation({ state: 'initialized_uncommitted', failureStage: stage, failureReason: 'Specific cause' });
      assert.equal(failure.setupReady, false);
      assert.match(failure.message, /Specific cause/);
      assert.ok(failure.fix);
    }
  } finally {
    for (const [key, value] of Object.entries(prior)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
});

test('static setup form and create/import flows require settled Git readiness', () => {
  const source = readFileSync('src/dashboard.html', 'utf8');
  const start = source.indexOf('function _projectGitSetupCard(');
  const end = source.indexOf('\nasync function _projectRetryGitSetup', start);
  const context = { esc: String, escJsAttr: String, _npwInputStyle: '', _npwBtnPrimary: '' };
  vm.runInNewContext(source.slice(start, end), context);
  const html = context._projectGitSetupCard('project', { failureStage: 'commit_identity', message: 'Git user.name is not configured.', fix: 'Enter name and email.' });
  assert.match(html, /name="git-name"/);
  assert.match(html, /name="git-email"/);
  assert.match(html, /Save Git identity and retry/);
  assert.match(html, /global Git identity/);
  assert.doesNotMatch(html, /Orbit Agent|orbit@system/);
  assert.match(source, /_npw\.gitSetup && !_npw\.gitSetup\.setupReady/);
  assert.match(source, /f\.setup \? _projectGitSetupCard/);
  assert.match(readFileSync('electron/main.js', 'utf8'), /ok: setup\.setupReady, setup/);
  const settings = readFileSync('src/routes/settings.js', 'utf8');
  assert.match(settings, /beforeFinalize: async \(\) =>/);
  assert.match(settings, /ensureAgentsMd\(projectDir, project, cleanSlug\)/);
  assert.match(settings, /await ensureProjectOrbitMcpAccess\(cleanSlug\)/);
  assert.match(settings, /requiredInitialCommitPaths: ORBIT_INITIAL_COMMIT_REQUIRED_PATHS/);
  assert.match(settings, /await registration\.settlement/);
});
