import assert from 'node:assert/strict';
import { execFile as execFileCallback } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// Run-scoped browser preload wraps execFile without Node's custom promisifier.
const execFile = (file, args, options) => new Promise((resolve, reject) => {
  execFileCallback(file, args, options, (error, stdout, stderr) => error ? reject(error) : resolve({ stdout, stderr }));
});
const root = mkdtempSync(join(tmpdir(), 'orbit-project-git-write-5758-'));
const configDir = join(root, 'orbit-config');
mkdirSync(configDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = configDir;

const configPath = join(configDir, 'config.json');
const {
  ORBIT_INITIAL_COMMIT_MESSAGE,
  initializeProjectGit,
  mergeOrbitManagedGitignore,
  orbitHeadMatchesAttempt,
} = await import('../src/project-git-initializer.js');
const {
  classifyProjectGitPath,
  inspectProjectGitCandidate,
} = await import('../src/project-git-path-policy.js');
const {
  PROJECT_REGISTRATION_SOURCES,
  registerProject,
} = await import('../src/project-registration.js');
const {
  createRegisteredProject,
  scaffoldProject,
  waitForProjectGitSettlement,
} = await import('../src/project-scaffold.js');
const {
  resetGitExecutorForTests,
} = await import('../src/git-executor.js');

test.after(async () => {
  await resetGitExecutorForTests();
  rmSync(root, { recursive: true, force: true });
});

function resetConfig(projects = {}) {
  writeFileSync(configPath, JSON.stringify({
    port: 4853,
    projectsRoot: root,
    settings: { onboardingMilestones: {} },
    projects,
  }, null, 2), 'utf8');
}

function diskProject(slug) {
  return JSON.parse(readFileSync(configPath, 'utf8')).projects[slug];
}

function cleanGitEnvironment(extra = {}) {
  const environment = { ...process.env, ...extra };
  for (const key of ['GIT_INDEX_FILE', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR']) delete environment[key];
  return environment;
}

async function git(cwd, args, { allowFailure = false, env = {} } = {}) {
  try {
    const result = await execFile('git', args, {
      cwd,
      env: cleanGitEnvironment(env),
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

async function ownRepository(projectPath, message = 'user root commit') {
  mkdirSync(projectPath, { recursive: true });
  await git(projectPath, ['init']);
  await git(projectPath, ['config', '--local', 'user.name', 'Orbit Test']);
  await git(projectPath, ['config', '--local', 'user.email', 'orbit-test@example.invalid']);
  writeFileSync(join(projectPath, 'user.txt'), 'user\n', 'utf8');
  await git(projectPath, ['add', '--', 'user.txt']);
  await git(projectPath, ['commit', '-m', message]);
}

function optionalIndex(projectPath) {
  const indexPath = join(projectPath, '.git', 'index');
  return existsSync(indexPath) ? readFileSync(indexPath) : null;
}

test('fresh registered scaffold finalization creates one verified root commit without touching the normal index', async () => {
  resetConfig();
  const projectPath = join(root, 'fresh-registered');
  mkdirSync(projectPath);
  const scaffold = await scaffoldProject(projectPath, 'Fresh Registered', 'fresh-registered', {
    initializeGit: false,
  });
  const registration = registerProject({
    slug: 'fresh-registered',
    path: projectPath,
    displayName: 'Fresh Registered',
    source: PROJECT_REGISTRATION_SOURCES.MCP_CREATE_PROJECT,
  });
  const before = optionalIndex(projectPath);
  const terminal = await registration.settlement;
  const after = optionalIndex(projectPath);
  const stored = diskProject('fresh-registered').git;

  assert.equal(scaffold.gitInitialized, false, 'scaffold must not eagerly initialize Git');
  assert.equal(terminal.status, 'succeeded');
  assert.equal(terminal.result.message, 'Project created — Orbit also started local version history.');
  assert.equal(stored.state, 'initialized_committed');
  assert.equal(stored.provenance, 'orbit_init');
  assert.equal(stored.initSucceeded, true);
  assert.equal(stored.initialCommitSucceeded, true);
  assert.match(stored.setupAttemptId, /^[0-9a-f-]{36}$/);
  assert.match(stored.initialCommitSha, /^[0-9a-f]{40}$/);
  assert.match(stored.initialCommitTreeHash, /^[0-9a-f]{40}$/);
  assert.ok(stored.branch);
  assert.deepEqual(after, before);

  const history = await git(projectPath, ['rev-list', '--parents', '--all']);
  const commits = history.stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].trim().split(/\s+/).length, 1, 'initial commit must be a root');
  assert.equal((await git(projectPath, ['log', '-1', '--format=%B'])).stdout.trim(), ORBIT_INITIAL_COMMIT_MESSAGE);
});

test('createRegisteredProject reports the settled Git state and the single Orbit root commit', async () => {
  resetConfig();
  const projectPath = join(root, 'mcp-create-result');
  const result = await createRegisteredProject({
    slug: 'mcp-create-result',
    name: 'MCP Create Result',
    projectPath,
    bootstrapQa: () => null,
  });

  assert.deepEqual(result.git, { state: 'initialized_committed', failureReason: null });
  assert.equal(Object.hasOwn(result, 'gitInitialized'), false);
  const commits = (await git(projectPath, ['rev-list', '--parents', '--all'])).stdout.trim().split(/\r?\n/).filter(Boolean);
  assert.equal(commits.length, 1);
  assert.equal(commits[0].trim().split(/\s+/).length, 1, 'Orbit initial commit must be a root commit');
});

test('slow registration settlement reports pending and tells agents not to run git init', async () => {
  const result = await waitForProjectGitSettlement(new Promise(() => {}), 5);
  assert.deepEqual(result, {
    settled: false,
    git: {
      state: 'pending',
      message: 'Git setup is still running. Do not run git init; Orbit will finish setup in the background.',
    },
  });
});

test('unignored unsafe path blocks the commit and leaves both indexes disposable or untouched', async () => {
  const projectPath = join(root, 'unsafe-candidate');
  mkdirSync(projectPath);
  writeFileSync(join(projectPath, 'api-token.txt'), 'not inspected\n', 'utf8');
  const before = optionalIndex(projectPath);
  const result = await initializeProjectGit(projectPath);

  assert.equal(result.state, 'initialized_uncommitted');
  assert.equal(result.failureStage, 'secret_gate');
  assert.equal(result.setupRetryable, true);
  assert.deepEqual(optionalIndex(projectPath), before);
  assert.notEqual((await git(projectPath, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true })).status, 0);
});

test('ignored environment and dependency files never become candidates while safe files commit', async () => {
  const projectPath = join(root, 'ignored-only-sensitive');
  mkdirSync(join(projectPath, 'node_modules'), { recursive: true });
  writeFileSync(join(projectPath, '.env'), 'ignored\n', 'utf8');
  writeFileSync(join(projectPath, 'node_modules', 'package.js'), 'ignored\n', 'utf8');
  writeFileSync(join(projectPath, 'app.js'), 'safe\n', 'utf8');
  const result = await initializeProjectGit(projectPath);
  assert.equal(result.state, 'initialized_committed');
  const tree = (await git(projectPath, ['ls-tree', '-r', '--name-only', 'HEAD'])).stdout;
  assert.match(tree, /^app\.js$/m);
  assert.doesNotMatch(tree, /^\.env$/m);
  assert.doesNotMatch(tree, /^node_modules\//m);
});

test('raw filename bytes survive NUL enumeration into the pathspec file without decoding', async () => {
  const projectPath = join(root, 'raw-path-mock');
  mkdirSync(projectPath);
  const paths = [
    Buffer.from('space name.txt'),
    Buffer.from('tab\tname.txt'),
    Buffer.from('line\nname.txt'),
    Buffer.from('-leading.txt'),
    Buffer.from([0x69, 0x6e, 0x76, 0xff, 0x2e, 0x74, 0x78, 0x74]),
  ];
  const nulOutput = Buffer.concat(paths.flatMap(path => [path, Buffer.from([0])]));
  let capturedPathspec = null;
  let pathspecLocation = null;
  const sha = '1'.repeat(40);
  const tree = '2'.repeat(40);
  const runGit = async (_cwd, args, options) => {
    if (args[0] === 'config') return { status: 0, stdout: 'Fixture Identity', stderr: '' };
    if (args[0] === 'ls-files') {
      return { status: 0, stdout: nulOutput, stderr: Buffer.alloc(0), error: null };
    }
    if (args[0] === '--literal-pathspecs') {
      pathspecLocation = args.find(arg => arg.startsWith('--pathspec-from-file=')).split('=')[1];
      capturedPathspec = await readFile(pathspecLocation);
      return { status: 0, stdout: '', stderr: '', error: null };
    }
    if (args[0] === 'diff' && args.includes('--name-only')) {
      return { status: 0, stdout: nulOutput, stderr: Buffer.alloc(0), error: null };
    }
    if (args[0] === 'write-tree') return { status: 0, stdout: `${tree}\n`, stderr: '', error: null };
    if (args[0] === 'rev-parse' && args[1] === '--verify') return { status: 0, stdout: `${sha}\n`, stderr: '', error: null };
    if (args[0] === 'rev-parse' && args[1] === 'HEAD^{tree}') return { status: 0, stdout: `${tree}\n`, stderr: '', error: null };
    if (args[0] === 'rev-list') return { status: 0, stdout: `${sha}\n`, stderr: '', error: null };
    if (args[0] === 'show' && args.includes('--format=%ct')) return { status: 0, stdout: '1\n', stderr: '', error: null };
    if (args[0] === 'show' && args.includes('--format=%B')) {
      return { status: 0, stdout: Buffer.from(`${ORBIT_INITIAL_COMMIT_MESSAGE}\n`), stderr: Buffer.alloc(0), error: null };
    }
    if (args[0] === 'symbolic-ref') return { status: 0, stdout: 'fixture\n', stderr: '', error: null };
    return {
      status: 0,
      stdout: options?.encoding === 'buffer' ? Buffer.alloc(0) : '',
      stderr: options?.encoding === 'buffer' ? Buffer.alloc(0) : '',
      error: null,
    };
  };
  const missingLstat = async () => {
    const error = new Error('missing fixture');
    error.code = 'ENOENT';
    throw error;
  };
  const result = await initializeProjectGit(projectPath, {
    runGit,
    mergeGitignore: async () => ({ added: [] }),
    lstatPath: missingLstat,
  });
  assert.equal(result.state, 'initialized_committed');
  assert.equal(Buffer.isBuffer(capturedPathspec), true);
  assert.equal(capturedPathspec.equals(nulOutput), true);
  assert.equal(existsSync(pathspecLocation), false, 'temporary pathspec must be deleted in finally');
});

test('absolute, escaping, and excluded symlink targets are unsafe without opening a target file', async () => {
  let lstatCalls = 0;
  let readlinkCalls = 0;
  const lstatPath = async () => {
    lstatCalls += 1;
    return { isSymbolicLink: () => true };
  };
  for (const target of [
    Buffer.from('/outside/secret'),
    Buffer.from('../../outside'),
    Buffer.from('../.env'),
  ]) {
    const result = await inspectProjectGitCandidate(root, Buffer.from('links/item'), {
      lstatPath,
      readlinkPath: async () => {
        readlinkCalls += 1;
        return target;
      },
    });
    assert.equal(result.unsafe, true);
  }
  assert.equal(lstatCalls, 3);
  assert.equal(readlinkCalls, 3);
});

test('path-only predicate covers credential, environment, key, database, provider, build, dependency, and OS traps', () => {
  for (const path of [
    'api-token.json',
    '.env.local',
    'credentials.json',
    'id_rsa',
    'local.sqlite3',
    '.aws/credentials',
    'dist/app.js',
    'node_modules/package/index.js',
    '.DS_Store',
  ]) {
    assert.equal(classifyProjectGitPath(Buffer.from(path)).unsafe, true, path);
  }
  assert.equal(classifyProjectGitPath(Buffer.from('.env.example')).unsafe, false);
  assert.equal(classifyProjectGitPath(Buffer.from('src/tokenizer.js')).unsafe, false);
});

test('staged recheck catches a newly introduced unsafe path and never commits it', async () => {
  const projectPath = join(root, 'staged-recheck');
  mkdirSync(projectPath);
  writeFileSync(join(projectPath, 'safe.txt'), 'safe\n', 'utf8');
  const result = await initializeProjectGit(projectPath, {
    afterStage: async ({ environment, runGit }) => {
      await writeFile(join(projectPath, 'late-token.txt'), 'late\n');
      const staged = await runGit(projectPath, ['add', '--', 'late-token.txt'], {
        env: environment,
        timeout: 5_000,
      });
      assert.equal(staged.status, 0);
    },
  });
  assert.equal(result.failureStage, 'secret_gate');
  assert.notEqual((await git(projectPath, ['rev-parse', '--verify', 'HEAD'], { allowFailure: true })).status, 0);
  assert.equal(optionalIndex(projectPath), null);
});

test('normal user staging remains byte-identical while an isolated retry commits', async () => {
  resetConfig();
  const projectPath = join(root, 'user-index');
  mkdirSync(projectPath);
  await git(projectPath, ['init']);
  writeFileSync(join(projectPath, 'staged-by-user.txt'), 'user staging\n', 'utf8');
  await git(projectPath, ['add', '--', 'staged-by-user.txt']);
  const indexBefore = optionalIndex(projectPath);
  const attemptStart = new Date(Date.now() - 1_000).toISOString();
  const attemptEnd = new Date(Date.now() + 60_000).toISOString();
  resetConfig({
    'user-index': {
      id: 'project_user_index',
      path: projectPath,
      display_name: 'User Index',
      role: 'owned',
      handoffDefaultMode: 'inherit',
      git: {
        state: 'initialized_uncommitted',
        provenance: 'orbit_init',
        setupAttemptId: 'prior-attempt',
        attemptStartedAt: attemptStart,
        attemptWindowEnd: attemptEnd,
        initialCommitTreeHash: null,
        setupRetryable: true,
      },
    },
  });
  const registration = registerProject({
    slug: 'user-index',
    path: projectPath,
    displayName: 'User Index',
    source: PROJECT_REGISTRATION_SOURCES.MCP_CREATE_PROJECT,
  });
  await registration.settlement;
  assert.equal(diskProject('user-index').git.state, 'initialized_committed');
  assert.equal(optionalIndex(projectPath).equals(indexBefore), true);
});

test('a user root commit during retry is preserved and Orbit creates no second commit', async () => {
  const projectPath = join(root, 'user-history');
  await ownRepository(projectPath, ORBIT_INITIAL_COMMIT_MESSAGE);
  const userSha = (await git(projectPath, ['rev-parse', 'HEAD'])).stdout.trim();
  resetConfig({
    'user-history': {
      id: 'project_user_history',
      path: projectPath,
      display_name: 'User History',
      role: 'owned',
      handoffDefaultMode: 'inherit',
      git: {
        state: 'initialized_uncommitted',
        provenance: 'orbit_init',
        setupAttemptId: 'prior-attempt',
        attemptStartedAt: new Date(Date.now() - 120_000).toISOString(),
        attemptWindowEnd: new Date(Date.now() - 60_000).toISOString(),
        initialCommitTreeHash: null,
        setupRetryable: true,
      },
    },
  });
  const registration = registerProject({
    slug: 'user-history',
    path: projectPath,
    displayName: 'User History',
    source: PROJECT_REGISTRATION_SOURCES.MCP_CREATE_PROJECT,
  });
  const terminal = await registration.settlement;
  assert.equal((await git(projectPath, ['rev-parse', 'HEAD'])).stdout.trim(), userSha);
  assert.equal((await git(projectPath, ['rev-list', '--count', 'HEAD'])).stdout.trim(), '1');
  assert.equal(diskProject('user-history').git.state, 'adopted');
  assert.equal(diskProject('user-history').git.failureStage, 'user_history');
  assert.match(terminal.result.message, /didn't create another first commit/);
});

test('provenance proof requires all durable conditions and rejects a same-message commit outside the window', () => {
  const gitState = {
    provenance: 'orbit_init',
    setupAttemptId: 'attempt-1',
    attemptStartedAt: '2026-07-23T12:00:00.000Z',
    attemptWindowEnd: '2026-07-23T12:01:00.000Z',
    initialCommitTreeHash: 'a'.repeat(40),
  };
  const proof = {
    exists: true,
    root: true,
    messageMatches: true,
    committedAtMs: Date.parse('2026-07-23T12:00:30.000Z'),
    treeHash: 'a'.repeat(40),
  };
  assert.equal(orbitHeadMatchesAttempt(proof, gitState), true);
  assert.equal(orbitHeadMatchesAttempt({ ...proof, root: false }, gitState), false);
  assert.equal(orbitHeadMatchesAttempt({ ...proof, messageMatches: false }, gitState), false);
  assert.equal(orbitHeadMatchesAttempt({ ...proof, treeHash: 'b'.repeat(40) }, gitState), false);
  assert.equal(orbitHeadMatchesAttempt({
    ...proof,
    committedAtMs: Date.parse('2026-07-23T12:02:00.000Z'),
  }, gitState), false);
  assert.equal(orbitHeadMatchesAttempt(proof, { ...gitState, setupAttemptId: null }), false);
});

test('a commit that succeeded before its final config patch is recovered only from complete provenance', async () => {
  const projectPath = join(root, 'patch-failed-recovery');
  await ownRepository(projectPath, ORBIT_INITIAL_COMMIT_MESSAGE);
  const sha = (await git(projectPath, ['rev-parse', 'HEAD'])).stdout.trim();
  const treeHash = (await git(projectPath, ['rev-parse', 'HEAD^{tree}'])).stdout.trim();
  resetConfig({
    'patch-failed-recovery': {
      id: 'project_patch_failed',
      path: projectPath,
      display_name: 'Patch Failed Recovery',
      role: 'owned',
      handoffDefaultMode: 'inherit',
      git: {
        state: 'initialized_uncommitted',
        provenance: 'orbit_init',
        setupAttemptId: 'durable-attempt',
        attemptStartedAt: new Date(Date.now() - 60_000).toISOString(),
        attemptWindowEnd: new Date(Date.now() + 60_000).toISOString(),
        initialCommitSha: null,
        initialCommitTreeHash: treeHash,
        setupRetryable: true,
      },
    },
  });
  const registration = registerProject({
    slug: 'patch-failed-recovery',
    path: projectPath,
    displayName: 'Patch Failed Recovery',
    source: PROJECT_REGISTRATION_SOURCES.MCP_CREATE_PROJECT,
  });
  await registration.settlement;
  const stored = diskProject('patch-failed-recovery').git;
  assert.equal(stored.state, 'initialized_committed');
  assert.equal(stored.initialCommitSha, sha);
  assert.equal(stored.initialCommitTreeHash, treeHash);
  assert.equal((await git(projectPath, ['rev-list', '--count', 'HEAD'])).stdout.trim(), '1');
});

test('missing identity degrades to commit_identity without writing global identity', async () => {
  const projectPath = join(root, 'missing-identity');
  mkdirSync(projectPath);
  writeFileSync(join(projectPath, 'safe.txt'), 'safe\n', 'utf8');
  const missingGlobal = join(root, 'missing-global-gitconfig');
  const prior = {
    GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
    GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  };
  process.env.GIT_CONFIG_NOSYSTEM = '1';
  process.env.GIT_CONFIG_GLOBAL = missingGlobal;
  try {
    const result = await initializeProjectGit(projectPath);
    assert.equal(result.failureStage, 'commit_identity');
    assert.equal(result.setupRetryable, true);
    assert.equal(existsSync(missingGlobal), false);
  } finally {
    if (prior.GIT_CONFIG_NOSYSTEM === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
    else process.env.GIT_CONFIG_NOSYSTEM = prior.GIT_CONFIG_NOSYSTEM;
    if (prior.GIT_CONFIG_GLOBAL === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = prior.GIT_CONFIG_GLOBAL;
  }
});

test('existing gitignore rules remain byte-for-byte ordered and only missing Orbit rules append', async () => {
  const projectPath = join(root, 'gitignore-merge');
  mkdirSync(projectPath);
  const original = '# custom\n!important.txt\ncustom-cache/\n';
  writeFileSync(join(projectPath, '.gitignore'), original, 'utf8');
  const first = await mergeOrbitManagedGitignore(projectPath);
  const once = readFileSync(join(projectPath, '.gitignore'), 'utf8');
  const second = await mergeOrbitManagedGitignore(projectPath);
  const twice = readFileSync(join(projectPath, '.gitignore'), 'utf8');
  assert.equal(once.startsWith(original), true);
  assert.ok(first.added.length > 0);
  assert.deepEqual(second.added, []);
  assert.equal(twice, once);
  assert.equal((twice.match(/^node_modules\/$/gm) || []).length, 1);
});

test('whole-operation deadline stops path gating before any stage command', async () => {
  const projectPath = join(root, 'deadline');
  mkdirSync(projectPath);
  const candidates = Buffer.from(Array.from({ length: 500 }, (_, index) => `file-${index}.txt\0`).join(''));
  let staged = false;
  const runGit = async (_cwd, args, options) => {
    if (args[0] === 'ls-files') {
      return { status: 0, stdout: candidates, stderr: Buffer.alloc(0), error: null };
    }
    if (args[0] === '--literal-pathspecs') staged = true;
    return {
      status: 0,
      stdout: options?.encoding === 'buffer' ? Buffer.alloc(0) : '',
      stderr: options?.encoding === 'buffer' ? Buffer.alloc(0) : '',
      error: null,
    };
  };
  const missingLstat = async () => {
    await new Promise(resolveDelay => setTimeout(resolveDelay, 2));
    const error = new Error('missing');
    error.code = 'ENOENT';
    throw error;
  };
  const result = await initializeProjectGit(projectPath, {
    runGit,
    mergeGitignore: async () => ({ added: [] }),
    lstatPath: missingLstat,
    operationDeadlineMs: 5,
  });
  assert.equal(result.failureStage, 'stage_timeout');
  assert.equal(staged, false);
});

test('retry enumeration uses the isolated tracked and deleted command set and its recorded tree', async () => {
  const projectPath = join(root, 'retry-command-set');
  mkdirSync(projectPath);
  const calls = [];
  const treeHash = 'a'.repeat(40);
  const runGit = async (_cwd, args, options) => {
    calls.push([...args]);
    if (args[0] === 'ls-files') {
      return { status: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), error: null };
    }
    return {
      status: 0,
      stdout: options?.encoding === 'buffer' ? Buffer.alloc(0) : '',
      stderr: options?.encoding === 'buffer' ? Buffer.alloc(0) : '',
      error: null,
    };
  };
  const result = await initializeProjectGit(projectPath, {
    runGit,
    retry: true,
    seedTreeHash: treeHash,
    mergeGitignore: async () => ({ added: [] }),
  });
  assert.equal(result.failureStage, 'commit_identity');
  assert.ok(calls.some(args => args[0] === 'read-tree' && args[1] === treeHash));
  assert.ok(calls.some(args => args.join(' ') === 'ls-files -z --others --exclude-standard'));
  assert.ok(calls.some(args => args.join(' ') === 'ls-files -z --cached'));
  assert.ok(calls.some(args => args.join(' ') === 'ls-files -z --deleted'));
});

test('nested repositories are excluded rather than recursively staged as submodules', async () => {
  const projectPath = join(root, 'nested-repository-parent');
  const nestedPath = join(projectPath, 'nested');
  mkdirSync(nestedPath, { recursive: true });
  writeFileSync(join(projectPath, 'safe.txt'), 'safe\n', 'utf8');
  await ownRepository(nestedPath);
  const result = await initializeProjectGit(projectPath);
  assert.equal(result.state, 'initialized_committed');
  const tree = (await git(projectPath, ['ls-tree', '-r', '--name-only', 'HEAD'])).stdout;
  assert.match(tree, /^safe\.txt$/m);
  assert.doesNotMatch(tree, /^nested(?:\/|$)/m);
});

test('init, gitignore, isolated-index, stage, and timeout failures map to the required retry matrix', async () => {
  const fixture = name => {
    const projectPath = join(root, name);
    mkdirSync(projectPath);
    return projectPath;
  };
  const output = options => ({
    stdout: options?.encoding === 'buffer' ? Buffer.alloc(0) : '',
    stderr: options?.encoding === 'buffer' ? Buffer.alloc(0) : '',
    error: null,
  });

  const transient = await initializeProjectGit(fixture('init-transient'), {
    runGit: async (_cwd, args, options) => args[0] === 'init'
      ? { status: -1, ...output(options), error: { code: 'ETIMEDOUT' } }
      : { status: 0, ...output(options) },
    mergeGitignore: async () => ({ added: [] }),
  });
  assert.deepEqual(
    [transient.state, transient.failureStage, transient.setupRetryable],
    ['failed', 'init_transient', true],
  );

  const structural = await initializeProjectGit(fixture('init-structural'), {
    runGit: async (_cwd, args, options) => args[0] === 'init'
      ? { status: 128, ...output(options), stderr: 'fatal: structural failure' }
      : { status: 0, ...output(options) },
    mergeGitignore: async () => ({ added: [] }),
  });
  assert.deepEqual(
    [structural.state, structural.failureStage, structural.setupRetryable],
    ['failed', 'init', false],
  );

  let enumerated = false;
  const gitignoreFailure = await initializeProjectGit(fixture('gitignore-failure'), {
    runGit: async (_cwd, args, options) => {
      if (args[0] === 'ls-files') enumerated = true;
      return { status: 0, ...output(options) };
    },
    mergeGitignore: async () => { throw new Error('write denied'); },
  });
  assert.equal(gitignoreFailure.failureStage, 'gitignore_write');
  assert.equal(enumerated, false);

  const safeCandidate = Buffer.from('safe.txt\0');
  const missingLstat = async () => {
    const error = new Error('missing');
    error.code = 'ENOENT';
    throw error;
  };
  const stageFailure = await initializeProjectGit(fixture('stage-failure'), {
    runGit: async (_cwd, args, options) => {
      if (args[0] === 'ls-files') return { status: 0, stdout: safeCandidate, stderr: Buffer.alloc(0), error: null };
      if (args[0] === '--literal-pathspecs') return { status: 2, ...output(options) };
      return { status: 0, ...output(options) };
    },
    mergeGitignore: async () => ({ added: [] }),
    lstatPath: missingLstat,
  });
  assert.equal(stageFailure.failureStage, 'stage');
  assert.equal(stageFailure.setupRetryable, true);

  const stageTimeout = await initializeProjectGit(fixture('stage-timeout'), {
    runGit: async (_cwd, args, options) => {
      if (args[0] === 'ls-files') return { status: 0, stdout: safeCandidate, stderr: Buffer.alloc(0), error: null };
      if (args[0] === '--literal-pathspecs') {
        return { status: -1, ...output(options), error: { code: 'ETIMEDOUT' } };
      }
      return { status: 0, ...output(options) };
    },
    mergeGitignore: async () => ({ added: [] }),
    lstatPath: missingLstat,
  });
  assert.equal(stageTimeout.failureStage, 'stage_timeout');
  assert.equal(stageTimeout.setupRetryable, true);

  const indexBusy = await initializeProjectGit(fixture('index-busy'), {
    runGit: async (_cwd, args, options) => {
      if (args[0] === 'read-tree') return { status: 1, ...output(options) };
      if (args[0] === 'diff' && args.includes('--quiet')) return { status: 1, ...output(options) };
      return { status: 0, ...output(options) };
    },
    mergeGitignore: async () => ({ added: [] }),
  });
  assert.equal(indexBusy.failureStage, 'index_busy');
  assert.equal(indexBusy.setupRetryable, true);
});

test('Qubic progression remains unchanged for both Git success and degraded Git failure', async () => {
  resetConfig();
  const safePath = join(root, 'qubic-safe');
  const unsafePath = join(root, 'qubic-unsafe');
  mkdirSync(safePath);
  mkdirSync(unsafePath);
  writeFileSync(join(safePath, 'safe.txt'), 'safe\n', 'utf8');
  writeFileSync(join(unsafePath, 'api-token.txt'), 'unsafe path\n', 'utf8');
  const setMilestone = () => {
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config.settings.onboardingMilestones.qubicBuilt = true;
    writeFileSync(configPath, JSON.stringify(config, null, 2), 'utf8');
  };
  setMilestone();

  const success = registerProject({
    slug: 'qubic-safe',
    path: safePath,
    displayName: 'Qubic Safe',
    source: PROJECT_REGISTRATION_SOURCES.QUBIC_ONBOARDING,
  });
  await success.settlement;
  assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).settings.onboardingMilestones.qubicBuilt, true);

  const failure = registerProject({
    slug: 'qubic-unsafe',
    path: unsafePath,
    displayName: 'Qubic Unsafe',
    source: PROJECT_REGISTRATION_SOURCES.QUBIC_ONBOARDING,
  });
  const terminal = await failure.settlement;
  assert.equal(terminal.status, 'succeeded');
  assert.equal(diskProject('qubic-unsafe').git.failureStage, 'secret_gate');
  assert.equal(JSON.parse(readFileSync(configPath, 'utf8')).settings.onboardingMilestones.qubicBuilt, true);
});

test('registration callers disable eager Git while non-registration scaffold tools intentionally retain it', () => {
  const scaffoldSource = readFileSync(new URL('../src/project-scaffold.js', import.meta.url), 'utf8');
  const onboardingSource = readFileSync(new URL('../src/routes/onboarding.js', import.meta.url), 'utf8');
  const cliSource = readFileSync(new URL('../src/index.js', import.meta.url), 'utf8');
  const mcpSource = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
  assert.match(
    scaffoldSource,
    /createRegisteredProject[\s\S]*scaffoldProject\(resolvedPath, name, slug, \{ initializeGit: false \}\)/,
  );
  assert.doesNotMatch(
    onboardingSource.match(/if \(diskConfig\.projects\?\.\[slug\]\)[\s\S]*?const registration = registerProject/)?.[0] || '',
    /scaffoldProject\([^)]*\{ commitCompletionLog: false \}\)/,
  );
  assert.match(onboardingSource, /scaffoldProject\(qubicDir,[\s\S]*initializeGit: false/);
  assert.match(cliSource, /scaffoldProject\(projectPath, projectName, slug\)/);
  assert.match(mcpSource, /scaffoldProject\(projectPath, projectName, projectSlug\)/);
});
