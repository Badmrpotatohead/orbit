import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  NODE_PTY_ARTIFACT_MANIFESTS,
  assertVerifierPassed,
  copyArtifactSet,
  dependencyBootstrapIsVerified,
  ensureSpawnHelperExecutable,
  fixedNpmCommand,
  getNodePtyManifest,
  inspectArtifactSet,
  napiPrebuildInstallCommand,
  pathIsInside,
  sourceRebuildIsExplicitlyAllowed,
} from '../src/modules/native-dependency-bootstrap.js';
import { resolveDependencyCommand } from '../src/modules/release-self-build.js';

const repoRoot = resolve('.');
const fixtureRoot = join(repoRoot, '.orbit', 'tmp', `native-bootstrap-5513-${process.pid}`);

function populate(root, manifest) {
  for (const relativePath of manifest) {
    const file = join(root, relativePath);
    mkdirSync(resolve(file, '..'), { recursive: true });
    writeFileSync(file, `fixture:${relativePath}`, 'utf8');
  }
}

test.after(() => {
  try { rmSync(fixtureRoot, { recursive: true, force: true }); } catch {}
});

test('platform adapters define the complete Windows and Darwin node-pty manifests', () => {
  assert.deepEqual(getNodePtyManifest('win32'), [
    'pty.node', 'conpty.node', 'conpty_console_list.node',
    'winpty-agent.exe', 'winpty.dll', 'conpty/conpty.dll', 'conpty/OpenConsole.exe',
    'pty.pdb', 'conpty.pdb', 'conpty_console_list.pdb', 'winpty-agent.pdb', 'winpty.pdb',
  ]);
  assert.deepEqual(getNodePtyManifest('darwin'), ['pty.node', 'spawn-helper']);
  assert.equal(NODE_PTY_ARTIFACT_MANIFESTS.win32.length, 12);
});

test('isolated dependency install is exactly npm ci --ignore-scripts and source rebuild is opt-in', () => {
  const worktree = join(fixtureRoot, 'dependency-command');
  mkdirSync(worktree, { recursive: true });
  writeFileSync(join(worktree, 'package-lock.json'), '{}', 'utf8');
  assert.equal(resolveDependencyCommand(worktree, { dependencyCommand: 'npm ci' }), 'npm ci --ignore-scripts');
  assert.equal(sourceRebuildIsExplicitlyAllowed(), false);
  assert.equal(sourceRebuildIsExplicitlyAllowed(true), true);
});

test('N-API-declared modules use plain prebuild-install without Electron runtime or target overrides', () => {
  const command = napiPrebuildInstallCommand();
  assert.deepEqual(command, {
    executable: 'node',
    args: ['../prebuild-install/bin.js', '--force'],
  });
  assert.equal(command.args.includes('--runtime'), false);
  assert.equal(command.args.includes('--target'), false);
  assert.equal(command.args.includes('--dist-url'), false);
});

