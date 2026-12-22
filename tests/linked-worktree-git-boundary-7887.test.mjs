import test from 'node:test';
import assert from 'node:assert/strict';
import toml from '@iarna/toml';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { git, sanitizeGitEnv, spawnGit } from './helpers/git.mjs';
import { resolveLinkedWorktreeGitBoundary, linkedWorktreeGitPaths, prepareLinkedWorktreeGitPolicy, writeGitMetadataProbe, preflightLinkedWorktreeGitAsync, linkedGitSandboxAvailability, linkedGitLaunchDecision, nodeRuntimeReadRoot } from '../src/linked-worktree-git-boundary.js';
import { deriveRunTruth } from '../src/run-truth.js';
import { CODING_RUNNER_REGISTRY } from '../src/coding-runner-registry.js';
import { classifyNativeHarnessCanaryFailure } from '../src/native-harness-runners.js';
import { GIT_PROBE_RUNTIME_FILES, readGitProbeRuntime, validateGitProbeRuntime } from '../src/git-probe-runtime.js';

function fixture(t, { externalWorktree = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-linked-git-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const worktree = externalWorktree
    ? join(root, '.orbit-worktrees', 'dependency-pool', 'slot-2')
    : join(repo, '.worktrees', 'dependency-pool', 'slot-2');
  mkdirSync(repo);
  git(repo, ['init', '-q']);
  writeFileSync(join(repo, 'owned.txt'), 'base\n');
  git(repo, ['add', '--', 'owned.txt']);
  git(repo, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base']);
  git(repo, ['worktree', 'add', '-q', '-b', 'run/q1200', worktree, 'HEAD']);
  return { root, repo, worktree };
}

test('linked worktree boundary resolves only its registered Git metadata', t => {
  const f = fixture(t);
  const boundary = resolveLinkedWorktreeGitBoundary({ worktreePath: f.worktree, repositoryRoot: f.repo });
  assert.equal(boundary.ok, true);
  assert.equal(boundary.linked, true);
  assert.equal(boundary.commonDir.endsWith('.git'), true);
  const wrong = resolveLinkedWorktreeGitBoundary({ worktreePath: f.worktree, repositoryRoot: f.worktree });
  assert.equal(wrong.ok, false);
});

test('a linked canonical checkout shares Git authority without trusting copied pointers', t => {
  const f = fixture(t);
  const canonical = join(f.root, 'managed-master');
  git(f.repo, ['worktree', 'add', '-q', '-b', 'managed-master', canonical, 'HEAD']);
  const boundary = resolveLinkedWorktreeGitBoundary({
    worktreePath: f.worktree, repositoryRoot: canonical, queueRowId: 1200,
  });
  assert.equal(boundary.ok, true);
  assert.equal(boundary.branch, 'refs/heads/run/q1200');
  assert.equal(boundary.commonDir, realpathSync.native(join(f.repo, '.git')));
  const forged = join(f.root, 'forged-canonical');
  mkdirSync(forged);
  writeFileSync(join(forged, '.git'), readFileSync(join(canonical, '.git'), 'utf8'));
  assert.equal(resolveLinkedWorktreeGitBoundary({
    worktreePath: f.worktree, repositoryRoot: forged, queueRowId: 1200,
  }).ok, false);
});

test('linked Git policy names only the assigned index, run ref, locks and shared objects', t => {
  const f = fixture(t);
  const sibling = join(f.repo, '.worktrees', 'dependency-pool', 'slot-3');
  git(f.repo, ['worktree', 'add', '-q', '-b', 'run/q1201', sibling, 'HEAD']);
  const boundary = resolveLinkedWorktreeGitBoundary({ worktreePath: f.worktree, repositoryRoot: f.repo, queueRowId: 1200 });
  assert.equal(boundary.ok, true);
  assert.equal(boundary.branch, 'refs/heads/run/q1200');
  assert.equal(boundary.siblingGitDirs.length, 1);
  const forged = join(f.root, 'forged');
  mkdirSync(forged);
  writeFileSync(join(forged, '.git'), readFileSync(join(sibling, '.git'), 'utf8'));
  assert.equal(resolveLinkedWorktreeGitBoundary({ worktreePath: forged, repositoryRoot: f.repo, queueRowId: 1200 }).ok, false);
  const paths = linkedWorktreeGitPaths(boundary);
  assert.ok(paths.write.includes(join(boundary.gitDir, 'index.lock')));
  assert.ok(paths.write.includes(join(boundary.commonDir, 'refs', 'heads', 'run', 'q1200.lock')));
  assert.ok(paths.write.includes(join(boundary.commonDir, 'objects')));
  assert.equal(paths.write.some(path => path.includes('q1201') || path === boundary.commonDir || path === f.repo), false);
  const browserRuntime = join(f.root, 'orbit-browser-runtime');
  mkdirSync(browserRuntime);
  const codex = prepareLinkedWorktreeGitPolicy({
    boundary,
    runner: 'codex',
    queueRowId: 1200,
    supplementalReadOnlyDirs: [browserRuntime],
  });
  assert.match(codex.args.join(' '), /default_permissions/);
  assert.match(codex.args.join(' '), /extends=":workspace"/);
  assert.match(codex.args.join(' '), /slot-3.*deny/);
  const codexProfile = toml.parse(codex.args[codex.args.findIndex(arg => arg.startsWith('permissions.orbit_linked_git='))]).permissions.orbit_linked_git;
  assert.equal(codexProfile.filesystem[browserRuntime.replaceAll('\\', '/')], 'read');
  assert.doesNotMatch(codex.args.join(' '), /danger-full-access|dangerously-bypass/);
  assert.match(codex.args.join(' '), /":root"="read"/);
  assert.throws(() => prepareLinkedWorktreeGitPolicy({ boundary, runner: 'codex', queueRowId: 1201 }), /assigned run branch/);
});

test('Codex grants read access to dynamic libraries beside the selected Node runtime', () => {
  assert.equal(nodeRuntimeReadRoot('/opt/homebrew/Cellar/node/24.9.0/bin/node', 'darwin'), '/opt/homebrew');
  assert.equal(nodeRuntimeReadRoot('/usr/local/Cellar/node/24.9.0/bin/node', 'darwin'), '/usr/local');
  assert.equal(nodeRuntimeReadRoot('/home/orbit/.nvm/versions/node/v24/bin/node', 'linux'), '/home/orbit/.nvm/versions/node/v24');
});

test('linked boundary rejects an unrelated repository and a mismatched run branch', t => {
  const f = fixture(t);
  const registered = resolveLinkedWorktreeGitBoundary({ worktreePath: f.worktree, repositoryRoot: f.repo, queueRowId: 1200 });
  assert.equal(registered.ok, true);
  assert.equal(resolveLinkedWorktreeGitBoundary({ worktreePath: f.worktree, repositoryRoot: f.repo, queueRowId: 1201 }).ok, false);
  const other = join(f.root, 'unrelated');
  mkdirSync(other);
  git(other, ['init', '-q']);
  assert.equal(resolveLinkedWorktreeGitBoundary({ worktreePath: f.worktree, repositoryRoot: other }).ok, false);
  assert.equal(resolveLinkedWorktreeGitBoundary({ worktreePath: other, repositoryRoot: f.repo }).ok, false);
  const missing = join(f.root, 'missing-git');
  mkdirSync(missing);
  assert.equal(resolveLinkedWorktreeGitBoundary({ worktreePath: missing, repositoryRoot: f.repo }).ok, false);
});

test('Grok and Claude policies carry only assigned metadata into native sandbox settings', t => {
  const f = fixture(t);
  const sibling = join(f.repo, '.worktrees', 'dependency-pool', 'slot-3');
  git(f.repo, ['worktree', 'add', '-q', '-b', 'run/q1201', sibling, 'HEAD']);
  const boundary = resolveLinkedWorktreeGitBoundary({ worktreePath: f.worktree, repositoryRoot: f.repo, queueRowId: 1200 });
  const browserRuntime = join(f.root, 'orbit-runtime');
  const commitRuntime = join(f.root, 'run-commit-record');
  mkdirSync(browserRuntime);
  mkdirSync(commitRuntime);
  const grok = prepareLinkedWorktreeGitPolicy({
    boundary,
    runner: 'grok',
    queueRowId: 1200,
    platform: 'darwin',
    supplementalReadOnlyDirs: [browserRuntime],
    supplementalReadWriteDirs: [commitRuntime],
  });
  const grokFile = join(f.worktree, '.grok', 'sandbox.toml');
  t.after(() => grok.cleanup());
  const grokSettings = readFileSync(grokFile, 'utf8');
  assert.match(grokSettings, /extends = "strict"/);
  const grokProfile = Object.values(toml.parse(grokSettings).profiles)[0];
  assert.ok(grokProfile.read_only.includes(browserRuntime.replaceAll('\\', '/')));
  assert.ok(grokProfile.read_write.includes(commitRuntime.replaceAll('\\', '/')));
  assert.ok(grokProfile.read_write.includes(boundary.commonDir.replaceAll('\\', '/')));
  assert.match(grokSettings, /restrict_network = false/);
  assert.ok(grokProfile.read_write.includes(boundary.gitDir.replaceAll('\\', '/')));
  assert.doesNotMatch(grokSettings, /q1200\.lock/);
  assert.match(grokSettings, /deny = .*slot-3/);
  assert.doesNotMatch(grokSettings.split('\n').filter(line => line.startsWith('read_')).join('\n'), /slot-3/);
  assert.equal(grok.args[0], '--sandbox');
  assert.equal(grok.env.GIT_CONFIG_GLOBAL, '/dev/null');
  assert.equal(grok.env.GIT_CONFIG_SYSTEM, '/dev/null');
  const claude = prepareLinkedWorktreeGitPolicy({ boundary, runner: 'claude', queueRowId: 1200, platform: 'darwin' });
  const settings = JSON.parse(claude.args[1]);
  assert.equal(settings.sandbox.enabled, true);
  assert.equal(settings.sandbox.failIfUnavailable, true);
  assert.equal(settings.sandbox.allowUnsandboxedCommands, false);
  assert.equal(settings.permissions.defaultMode, 'acceptEdits');
  // Without autoAllowBashIfSandboxed Claude Code 2.1.325 asks to approve every
  // sandboxed command, which a headless queued run cannot answer. Linux only
  // for now: macOS keeps Claude Code's own default.
  assert.equal(settings.sandbox.autoAllowBashIfSandboxed, undefined);
  const linuxClaude = JSON.parse(prepareLinkedWorktreeGitPolicy({ boundary, runner: 'claude', queueRowId: 1200, platform: 'linux' }).args[1]);
  assert.equal(linuxClaude.sandbox.autoAllowBashIfSandboxed, true);
  // The commit guard reads a launch-time snapshot on Linux; no platform grants
  // the agent Orbit's queue database.
  for (const s of [settings, linuxClaude]) {
    assert.equal(s.sandbox.filesystem.allowRead.some(path => /queue\.db/.test(path)), false);
  }
  assert.ok(settings.sandbox.filesystem.allowWrite.includes(boundary.commonDir));
  assert.ok(settings.sandbox.filesystem.denyRead.includes(boundary.repository));
  assert.ok(settings.sandbox.filesystem.denyRead.includes(boundary.siblingGitDirs[0]));
  assert.ok(settings.sandbox.filesystem.allowRead.includes(boundary.worktree));
  assert.equal(settings.sandbox.filesystem.allowWrite.includes(boundary.repository), false);
  if (process.platform === 'win32') {
    assert.throws(() => prepareLinkedWorktreeGitPolicy({ boundary, runner: 'grok', queueRowId: 1200 }), /no native Windows/);
    assert.throws(() => prepareLinkedWorktreeGitPolicy({ boundary, runner: 'claude', queueRowId: 1200 }), /unavailable on native Windows/);
  }
});

function cleanupProbe(probe) {
  rmSync(probe.scriptPath, { force: true });
  rmSync(probe.markerPath, { force: true });
  rmSync(probe.runtimeDir, { recursive: true, force: true });
}

for (const externalWorktree of [false, true]) {
test(`reversible probe packages its active process guard and cleans owned concurrent runtimes (${externalWorktree ? 'external .orbit-worktrees' : 'legacy .worktrees'})`, t => {
  const f = fixture(t, { externalWorktree });
  const nestedProject = join(f.worktree, 'apps', 'nested');
  mkdirSync(nestedProject, { recursive: true });
  for (const [projectPath, guard] of [f.worktree, nestedProject].flatMap(path => [undefined, '1'].map(guard => [path, guard]))) {
    const boundary = resolveLinkedWorktreeGitBoundary({ worktreePath: f.worktree, repositoryRoot: f.repo, projectPath });
    const before = git(f.worktree, ['rev-parse', 'HEAD']);
    const first = writeGitMetadataProbe({ boundary, queueRowId: 1200 });
    const second = writeGitMetadataProbe({ boundary, queueRowId: 1200 });
    t.after(() => { cleanupProbe(first); cleanupProbe(second); });
    assert.notEqual(first.runtimeDir, second.runtimeDir);
    assert.equal(existsSync(first.policyPath), true);
    assert.equal(existsSync(first.guardPath), true);
    assert.deepEqual(readdirSync(first.runtimeDir).sort(), [...GIT_PROBE_RUNTIME_FILES].sort());
    assert.match(readFileSync(first.policyPath, 'utf8'), /require\('\.\/test-process-termination-guard\.cjs'\)/);
    const run = (probe, preload = null, viaNodeOptions = false) => {
      const env = sanitizeGitEnv();
      // No installed-source preload may mask the copied dependency closure.
      delete env.NODE_OPTIONS;
      if (viaNodeOptions) env.NODE_OPTIONS = `--require="${preload.replace(/\\/g, '/')}"`;
      if (guard) env.ORBIT_TEST_PROCESS_GUARD = guard;
      else for (const key of Object.keys(env)) if (key.startsWith('ORBIT_TEST_PROCESS_')) delete env[key];
      // The parent managed launcher otherwise restores its own guard variables
      // into every child. Let the copied policy establish a fresh root when unset.
      const parentGuard = process.env.ORBIT_TEST_PROCESS_GUARD;
      delete process.env.ORBIT_TEST_PROCESS_GUARD;
      try {
        return spawnSync(process.execPath, [...(preload && !viaNodeOptions ? ['--require', preload] : []), probe.scriptPath], {
          cwd: boundary.project,
          env,
          encoding: 'utf8',
        });
      } finally {
        if (parentGuard === undefined) delete process.env.ORBIT_TEST_PROCESS_GUARD;
        else process.env.ORBIT_TEST_PROCESS_GUARD = parentGuard;
      }
    };
    const firstRun = run(first);
    assert.equal(firstRun.status, 0, firstRun.stderr);
    assert.match(firstRun.stdout, /ORBIT_GIT_METADATA_PROBE_OK/);
    assert.equal(readFileSync(first.markerPath, 'utf8'), 'ok');
    cleanupProbe(first);
    assert.equal(existsSync(second.runtimeDir), true, 'one probe cleanup must not remove a concurrent runtime');
    const secondRun = run(second, second.policyPath);
    assert.equal(secondRun.status, 0, secondRun.stderr);
    assert.match(secondRun.stdout, /ORBIT_GIT_METADATA_PROBE_OK/);
    assert.equal(readFileSync(second.markerPath, 'utf8'), 'ok');
    for (const viaNodeOptions of [false, true]) {
      const preloaded = run(second, second.guardPath, viaNodeOptions);
      assert.equal(preloaded.status, 0, preloaded.stderr);
      assert.match(preloaded.stdout, /ORBIT_GIT_METADATA_PROBE_OK/);
    }
    assert.equal(git(f.worktree, ['rev-parse', 'HEAD']), before);
    assert.equal(existsSync(join(boundary.gitDir, 'index.lock')), false);
    assert.equal(existsSync(join(boundary.commonDir, 'refs', 'heads', 'run', 'q1200.lock')), false);
  }
});
}

test('reversible probe packages a cold guard inside the native Mac Codex sandbox', t => {
  if (process.platform !== 'darwin') return t.skip('Native Mac Codex fixture');
  const codex = ['/opt/homebrew/bin/codex', '/usr/local/bin/codex'].find(existsSync);
  if (!codex) return t.skip('Codex CLI is not installed');
  const f = fixture(t, { externalWorktree: true });
  git(f.repo, ['worktree', 'add', '-q', '-b', 'run/q1201', join(f.root, '.orbit-worktrees', 'sibling'), 'HEAD']);
  const boundary = resolveLinkedWorktreeGitBoundary({ worktreePath: f.worktree, repositoryRoot: f.repo, queueRowId: 1200 });
  const policy = prepareLinkedWorktreeGitPolicy({ boundary, runner: 'codex', queueRowId: 1200 });
  const probe = writeGitMetadataProbe({ boundary, queueRowId: 1200 });
  t.after(() => { cleanupProbe(probe); policy.cleanup(); });
  const env = sanitizeGitEnv();
  delete env.NODE_OPTIONS;
  for (const key of Object.keys(env)) if (key.startsWith('ORBIT_TEST_PROCESS_')) delete env[key];
  const before = git(f.worktree, ['rev-parse', 'HEAD']);
  const parentGuard = process.env.ORBIT_TEST_PROCESS_GUARD;
  delete process.env.ORBIT_TEST_PROCESS_GUARD;
  let run;
  try {
    run = spawnSync(codex, ['sandbox', ...policy.args, '-P', 'orbit_linked_git', '-C', boundary.project,
      '--', probe.runtimePath, probe.scriptPath], { cwd: boundary.project, env, encoding: 'utf8', timeout: 45_000 });
  } finally {
    if (parentGuard === undefined) delete process.env.ORBIT_TEST_PROCESS_GUARD;
    else process.env.ORBIT_TEST_PROCESS_GUARD = parentGuard;
  }
  assert.equal(run.status, 0, `${run.stderr}\n${run.stdout}`);
  assert.match(run.stdout, /ORBIT_GIT_METADATA_PROBE_OK/);
  assert.equal(readFileSync(probe.markerPath, 'utf8'), 'ok');
  // The real probe also attempts to read the sibling's HEAD and requires EPERM
  // or EACCES before it can succeed; an unrestricted launch would fail here.
  assert.equal(git(f.worktree, ['rev-parse', 'HEAD']), before);
  assert.equal(existsSync(join(boundary.gitDir, 'index.lock')), false);
  assert.equal(existsSync(join(boundary.commonDir, 'refs', 'heads', 'run', 'q1200.lock')), false);
});

test('reversible probe passes inside a Linux bubblewrap sandbox that hides sibling Git metadata', t => {
  if (process.platform !== 'linux') return t.skip('Linux bubblewrap fixture');
  const bwrap = ['/usr/bin/bwrap', '/bin/bwrap'].find(existsSync);
  if (!bwrap) return t.skip('bubblewrap is not installed');
  const f = fixture(t, { externalWorktree: true });
  // Orbit leaves an integration worktree after its first publication attempt.
  git(f.repo, ['worktree', 'add', '-q', '--detach', join(f.root, '.orbit-worktrees', 'integration'), 'HEAD']);
  const boundary = resolveLinkedWorktreeGitBoundary({ worktreePath: f.worktree, repositoryRoot: f.repo, queueRowId: 1200 });
  assert.equal(boundary.siblingGitDirs.length, 1);
  // Only the Claude runner's probe accepts ENOENT; other Linux runners keep
  // the strict EACCES/EPERM check.
  const codexProbe = writeGitMetadataProbe({ boundary, queueRowId: 1201, runner: 'codex', platform: 'linux' });
  t.after(() => cleanupProbe(codexProbe));
  assert.match(readFileSync(codexProbe.scriptPath, 'utf8'), /const deniedCodes = \["EACCES","EPERM"\];/);
  const probe = writeGitMetadataProbe({ boundary, queueRowId: 1200, runner: 'claude', platform: 'linux' });
  t.after(() => cleanupProbe(probe));
  assert.match(readFileSync(probe.scriptPath, 'utf8'), /const deniedCodes = \["EACCES","EPERM","ENOENT"\];/);
  const env = sanitizeGitEnv();
  delete env.NODE_OPTIONS;
  for (const key of Object.keys(env)) if (key.startsWith('ORBIT_TEST_PROCESS_')) delete env[key];
  const before = git(f.worktree, ['rev-parse', 'HEAD']);
  const parentGuard = process.env.ORBIT_TEST_PROCESS_GUARD;
  delete process.env.ORBIT_TEST_PROCESS_GUARD;
  let run;
  try {
    // Claude's Linux sandbox masks a denyRead path: it reads as missing (ENOENT).
    run = spawnSync(bwrap, ['--dev-bind', '/', '/', '--tmpfs', boundary.siblingGitDirs[0],
      '--', probe.runtimePath, probe.scriptPath], { cwd: boundary.project, env, encoding: 'utf8', timeout: 45_000 });
  } finally {
    if (parentGuard === undefined) delete process.env.ORBIT_TEST_PROCESS_GUARD;
    else process.env.ORBIT_TEST_PROCESS_GUARD = parentGuard;
  }
  assert.equal(run.status, 0, `${run.stderr}\n${run.stdout}`);
  assert.match(run.stdout, /ORBIT_GIT_METADATA_PROBE_OK/);
  assert.equal(git(f.worktree, ['rev-parse', 'HEAD']), before);
  assert.equal(existsSync(join(boundary.gitDir, 'index.lock')), false);
});

test('probe runtime manifest rejects dependency drift, including lazy and dynamic loads', () => {
  const sources = readGitProbeRuntime();
  assert.doesNotThrow(() => validateGitProbeRuntime(sources));
  sources.delete('git-execution-contract.cjs');
  assert.throws(() => validateGitProbeRuntime(sources), /dependency drift.*git-execution-contract/);
  for (const load of ["require('./new-helper.cjs')", "require(helper)", "import('./new-helper.cjs')"]) {
    const drifted = readGitProbeRuntime();
    drifted.set('git-execution-contract.cjs', `function lazy(helper) { return ${load}; }`);
    assert.throws(() => validateGitProbeRuntime(drifted), /dependency drift/);
  }
});

test('required push, CI and release authorities execute the real copied probe cases', () => {
  const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8'));
  assert.equal(packageJson.dependencies.acorn, lock.packages[''].dependencies.acorn);
  assert.ok(packageJson.dependencies.acorn, 'the installed packager must include its parser');
  const hook = readFileSync(new URL('../.githooks/pre-push', import.meta.url), 'utf8');
  assert.match(hook, /--command "Linked Git probe runtime"\s+node scripts\/git-probe-runtime-gate.mjs/);
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  for (const job of [ci.split('  safety-gates:')[1].split('  full-suite:')[0], ci.split('  full-suite:')[1].split('  record-tested-commit:')[0]]) {
    assert.match(job, /run: node scripts\/git-probe-runtime-gate.mjs/);
  }
  const release = readFileSync(new URL('../scripts/release-test-gate.mjs', import.meta.url), 'utf8');
  assert.match(release, /probeRuntime\.status !== 0[\s\S]*?return refused\('Linked Git probe runtime check failed\.'/);
  assert.match(release, /const refused = problem => \{[\s\S]*?persist\(verdict\);[\s\S]*?return 1;/);
  const gate = readFileSync(new URL('../scripts/git-probe-runtime-gate.mjs', import.meta.url), 'utf8');
  assert.match(gate, /run-electron-node-test\.mjs/);
  assert.match(gate, /reversible probe packages/);
  assert.match(gate, /linked-worktree-git-boundary-7887.test.mjs/);
  const launch = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  assert.match(launch, /runtimeLoadFailed \? result.reason : gitMetadataBlocked/);
  assert.match(launch, /preflightOutput: runtimeLoadFailed \? String\(result.canary\?\.output/);
});

test('actual copied probe reports a removed Git contract as runtime load failure and cleans exactly its runtime', async t => {
  const f = fixture(t);
  const boundary = resolveLinkedWorktreeGitBoundary({ worktreePath: f.worktree, repositoryRoot: f.repo });
  const survivor = writeGitMetadataProbe({ boundary, queueRowId: 1200 });
  t.after(() => cleanupProbe(survivor));
  const failed = await preflightLinkedWorktreeGitAsync({
    boundary, queueRowId: 1200,
    launch: { runner: 'codex', executablePath: 'codex', args: ['exec'], cwd: boundary.worktree, env: sanitizeGitEnv() },
    runCanaryAsync: async ({ gitMetadataProbe: probe }) => {
      rmSync(join(probe.runtimeDir, 'git-execution-contract.cjs'));
      const env = sanitizeGitEnv();
      delete env.NODE_OPTIONS;
      for (const key of Object.keys(env)) if (key.startsWith('ORBIT_TEST_PROCESS_')) delete env[key];
      const result = spawnSync(process.execPath, [probe.scriptPath], { cwd: boundary.worktree, env, encoding: 'utf8' });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /Cannot find module '\.\/git-execution-contract.cjs'/);
      assert.match(result.stderr, /git-metadata-probe-.*-runtime/);
      assert.equal(existsSync(probe.markerPath), false);
      return { ok: false, ...classifyNativeHarnessCanaryFailure(result.stderr), output: result.stderr };
    },
  });
  assert.equal(failed.status, 'runner-runtime-load-failed');
  assert.match(failed.canary.output, /git-execution-contract.cjs/);
  assert.equal(existsSync(survivor.runtimeDir), true);
  assert.deepEqual(readdirSync(join(boundary.worktree, '.orbit', 'tmp')).filter(name => name.startsWith('git-metadata-probe-')).sort(),
    [survivor.scriptPath, survivor.runtimeDir].map(path => path.split(/[\\/]/).at(-1)).sort());
});

test('Codex native sandbox executes the linked Git probe and commits an integration candidate', async t => {
  if (process.platform !== 'win32') return t.skip('Native Windows Codex fixture');
  const codexJs = join(process.env.APPDATA || '', 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
  if (!existsSync(codexJs)) return t.skip('Codex CLI is not installed');
  const f = fixture(t);
  const sibling = join(f.repo, '.worktrees', 'dependency-pool', 'slot-3');
  git(f.repo, ['worktree', 'add', '-q', '-b', 'run/q1201', sibling, 'HEAD']);
  const boundary = resolveLinkedWorktreeGitBoundary({ worktreePath: f.worktree, repositoryRoot: f.repo, queueRowId: 1200 });
  const policy = prepareLinkedWorktreeGitPolicy({ boundary, runner: 'codex', queueRowId: 1200 });
  const probe = writeGitMetadataProbe({ boundary, queueRowId: 1200 });
  t.after(() => cleanupProbe(probe));
  const systemNode = join(process.env.ProgramFiles || 'C:\\Program Files', 'nodejs', 'node.exe');
  if (!existsSync(systemNode)) return t.skip('System Node is not installed');
  const unsandboxed = spawnSync(systemNode, [probe.scriptPath], { cwd: boundary.worktree, env: sanitizeGitEnv(), encoding: 'utf8', windowsHide: true });
  assert.notEqual(unsandboxed.status, 0);
  assert.match(unsandboxed.stderr, /sibling Git metadata is readable/);
  const run = spawnSync(process.execPath, [codexJs, 'sandbox', ...policy.args, '-P', 'orbit_linked_git', '-C', boundary.worktree,
    '--', systemNode, probe.scriptPath], { cwd: boundary.worktree, env: sanitizeGitEnv(), encoding: 'utf8', timeout: 45_000, windowsHide: true });
  assert.equal(run.status, 0, `${run.stderr}\n${run.stdout}`);
  assert.equal(readFileSync(probe.markerPath, 'utf8'), 'ok');
  const sandbox = script => spawnSync(process.execPath, [codexJs, 'sandbox', ...policy.args, '-P', 'orbit_linked_git', '-C', boundary.worktree,
    '--', systemNode, '-e', script], { cwd: boundary.worktree, env: sanitizeGitEnv(), encoding: 'utf8', timeout: 45_000, windowsHide: true });
  const siblingRead = sandbox(`require('node:fs').readFileSync(${JSON.stringify(join(boundary.siblingGitDirs[0], 'HEAD'))}, 'utf8')`);
  assert.notEqual(siblingRead.status, 0, 'sibling Git metadata must stay inaccessible');
  const commitRun = sandbox(`
    const fs = require('node:fs');
    const cp = require('node:child_process');
    fs.writeFileSync('owned.txt', 'sandbox change\\n');
    const git = args => { const result = cp.spawnSync('git', args, { encoding: 'utf8', windowsHide: true });
      if (result.status !== 0) { process.stderr.write(result.stderr || result.stdout); process.exit(result.status || 1); } };
    git(['add', '--', 'owned.txt']);
    git(['-c', 'user.name=Fixture Agent', '-c', 'user.email=fixture@orbit.invalid', 'commit', '-m', '[Fixture] Prompt #7889 — sandbox commit']);
  `);
  assert.equal(commitRun.status, 0, `${commitRun.stderr}\n${commitRun.stdout}`);
  const committed = git(f.repo, ['rev-parse', 'refs/heads/run/q1200']);
  assert.equal(git(f.worktree, ['rev-parse', 'HEAD']), committed);
  assert.match(git(f.repo, ['show', '-s', '--format=%an <%ae> %s', committed]), /Fixture Agent <fixture@orbit.invalid>.*#7889/);
  const row = {
    id: 1200, project: 'marketing', prompt_number: '7889', status: 'partial',
    baseline_commit: git(f.repo, ['rev-parse', 'HEAD']), reported_commit_hash: committed,
    metadata: JSON.stringify({ worktreeRunOwnership: { worktreePath: f.worktree, runBranch: 'run/q1200' } }),
  };
  const runGit = async (cwd, args, options = {}) => {
    const result = spawnGit(cwd, args, { spawnOpts: { input: options.input || undefined } });
    return { ok: result.status === 0, status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
  };
  const [truth] = await deriveRunTruth(null, [row], { projectRoot: f.repo, runGit, fetch: false });
  assert.equal(truth.provenance.commit, committed);
  assert.equal(truth.integrated, 'no');
});

test('same-boundary gate fails closed when runner cannot write linked metadata', async t => {
  const f = fixture(t);
  const boundary = resolveLinkedWorktreeGitBoundary({ worktreePath: f.worktree, repositoryRoot: f.repo });
  let observedCwd = null;
  const blocked = await preflightLinkedWorktreeGitAsync({ boundary, queueRowId: 1200,
    launch: { runner: 'grok', executablePath: 'grok', args: ['--sandbox', 'orbit-fixture', '-p'], cwd: boundary.worktree, env: sanitizeGitEnv() },
    runCanaryAsync: async options => {
      observedCwd = options.cwd;
      assert.equal(options.args[options.args.indexOf('--max-turns') + 1], '2');
      assert.ok(options.args.indexOf('--max-turns') < options.args.indexOf('-p'));
      assert.equal(options.args.includes('--no-subagents'), true);
      assert.equal(existsSync(options.gitMetadataProbe.runtimePath), true);
      assert.equal(options.timeoutMs, 45_000);
      return { ok: false, gitMetadataAvailable: false, reason: 'EPERM' };
    } });
  assert.equal(observedCwd, boundary.worktree);
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 'git-metadata-blocked');
  assert.equal(blocked.reason, 'EPERM');
  assert.equal(readdirSync(join(boundary.worktree, '.orbit', 'tmp')).some(name => name.startsWith('git-metadata-probe-1200-')), false);
});

test('missing probe helpers are classified as runtime failures, not Git permission denials', async t => {
  const output = `Error: Cannot find module './test-process-termination-guard.cjs'\nRequire stack:\n- /tmp/git-metadata-probe-1200-managed-child-process.cjs`;
  assert.deepEqual(classifyNativeHarnessCanaryFailure(output), {
    status: 'runner-runtime-load-failed',
    reason: "Orbit's launch probe could not initialize a required runtime component; Git access was not tested. Check the captured output and the runner's readable runtime paths.",
  });
  const f = fixture(t);
  const boundary = resolveLinkedWorktreeGitBoundary({ worktreePath: f.worktree, repositoryRoot: f.repo });
  const failed = await preflightLinkedWorktreeGitAsync({
    boundary,
    queueRowId: 1200,
    launch: { runner: 'codex', executablePath: 'codex', args: ['exec'], cwd: boundary.worktree, env: sanitizeGitEnv() },
    runCanaryAsync: async () => ({
      ok: false,
      status: 'runner-runtime-load-failed',
      gitMetadataAvailable: false,
      reason: "Orbit's launch probe could not initialize a required runtime component; Git access was not tested. Check the captured output and the runner's readable runtime paths.",
      output,
    }),
  });
  assert.equal(failed.status, 'runner-runtime-load-failed');
  assert.match(failed.reason, /runtime component; Git access was not tested/);
  assert.doesNotMatch(failed.reason, /permission denial/i);
  assert.equal(readdirSync(join(boundary.worktree, '.orbit', 'tmp')).some(name => name.startsWith('git-metadata-probe-1200-')), false);
});

test('runner model rejection is not misreported as a Git metadata permission failure', async t => {
  const output = `Error: The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account.`;
  assert.deepEqual(classifyNativeHarnessCanaryFailure(output), {
    status: 'runner-model-unavailable',
    reason: 'Codex rejected the selected model gpt-6.1-sol for this ChatGPT account',
  });

  const f = fixture(t);
  const boundary = resolveLinkedWorktreeGitBoundary({ worktreePath: f.worktree, repositoryRoot: f.repo });
  const blocked = await preflightLinkedWorktreeGitAsync({
    boundary,
    queueRowId: 1200,
    launch: { runner: 'codex', executablePath: 'codex', args: ['exec', '--model', 'gpt-6.1-sol'], cwd: boundary.worktree, env: sanitizeGitEnv() },
    runCanaryAsync: async () => ({
      ok: false,
      status: 'runner-model-unavailable',
      gitMetadataAvailable: false,
      reason: 'Codex rejected the selected model gpt-6.1-sol for this ChatGPT account',
      output,
    }),
  });
  assert.equal(blocked.status, 'runner-model-unavailable');
  assert.doesNotMatch(blocked.reason, /Git metadata/i);
});

test('task-local reported commit remains recoverable and imports only after owned-diff review', async t => {
  const f = fixture(t);
  const baseline = git(f.repo, ['rev-parse', 'HEAD']);
  const local = join(f.worktree, '.orbit', 'tmp', 'commit-repo');
  mkdirSync(join(f.worktree, '.orbit', 'tmp'), { recursive: true });
  git(f.repo, ['clone', '-q', f.repo, local]);
  writeFileSync(join(local, 'owned.txt'), 'task change\n');
  git(local, ['add', '--', 'owned.txt']);
  git(local, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', '[Marketing] Prompt #58b — task work']);
  const commit = git(local, ['rev-parse', 'HEAD']);
  writeFileSync(join(f.worktree, 'owned.txt'), 'task change\n');
  const row = {
    id: 1200, project: 'marketing', prompt_number: '58b', status: 'partial', baseline_commit: baseline,
    reported_commit_hash: commit,
    metadata: JSON.stringify({ worktreeRunOwnership: { worktreePath: f.worktree, runBranch: 'run/q1200' } }),
  };
  const runGit = async (cwd, args, options = {}) => {
    const result = spawnGit(cwd, args, { spawnOpts: { input: options.input || undefined } });
    return { ok: result.status === 0, status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
  };
  const [truth] = await deriveRunTruth(null, [row], { projectRoot: f.repo, runGit, fetch: false });
  assert.equal(truth.integrated, 'unknown');
  assert.equal(truth.provenance.reason, 'recoverable-task-local-commit');
  assert.equal(truth.provenance.commit, commit);
  const reviewScript = join(process.cwd(), 'scripts', 'review-task-local-commit.mjs');
  const cliArgs = [reviewScript, '--repo', f.repo, '--worktree', f.worktree, '--queue', '1200', '--prompt', '58b', '--baseline', baseline, '--commit', commit];
  const preview = spawnSync(process.execPath, cliArgs, { encoding: 'utf8', env: sanitizeGitEnv() });
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /validated-import-available/);
  const withOption = (key, value) => {
    const changed = [...cliArgs];
    changed[changed.indexOf(`--${key}`) + 1] = value;
    return changed;
  };
  const refuse = (args, reason) => {
    const result = spawnSync(process.execPath, args, { encoding: 'utf8', env: sanitizeGitEnv() });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, reason);
  };
  const otherParent = git(f.repo, ['commit-tree', `${baseline}^{tree}`, '-m', 'unrelated parent']);
  refuse(withOption('baseline', otherParent), /unexpected parent/);
  refuse(withOption('commit', baseline), /unexpected parent/);
  refuse(withOption('prompt', '59'), /does not attribute/);
  writeFileSync(join(f.worktree, 'unowned.txt'), 'extra owned path\n');
  refuse(cliArgs, /Owned diff paths disagree/);
  rmSync(join(f.worktree, 'unowned.txt'));
  writeFileSync(join(f.worktree, 'owned.txt'), 'wrong tree content\n');
  refuse(cliArgs, /Committed content does not match/);
  writeFileSync(join(f.worktree, 'owned.txt'), 'task change\n');
  git(f.repo, ['update-ref', 'refs/orbit/recovered/q1200', baseline]);
  refuse(cliArgs, /Recovered ref already points elsewhere/);
  git(f.repo, ['update-ref', '-d', 'refs/orbit/recovered/q1200']);
  assert.equal(spawnGit(f.repo, ['rev-parse', '--verify', 'refs/orbit/recovered/q1200']).status, 128);
  writeFileSync(join(f.worktree, 'owned.txt'), 'unreviewed drift\n');
  const refused = spawnSync(process.execPath, [...cliArgs, '--import'], { encoding: 'utf8', env: sanitizeGitEnv() });
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /does not match owned worktree diff/);
  assert.equal(spawnGit(f.repo, ['rev-parse', '--verify', 'refs/orbit/recovered/q1200']).status, 128);
  writeFileSync(join(f.worktree, 'owned.txt'), 'task change\n');
  const imported = spawnSync(process.execPath, [...cliArgs, '--import'], { encoding: 'utf8', env: sanitizeGitEnv() });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(git(f.repo, ['rev-parse', 'refs/orbit/recovered/q1200']), commit);
  assert.equal(git(f.repo, ['rev-parse', 'HEAD']), baseline);
});

test('dirty linked worktree is preserved evidence even without a reported commit', async t => {
  const f = fixture(t);
  const baseline = git(f.repo, ['rev-parse', 'HEAD']);
  writeFileSync(join(f.worktree, 'owned.txt'), 'uncommitted task change\n');
  const row = {
    id: 1200, project: 'marketing', prompt_number: '58b', status: 'partial', baseline_commit: baseline,
    metadata: JSON.stringify({ worktreeRunOwnership: { worktreePath: f.worktree, runBranch: 'run/q1200' } }),
  };
  const runGit = async (cwd, args, options = {}) => {
    const result = spawnGit(cwd, args, { spawnOpts: { input: options.input || undefined } });
    return { ok: result.status === 0, status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
  };
  const [truth] = await deriveRunTruth(null, [row], { projectRoot: f.repo, runGit });
  assert.equal(truth.integrated, 'unknown');
  assert.equal(truth.provenance.reason, 'preserved-uncommitted-work');
});

test('clean no-work run has no commit evidence for finalization to claim', async t => {
  const f = fixture(t);
  const baseline = git(f.repo, ['rev-parse', 'HEAD']);
  const row = {
    id: 1200, project: 'marketing', prompt_number: '58b', status: 'failed', baseline_commit: baseline,
    metadata: JSON.stringify({ worktreeRunOwnership: { worktreePath: f.worktree, runBranch: 'run/q1200' } }),
  };
  const runGit = async (cwd, args, options = {}) => {
    const result = spawnGit(cwd, args, { spawnOpts: { input: options.input || undefined } });
    return { ok: result.status === 0, status: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
  };
  const [truth] = await deriveRunTruth(null, [row], { projectRoot: f.repo, runGit, fetch: false });
  assert.equal(truth.integrated, 'no');
  assert.equal(truth.provenance.reason, 'no-work-product');
  assert.equal(truth.provenance.commit, null);
});

test('a runner with no sandbox on this platform launches unsandboxed instead of being refused (1 Oct Windows regression)', () => {
  // Claude Code has no sandbox on native Windows: the policy cannot be built,
  // so the launch gate must not call it "git-metadata-blocked". It launches as
  // it did before #7887 and records the unsandboxed posture.
  const win = linkedGitSandboxAvailability({ runner: 'claude', platform: 'win32' });
  assert.equal(win.available, false);
  assert.match(win.reason, /unavailable on native Windows/);
  assert.equal(win.posture, 'full-access-unsandboxed');
  // Everywhere a sandbox exists the gate stays in force.
  assert.deepEqual(linkedGitSandboxAvailability({ runner: 'claude', platform: 'darwin' }), { available: true, reason: null, posture: null });
  assert.deepEqual(linkedGitSandboxAvailability({ runner: 'codex', platform: 'win32' }), { available: true, reason: null, posture: null });
  assert.deepEqual(linkedGitSandboxAvailability({ runner: 'grok', platform: 'linux' }), { available: true, reason: null, posture: null });
});

// Every harness in the registry, classified per platform. A runner added to
// CODING_RUNNER_REGISTRY without an entry here fails, so nobody can ship a
// harness whose linked-worktree launch was never decided (Codex, Claude and
// OpenCode were each refused in turn by "No linked Git sandbox adapter").
const SANDBOX_BY_RUNNER = Object.freeze({
  claude: { win32: false, darwin: true, linux: true },
  codex: { win32: true, darwin: true, linux: true },
  antigravity: { win32: false, darwin: false, linux: false },
  grok: { win32: false, darwin: true, linux: true },
  muse: { win32: false, darwin: false, linux: false },
  codewhale: { win32: false, darwin: false, linux: false },
  opencode: { win32: false, darwin: false, linux: false },
  commandcode: { win32: false, darwin: false, linux: false },
  'api-executor': { win32: false, darwin: false, linux: false },
  aider: { win32: false, darwin: false, linux: false },
});

test('every registry harness either has a linked-Git sandbox adapter or is classified unavailable — none is refused', t => {
  assert.deepEqual(CODING_RUNNER_REGISTRY.map(entry => entry.id).sort(), Object.keys(SANDBOX_BY_RUNNER).sort(),
    'a harness in the registry has no linked-worktree sandbox classification');
  const f = fixture(t);
  const boundary = resolveLinkedWorktreeGitBoundary({ worktreePath: f.worktree, repositoryRoot: f.repo, queueRowId: 1200 });
  for (const [runner, byPlatform] of Object.entries(SANDBOX_BY_RUNNER)) {
    for (const [platform, hasAdapter] of Object.entries(byPlatform)) {
      const availability = linkedGitSandboxAvailability({ runner, platform });
      assert.equal(availability.available, hasAdapter, `${runner} on ${platform}`);
      const decision = linkedGitLaunchDecision({ linked: true, executionBoundary: 'workspace-only', runner, platform });
      assert.equal(decision.gated, true);
      assert.equal(decision.sandboxed, hasAdapter, `${runner} on ${platform} launch decision`);
      if (hasAdapter) {
        // The policy builder reads the same table, so availability implies a policy.
        const policy = prepareLinkedWorktreeGitPolicy({ boundary, runner, queueRowId: 1200, platform });
        policy.cleanup();
        assert.ok(policy.args.length > 0);
      } else {
        assert.equal(availability.posture, 'full-access-unsandboxed');
        assert.doesNotMatch(availability.reason, /No linked Git sandbox adapter/);
        assert.throws(() => prepareLinkedWorktreeGitPolicy({ boundary, runner, queueRowId: 1200, platform }),
          error => error.message === availability.reason);
      }
    }
  }
  assert.equal(linkedGitSandboxAvailability({ runner: 'some-future-harness', platform: 'linux' }).available, false);
});

test('linked-worktree runners keep PTY launch while carrying their effective authority (#7889 regressions)', () => {
  const claudeWin = linkedGitLaunchDecision({ linked: true, executionBoundary: 'workspace-only', runner: 'claude', platform: 'win32' });
  assert.deepEqual({ gated: claudeWin.gated, sandboxed: claudeWin.sandboxed }, { gated: true, sandboxed: false });
  const opencodeWin = linkedGitLaunchDecision({ linked: true, executionBoundary: 'workspace-only', runner: 'opencode', platform: 'win32' });
  assert.equal(opencodeWin.sandboxed, false);
  assert.equal(linkedGitLaunchDecision({ linked: true, executionBoundary: 'workspace-only', runner: 'codex', platform: 'win32' }).sandboxed, true);
  assert.deepEqual(linkedGitLaunchDecision({ linked: false, executionBoundary: 'workspace-only', runner: 'claude', platform: 'darwin' }),
    { gated: false, sandboxed: false, availability: null });
  assert.equal(linkedGitLaunchDecision({ linked: true, executionBoundary: 'full-access', runner: 'claude', platform: 'darwin' }).gated, false);

  // The spawn path consumes `sandboxed` for permission flags, while Codex keeps
  // its PTY and carries the verified linked-Git profile into the interactive argv.
  // An unsandboxed run keeps the ordinary authority flags.
  const spawn = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  assert.match(spawn, /const _claudeLinkedGit = _linkedGitLaunch\('claude'\);/);
  assert.match(spawn, /if \(_claudeLinkedGit\.sandboxed\) \{\s*const bypassIndex = spawnArgs\.indexOf\('--dangerously-skip-permissions'\);/);
  assert.match(spawn, /const _ordinaryClaudePtyEligible = !_claudeLinkedGit\.sandboxed && /);
  assert.match(spawn, /\['--permission-mode', 'bypassPermissions', \.\.\.queuedRuleDiscoveryArgs\('claude', _canonicalRoot\)\]/);
  assert.match(spawn, /const _ptyDecision = !_codexPretrustFailed && usePTYAgents && _agentPtyImpl \? 'pty' : 'headless';/);
  assert.match(spawn, /const _codexPtyAuthorityArgs = _codexLinkedGit\.sandboxed\s*\? _linkedGitPolicy\?\.args\s*: \['--yolo'\];/);
  assert.match(spawn, /\.\.\._codexPtyAuthorityArgs,\s*'--cd', codexCwd/);
  assert.match(spawn, /const _nativeInteractive = Boolean\(usePTYAgents && _agentPtyImpl && !_linkedGitLaunch\(_nativeRunner\)\.sandboxed\);/);
  // No call site decides "linked" on its own any more.
  assert.doesNotMatch(spawn, /_linkedGitBoundary\?\.linked\s*&&\s*resolveHarnessAuthority/);
  assert.doesNotMatch(spawn, /!\(_linkedGitBoundary\?\.linked && _nativeRequested\.executionBoundary/);
});
