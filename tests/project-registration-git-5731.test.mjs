import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const execFileAsync = (file, args, options) => new Promise((resolve, reject) => {
  execFile(file, args, options, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }));
});
const root = mkdtempSync(join(tmpdir(), 'orbit-registration-git-5731-'));
const configDir = join(root, 'orbit-config');
mkdirSync(configDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = configDir;

const configPath = join(configDir, 'config.json');
const {
  PROJECT_REGISTRATION_SOURCES,
  registerProject,
} = await import('../src/project-registration.js');
const {
  discoverProjectGit,
} = await import('../src/git-inspection.js');
const { GIT_PUBLISH_MODES } = await import('../src/git-publish-state.js');
const {
  resetGitExecutorForTests,
  setGitExecutorLoggerForTests,
} = await import('../src/git-executor.js');

test.after(async () => {
  setGitExecutorLoggerForTests();
  await resetGitExecutorForTests();
  rmSync(root, { recursive: true, force: true });
});

function resetConfig() {
  writeFileSync(configPath, JSON.stringify({
    port: 4853,
    projectsRoot: root,
    settings: { onboardingMilestones: {} },
    projects: {},
  }, null, 2), 'utf8');
}

function diskProject(slug) {
  return JSON.parse(readFileSync(configPath, 'utf8')).projects[slug];
}

function registrationInput(slug, projectPath, source = PROJECT_REGISTRATION_SOURCES.NEW_LOCAL_IMPORT) {
  return { slug, path: projectPath, displayName: slug, source };
}

async function git(cwd, args, { allowFailure = false } = {}) {
  const env = { ...process.env };
  for (const key of [
    'GIT_INDEX_FILE',
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_COMMON_DIR',
    'ORBIT_PROTECTED_RUN_TOKEN',
    'ORBIT_RUN_TOKEN',
    'ORBIT_RUN_STATE_DIR',
    'ORBIT_RUN_LINEAGE_DIR',
  ]) {
    delete env[key];
  }
  const configCount = Number(env.GIT_CONFIG_COUNT || 0);
  for (let index = 0; Number.isFinite(configCount) && index < configCount; index += 1) {
    delete env[`GIT_CONFIG_KEY_${index}`];
    delete env[`GIT_CONFIG_VALUE_${index}`];
  }
  delete env.GIT_CONFIG_COUNT;
  try {
    const result = await execFileAsync('git', ['-c', 'core.hooksPath=.git/no-hooks', ...args], {
      cwd,
      env,
      encoding: 'utf8',
      windowsHide: true,
    });
    return { status: 0, stdout: result.stdout || '', stderr: result.stderr || '' };
  } catch (error) {
    if (!allowFailure) throw error;
    return {
      status: Number.isInteger(error?.code) ? error.code : 1,
      stdout: error?.stdout || '',
      stderr: error?.stderr || '',
    };
  }
}

async function createRepository(name, { commit = true } = {}) {
  const projectPath = join(root, name);
  mkdirSync(projectPath, { recursive: true });
  await git(projectPath, ['init']);
  await git(projectPath, ['config', '--local', 'user.name', 'Orbit Test']);
  await git(projectPath, ['config', '--local', 'user.email', 'orbit-test@example.invalid']);
  if (commit) {
    writeFileSync(join(projectPath, 'tracked.txt'), 'fixture\n', 'utf8');
    await git(projectPath, ['add', 'tracked.txt']);
    await git(projectPath, ['commit', '-m', 'fixture']);
  }
  return projectPath;
}

async function repositorySnapshot(projectPath) {
  const [head, refs] = await Promise.all([
    git(projectPath, ['rev-parse', 'HEAD'], { allowFailure: true }),
    git(projectPath, ['for-each-ref', '--format=%(refname):%(objectname)']),
  ]);
  return {
    head: head.status === 0 ? head.stdout.trim() : null,
    refs: refs.stdout,
    headFile: readFileSync(join(projectPath, '.git', 'HEAD'), 'utf8'),
    config: readFileSync(join(projectPath, '.git', 'config'), 'utf8'),
  };
}

test('import adopts a repository at the registered root without mutating Git', async () => {
  resetConfig();
  const projectPath = await createRepository('adopt-root');
  await git(projectPath, ['remote', 'add', 'origin', 'https://example.invalid/orbit/adopt-root.git']);
  const branch = (await git(projectPath, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim();
  const before = await repositorySnapshot(projectPath);

  const registration = registerProject(registrationInput('adopt-root', projectPath));
  const terminal = await registration.settlement;
  const project = diskProject('adopt-root');
  const after = await repositorySnapshot(projectPath);

  assert.equal(terminal.status, 'succeeded');
  assert.equal(
    terminal.result.message,
    "Project imported — Orbit found and kept the project's existing Git history.",
  );
  assert.deepEqual(project.git, {
    state: 'adopted',
    provenance: 'adopted',
    setupAttemptId: null,
    initialCommitSha: null,
    initialCommitTreeHash: null,
    attemptStartedAt: null,
    attemptWindowEnd: null,
    initSucceeded: null,
    initialCommitSucceeded: null,
    setupAttemptedAt: project.git.setupAttemptedAt,
    failureStage: null,
    failureReason: null,
    setupRetryable: false,
    remotes: [{
      name: 'origin',
      fetchUrl: 'https://example.invalid/orbit/adopt-root.git',
      pushUrl: 'https://example.invalid/orbit/adopt-root.git',
    }],
    primaryRemote: 'origin',
    branch,
  });
  assert.match(project.git.setupAttemptedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(after, before);
});

test('registration with push-upstream persists the repository remote and current branch', async () => {
  resetConfig();
  const projectPath = await createRepository('push-upstream-target');
  await git(projectPath, ['remote', 'add', 'origin', 'https://example.invalid/orbit/push-upstream-target.git']);
  const branch = (await git(projectPath, ['symbolic-ref', '--short', 'HEAD'])).stdout.trim();

  const registration = registerProject({
    ...registrationInput('push-upstream-target', projectPath),
    gitPublish: { mode: GIT_PUBLISH_MODES.PUSH_UPSTREAM },
  });
  await registration.settlement;

  assert.deepEqual(diskProject('push-upstream-target').gitPublish, {
    mode: GIT_PUBLISH_MODES.PUSH_UPSTREAM,
    remote: 'origin',
    branch,
  });
});

test('multiple remotes preserve every fetch and push URL without promoting a non-origin remote', async () => {
  resetConfig();
  const projectPath = await createRepository('multiple-remotes');
  await git(projectPath, ['remote', 'add', 'backup', 'https://example.invalid/orbit/fetch.git']);
  await git(projectPath, ['remote', 'set-url', '--add', '--push', 'backup', 'ssh://example.invalid/orbit/push-one.git']);
  await git(projectPath, ['remote', 'set-url', '--add', '--push', 'backup', 'ssh://example.invalid/orbit/push-two.git']);
  await git(projectPath, ['remote', 'add', 'mirror', 'https://mirror.invalid/orbit/fetch.git']);

  const registration = registerProject(registrationInput('multiple-remotes', projectPath));
  await registration.settlement;
  const stored = diskProject('multiple-remotes').git;

  assert.equal(stored.primaryRemote, null);
  assert.deepEqual(new Set(stored.remotes.map((remote) => remote.name)), new Set(['backup', 'mirror']));
  assert.deepEqual(
    new Set(stored.remotes.filter((remote) => remote.name === 'backup').map((remote) => remote.fetchUrl)),
    new Set(['https://example.invalid/orbit/fetch.git']),
  );
  assert.deepEqual(
    new Set(stored.remotes.filter((remote) => remote.name === 'backup').map((remote) => remote.pushUrl)),
    new Set([
      'ssh://example.invalid/orbit/push-one.git',
      'ssh://example.invalid/orbit/push-two.git',
    ]),
  );
});

test('credential-bearing remote URLs are redacted before config, logs, or result surfaces', async (t) => {
  resetConfig();
  const projectPath = await createRepository('credential-remotes');
  const fetchUrl = 'https://alice:password@example.invalid/orbit/repo.git?token=query-secret#fragment';
  const scpUrl = 'git@example.invalid:orbit/private.git';
  const encodedUrl = 'https://alice%3Aencoded-secret@example.invalid/orbit/encoded.git';
  await git(projectPath, ['remote', 'add', 'origin', fetchUrl]);
  await git(projectPath, ['remote', 'set-url', '--add', '--push', 'origin', scpUrl]);
  await git(projectPath, ['remote', 'set-url', '--add', '--push', 'origin', encodedUrl]);

  const logs = [];
  setGitExecutorLoggerForTests((line) => logs.push(String(line)));
  t.after(() => setGitExecutorLoggerForTests());

  const registration = registerProject(registrationInput('credential-remotes', projectPath));
  const terminal = await registration.settlement;
  const project = diskProject('credential-remotes');
  const surfaces = JSON.stringify({ project, logs, terminal });

  for (const secret of [
    fetchUrl,
    scpUrl,
    encodedUrl,
    'alice',
    'password',
    'query-secret',
    'encoded-secret',
    'git@example.invalid',
  ]) {
    assert.equal(surfaces.includes(secret), false, `credential surface must not contain ${secret}`);
  }
  assert.deepEqual(
    new Set(project.git.remotes.map((remote) => remote.fetchUrl)),
    new Set(['https://example.invalid/orbit/repo.git']),
  );
  assert.deepEqual(
    new Set(project.git.remotes.map((remote) => remote.pushUrl)),
    new Set([
      'example.invalid:orbit/private.git',
      'https://example.invalid/orbit/encoded.git',
    ]),
  );
});

test('an unborn repository gets a first commit instead of being adopted without history', async () => {
  resetConfig();
  const projectPath = await createRepository('unborn', { commit: false });
  const registration = registerProject(registrationInput('unborn', projectPath));
  await registration.settlement;
  assert.equal(diskProject('unborn').git.state, 'initialized_committed');
  assert.ok(diskProject('unborn').git.branch);
});

test('a detached HEAD is adopted with a null branch', async () => {
  resetConfig();
  const projectPath = await createRepository('detached');
  await git(projectPath, ['checkout', '--detach', 'HEAD']);
  const registration = registerProject(registrationInput('detached', projectPath));
  await registration.settlement;
  assert.equal(diskProject('detached').git.state, 'adopted');
  assert.equal(diskProject('detached').git.branch, null);
});

test('a project nested in a parent repository is classified without touching the parent', async () => {
  resetConfig();
  const parentPath = await createRepository('parent-repository');
  const projectPath = join(parentPath, 'nested-project');
  mkdirSync(projectPath);
  const before = await repositorySnapshot(parentPath);

  const registration = registerProject(registrationInput('nested-project', projectPath));
  const terminal = await registration.settlement;
  const after = await repositorySnapshot(parentPath);
  const stored = diskProject('nested-project').git;

  assert.equal(stored.state, 'nested_parent_repo');
  assert.equal(stored.provenance, null);
  assert.equal(stored.setupRetryable, false);
  assert.equal(stored.head, (await git(parentPath, ['rev-parse', 'HEAD'])).stdout.trim());
  assert.equal(stored.projectRelativePath, 'nested-project');
  assert.equal(terminal.result.setupReady, true);
  assert.equal(
    terminal.result.message,
    "Project ready — Orbit uses the parent repository's existing Git history for this project.",
  );
  assert.deepEqual(after, before);
  assert.equal(existsSync(join(projectPath, '.git')), false);
});

test('broken .git metadata is malformed and is never initialized or adopted', async () => {
  resetConfig();
  const projectPath = join(root, 'broken-metadata');
  mkdirSync(projectPath);
  const brokenPointer = 'gitdir: missing-worktree-metadata\n';
  writeFileSync(join(projectPath, '.git'), brokenPointer, 'utf8');

  const registration = registerProject(registrationInput('broken-metadata', projectPath));
  const terminal = await registration.settlement;
  const stored = diskProject('broken-metadata').git;

  assert.equal(stored.state, 'malformed');
  assert.equal(stored.provenance, null);
  assert.equal(stored.setupRetryable, false);
  assert.equal(stored.failureReason, 'Git metadata could not be read.');
  assert.equal(
    terminal.result.message,
    'Project setup needs attention. Git metadata could not be read.',
  );
  assert.equal(readFileSync(join(projectPath, '.git'), 'utf8'), brokenPointer);
});

test('a missing Git binary is unavailable rather than a generic command failure', async () => {
  resetConfig();
  const projectPath = join(root, 'git-unavailable');
  mkdirSync(projectPath);
  const previousPath = process.env.PATH;
  const previousGitPath = process.env.ORBIT_TEST_GIT_PATH;
  process.env.PATH = '';
  process.env.ORBIT_TEST_GIT_PATH = join(root, 'no-git-installed');
  try {
    const registration = registerProject(registrationInput('git-unavailable', projectPath));
    const terminal = await registration.settlement;
    const stored = diskProject('git-unavailable').git;
    assert.equal(stored.state, 'unavailable');
    assert.equal(stored.setupRetryable, true);
    assert.equal(stored.failureReason, 'Git executable is unavailable.');
    assert.equal(
      terminal.result.message,
      'Project setup needs attention. Git executable is unavailable.',
    );
  } finally {
    process.env.PATH = previousPath;
    if (previousGitPath === undefined) delete process.env.ORBIT_TEST_GIT_PATH;
    else process.env.ORBIT_TEST_GIT_PATH = previousGitPath;
  }
});

test('other executor failures stay distinct from no-repository discovery', async () => {
  const projectPath = join(root, 'discovery-failure');
  mkdirSync(projectPath);
  const discovery = await discoverProjectGit(projectPath, {
    runGit: async () => ({
      status: -1,
      stdout: '',
      stderr: 'private path and diagnostic',
      error: { code: 'EACCES', message: 'private path and diagnostic' },
    }),
  });
  assert.deepEqual(discovery, { classification: 'discovery_failed' });
});

test('an imported folder with no repository receives Orbit-owned local history', async () => {
  resetConfig();
  const projectPath = join(root, 'no-repository');
  mkdirSync(projectPath);
  const registration = registerProject(registrationInput('no-repository', projectPath));
  await registration.settlement;
  const stored = diskProject('no-repository').git;
  assert.equal(stored.state, 'initialized_committed');
  assert.equal(stored.provenance, 'orbit_init');
  assert.equal(stored.setupRetryable, false);
  assert.equal(existsSync(join(projectPath, '.git')), true);
});

test('fresh-scaffold source preserves pre-existing user history and defers its own commit', async () => {
  resetConfig();
  const projectPath = await createRepository('fresh-scaffold');
  const before = await repositorySnapshot(projectPath);

  const registration = registerProject(registrationInput(
    'fresh-scaffold',
    projectPath,
    PROJECT_REGISTRATION_SOURCES.MCP_CREATE_PROJECT,
  ));
  await registration.settlement;
  const after = await repositorySnapshot(projectPath);

  assert.equal(existsSync(join(projectPath, '.git')), true);
  assert.equal(diskProject('fresh-scaffold').git.state, 'adopted');
  assert.equal(diskProject('fresh-scaffold').git.failureStage, 'user_history');
  assert.deepEqual(after, before);
});

test('rerunning finalization for an adopted project is idempotent and cannot downgrade it', async () => {
  resetConfig();
  const projectPath = await createRepository('adopt-rerun');
  const first = registerProject(registrationInput('adopt-rerun', projectPath));
  await first.settlement;
  const adopted = diskProject('adopt-rerun').git;

  const second = registerProject(registrationInput('adopt-rerun', projectPath));
  await second.settlement;
  assert.deepEqual(diskProject('adopt-rerun').git, adopted);
});