test('Windows Electron execPath falls back to a system node npm CLI for install and rebuild arguments', () => {
  const electronPath = join(fixtureRoot, 'electron-runtime', 'Orbit.exe');
  const systemNodeDir = join(fixtureRoot, 'system-node');
  const systemNode = join(systemNodeDir, 'node.exe');
  const npmCli = join(systemNodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js');
  mkdirSync(resolve(electronPath, '..'), { recursive: true });
  mkdirSync(resolve(npmCli, '..'), { recursive: true });
  writeFileSync(electronPath, 'electron fixture', 'utf8');
  writeFileSync(systemNode, 'node fixture', 'utf8');
  writeFileSync(npmCli, 'npm fixture', 'utf8');

  const options = {
    platform: 'win32',
    execPath: electronPath,
    env: { PATH: systemNodeDir },
    isElectronRuntime: true,
  };
  for (const args of [['ci', '--ignore-scripts'], ['run', 'rebuild:pty']]) {
    const command = fixedNpmCommand(args, options);
    assert.equal(command.executable, systemNode);
    assert.deepEqual(command.args, [npmCli, ...args]);
  }
});

test('Windows Electron uses run-as-node when its executable owns the npm CLI', () => {
  const electronPath = join(fixtureRoot, 'electron-owned-npm', 'Orbit.exe');
  const npmCli = join(resolve(electronPath, '..'), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  mkdirSync(resolve(npmCli, '..'), { recursive: true });
  writeFileSync(npmCli, 'npm fixture', 'utf8');

  const command = fixedNpmCommand(['ci', '--ignore-scripts'], {
    platform: 'win32',
    execPath: electronPath,
    env: { PATH: '' },
    isElectronRuntime: true,
  });
  assert.equal(command.executable, electronPath);
  assert.deepEqual(command.args, [npmCli, 'ci', '--ignore-scripts']);
  assert.deepEqual(command.env, { ELECTRON_RUN_AS_NODE: '1' });
});

test('Windows system npm resolution prefers an Electron Node-major match and reports a fallback mismatch', () => {
  const firstNodeDir = join(fixtureRoot, 'node-20');
  const matchingNodeDir = join(fixtureRoot, 'node-22');
  for (const directory of [firstNodeDir, matchingNodeDir]) {
    const npmCli = join(directory, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    mkdirSync(resolve(npmCli, '..'), { recursive: true });
    writeFileSync(join(directory, 'node.exe'), 'node fixture', 'utf8');
    writeFileSync(npmCli, 'npm fixture', 'utf8');
  }
  const baseOptions = {
    platform: 'win32',
    execPath: join(fixtureRoot, 'electron-no-npm', 'Orbit.exe'),
    env: { PATH: `${firstNodeDir};${matchingNodeDir}` },
    expectedNodeVersion: '22.15.0',
    resolveNodeVersion: executable => executable === join(matchingNodeDir, 'node.exe') ? 'v22.14.0' : 'v20.19.0',
  };

  const matched = fixedNpmCommand(['run', 'rebuild:pty'], baseOptions);
  assert.equal(matched.executable, join(matchingNodeDir, 'node.exe'));
  assert.equal(matched.npmRuntimeMismatch, undefined);

  const mismatched = fixedNpmCommand(['run', 'rebuild:pty'], {
    ...baseOptions,
    env: { PATH: firstNodeDir },
  });
  assert.equal(mismatched.executable, join(firstNodeDir, 'node.exe'));
  assert.deepEqual(mismatched.npmRuntimeMismatch, {
    expectedNodeVersion: '22.15.0',
    expectedNodeMajor: 22,
    selectedNodeVersion: 'v20.19.0',
    selectedNodeMajor: 20,
    selectedNodeExecutable: join(firstNodeDir, 'node.exe'),
    npmCli: join(firstNodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  });
});

test('Windows npm executable fallback remains usable and records an unknown rebuild runtime', () => {
  const npmDirectory = join(fixtureRoot, 'path-npm-only');
  const npmExecutable = join(npmDirectory, 'npm.cmd');
  mkdirSync(npmDirectory, { recursive: true });
  writeFileSync(npmExecutable, 'npm fixture', 'utf8');

  const command = fixedNpmCommand(['run', 'rebuild:pty'], {
    platform: 'win32',
    execPath: join(fixtureRoot, 'electron-path-npm', 'Orbit.exe'),
    env: { PATH: npmDirectory },
    expectedNodeVersion: '22.15.0',
  });
  assert.equal(command.executable, npmExecutable);
  assert.deepEqual(command.args, ['run', 'rebuild:pty']);
  assert.deepEqual(command.npmRuntimeMismatch, {
    expectedNodeVersion: '22.15.0',
    expectedNodeMajor: 22,
    selectedNodeVersion: null,
    selectedNodeMajor: null,
    selectedNodeExecutable: null,
    npmExecutable,
  });
});

test('valid artifact set copies to an isolated fixture with matching size and SHA-256', () => {
  const source = join(fixtureRoot, 'valid-source');
  const staged = join(fixtureRoot, 'valid-staged');
  const manifest = getNodePtyManifest('darwin');
  populate(source, manifest);
  mkdirSync(staged, { recursive: true });
  const copied = copyArtifactSet(source, staged, manifest);
  assert.equal(copied.length, 2);
  for (const artifact of copied) {
    assert.equal(artifact.sha256After, artifact.sha256Before);
    assert.ok(artifact.size > 0);
  }
});

test('corrupt hash is rejected without modifying the source fixture', () => {
  const source = join(fixtureRoot, 'corrupt-source');
  const manifest = getNodePtyManifest('darwin');
  populate(source, manifest);
  const baseline = inspectArtifactSet(source, manifest);
  const corruptExpected = baseline.map((artifact, index) => index === 0 ? { ...artifact, sha256Before: '0'.repeat(64) } : artifact);
  assert.throws(() => inspectArtifactSet(source, manifest, { expected: corruptExpected }), /integrity mismatch/i);
  assert.deepEqual(inspectArtifactSet(source, manifest), baseline);
});

test('missing Windows companion file fails the complete-manifest gate', () => {
  const source = join(fixtureRoot, 'missing-companion');
  const manifest = getNodePtyManifest('win32');
  populate(source, manifest.filter(path => path !== 'conpty/OpenConsole.exe'));
  assert.throws(() => inspectArtifactSet(source, manifest), /OpenConsole\.exe/i);
});

test('wrong-ABI verifier result is a hard failure', () => {
  assert.throws(() => assertVerifierPassed({
    verificationOutcome: 'failed',
    failureReason: 'The module was compiled against NODE_MODULE_VERSION 127; this Electron requires 130.',
  }, 'node-pty'), /NODE_MODULE_VERSION 127/);
});

test('wrong-ABI native artifact is rejected from a copied fixture', (t) => {
  const installed = join(repoRoot, 'node_modules', 'better-sqlite3', 'build', 'Release', 'better_sqlite3.node');
  if (!existsSync(installed)) return t.skip('installed Electron native fixture is unavailable');
  const fixture = join(fixtureRoot, 'wrong-abi', 'better_sqlite3.node');
  mkdirSync(resolve(fixture, '..'), { recursive: true });
  copyFileSync(installed, fixture);
  const loaded = spawnSync('node', ['-e', `require(${JSON.stringify(fixture)})`], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
  });
  assert.notEqual(loaded.status, 0);
  assert.match(`${loaded.stdout || ''}\n${loaded.stderr || ''}`, /NODE_MODULE_VERSION|not a valid Win32 application|invalid ELF header/i);
  assert.equal(existsSync(installed), true, 'negative test must leave the real installed binary untouched');
});

test('require.resolve escape cannot satisfy the worktree evidence gate', () => {
  const worktree = join(fixtureRoot, 'worktree');
  const escaped = join(fixtureRoot, 'outside', 'node_modules', 'node-pty', 'lib', 'index.js');
  mkdirSync(worktree, { recursive: true });
  assert.equal(pathIsInside(worktree, escaped), false);
  assert.equal(dependencyBootstrapIsVerified({
    dependencyBootstrapStatus: 'verified',
    scriptsDisabled: true,
    modules: ['better-sqlite3', 'keytar'].map(moduleName => ({
      moduleName, verificationOutcome: 'passed', resolvedPathInsideWorktree: true,
    })).concat({ moduleName: 'node-pty', verificationOutcome: 'passed', resolvedPathInsideWorktree: false, resolutionPath: escaped }),
  }), false);
});

test('copied native packages pass the worktree-contained Electron verifier through the upstream node-pty prebuild', (t) => {
  if (process.platform !== 'win32' && process.platform !== 'darwin') return t.skip(`unsupported host ${process.platform}`);
  const worktree = join(fixtureRoot, 'electron-verifier-worktree');
  const fixtureModules = join(worktree, 'node_modules');
  mkdirSync(fixtureModules, { recursive: true });
  for (const moduleName of ['better-sqlite3', 'keytar', 'bindings', 'file-uri-to-path', 'node-pty']) {
    const source = join(repoRoot, 'node_modules', moduleName);
    if (!existsSync(source)) return t.skip(`${moduleName} fixture is unavailable`);
    cpSync(source, join(fixtureModules, moduleName), {
      recursive: true,
      filter: candidate => {
        if (moduleName !== 'node-pty') return true;
        const rel = candidate.slice(source.length).replace(/^[/\\]+/, '').replace(/\\/g, '/');
        return rel !== 'build' && !rel.startsWith('build/');
      },
    });
  }
  const electronDir = join(repoRoot, 'node_modules', 'electron');
  const electronPath = join(electronDir, 'dist', readFileSync(join(electronDir, 'path.txt'), 'utf8').trim());
  const expectedNativeRoot = join(fixtureModules, 'node-pty', 'prebuilds', `${process.platform}-${process.arch}`);
  // npm ships darwin spawn-helper at 0644, and this fixture excludes build/ so
  // prebuilds/ is what node-pty resolves — the same shape an --ignore-scripts
  // worktree has. Mirror the repair the bootstrap performs before verifying.
  ensureSpawnHelperExecutable(expectedNativeRoot);
  const verifier = join(repoRoot, 'scripts', 'verify-native-dependencies.cjs');
  const verified = spawnSync(electronPath, [verifier, '--mode', 'all', '--expected-native-root', expectedNativeRoot], {
    cwd: worktree,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: '' },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20_000,
  });
  assert.equal(verified.status, 0, `${verified.stdout || ''}\n${verified.stderr || ''}`);
  assert.match(verified.stdout, /ORBIT_NATIVE_VERIFY=.*"verificationOutcome":"passed"/);
  assert.equal(verified.error, undefined);
});

test('ensureSpawnHelperExecutable restores the exec bit npm strips, and only that', () => {
  if (process.platform !== 'darwin') return;
  const dir = join(fixtureRoot, 'spawn-helper-mode');
  mkdirSync(dir, { recursive: true });
  const helper = join(dir, 'spawn-helper');
  writeFileSync(helper, 'fixture', 'utf8');
  chmodSync(helper, 0o644);

  const repaired = ensureSpawnHelperExecutable(dir);
  assert.equal(repaired.changed, true);
  assert.equal(repaired.mode & 0o111, 0o111, 'every exec bit is set');
  assert.equal(statSync(helper).mode & 0o777, 0o755);

  const again = ensureSpawnHelperExecutable(dir);
  assert.equal(again.changed, false, 'already-executable helper is left alone');
  assert.equal(statSync(helper).mode & 0o777, 0o755);
});

test('ensureSpawnHelperExecutable is inert off darwin and when the helper is absent', () => {
  const dir = join(fixtureRoot, 'spawn-helper-absent');
  mkdirSync(dir, { recursive: true });
  assert.equal(ensureSpawnHelperExecutable(dir, 'win32'), null);
  assert.equal(ensureSpawnHelperExecutable(dir, 'darwin'), null, 'a missing helper is not this function to diagnose');
});

test('the verifier names a non-executable spawn-helper instead of leaking posix_spawnp failed', (t) => {
  if (process.platform !== 'darwin') return t.skip(`unsupported host ${process.platform}`);
  const source = join(repoRoot, 'node_modules', 'node-pty');
  if (!existsSync(source)) return t.skip('node-pty fixture is unavailable');
  const worktree = join(fixtureRoot, 'non-executable-spawn-helper');
  const modules = join(worktree, 'node_modules');
  mkdirSync(modules, { recursive: true });
  cpSync(source, join(modules, 'node-pty'), {
    recursive: true,
    filter: candidate => {
      const rel = candidate.slice(source.length).replace(/^[/\\]+/, '').replace(/\\/g, '/');
      return rel !== 'build' && !rel.startsWith('build/');
    },
  });
  const platformDir = join(modules, 'node-pty', 'prebuilds', `${process.platform}-${process.arch}`);
  chmodSync(join(platformDir, 'spawn-helper'), 0o644);

  const electronDir = join(repoRoot, 'node_modules', 'electron');
  const electronPath = join(electronDir, 'dist', readFileSync(join(electronDir, 'path.txt'), 'utf8').trim());
  const verifier = join(repoRoot, 'scripts', 'verify-native-dependencies.cjs');
  const verified = spawnSync(electronPath, [verifier, '--mode', 'node-pty'], {
    cwd: worktree,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: '' },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20_000,
  });
  assert.notEqual(verified.status, 0);
  assert.match(verified.stdout, /spawn-helper is not executable \(mode 644\)/);

  // And the repair clears it through the same verifier.
  ensureSpawnHelperExecutable(platformDir);
  const repaired = spawnSync(electronPath, [verifier, '--mode', 'node-pty', '--expected-native-root', platformDir], {
    cwd: worktree,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: '' },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20_000,
  });
  assert.equal(repaired.status, 0, `${repaired.stdout || ''}\n${repaired.stderr || ''}`);
  assert.match(repaired.stdout, /ORBIT_NATIVE_VERIFY=.*"verificationOutcome":"passed"/);
});

test('a symlinked spelling of the worktree still satisfies the verified artifact set', (t) => {
  if (process.platform !== 'darwin') return t.skip(`unsupported host ${process.platform}`);
  const source = join(repoRoot, 'node_modules', 'node-pty');
  if (!existsSync(source)) return t.skip('node-pty fixture is unavailable');
  const realRoot = join(fixtureRoot, 'realpath-real');
  const worktree = join(realRoot, 'worktree');
  const modules = join(worktree, 'node_modules');
  mkdirSync(modules, { recursive: true });
  cpSync(source, join(modules, 'node-pty'), {
    recursive: true,
    filter: candidate => {
      const rel = candidate.slice(source.length).replace(/^[/\\]+/, '').replace(/\\/g, '/');
      return rel !== 'build' && !rel.startsWith('build/');
    },
  });
  const platformDir = join(modules, 'node-pty', 'prebuilds', `${process.platform}-${process.arch}`);
  ensureSpawnHelperExecutable(platformDir);

  // This is /var -> private/var in miniature: the bootstrap holds one spelling
  // of a directory while Node reports the realpath for every native module it
  // loads. Passing the aliased spelling must not read as "outside the verified
  // artifact set".
  const link = join(fixtureRoot, 'realpath-link');
  symlinkSync(realRoot, link);
  const aliasedRoot = join(link, 'worktree', 'node_modules', 'node-pty', 'prebuilds', `${process.platform}-${process.arch}`);
  assert.notEqual(aliasedRoot, platformDir, 'the aliased spelling must differ textually or the test proves nothing');

  const electronDir = join(repoRoot, 'node_modules', 'electron');
  const electronPath = join(electronDir, 'dist', readFileSync(join(electronDir, 'path.txt'), 'utf8').trim());
  const verifier = join(repoRoot, 'scripts', 'verify-native-dependencies.cjs');
  const verified = spawnSync(electronPath, [verifier, '--mode', 'node-pty', '--expected-native-root', aliasedRoot], {
    cwd: worktree,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: '' },
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20_000,
  });
  assert.equal(verified.status, 0, `${verified.stdout || ''}\n${verified.stderr || ''}`);
  assert.match(verified.stdout, /ORBIT_NATIVE_VERIFY=.*"verificationOutcome":"passed"/);
});
