import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const asar = require('@electron/asar');

import { existsPhysicalFile, withoutAsar } from '../src/no-asar-fs.js';
import { macVerifierChildEnv, verifyMacBuild } from '../src/modules/mac-build-verifier.js';
import {
  VERIFICATION_PASSED,
} from '../src/modules/build-verification-result.js';
import {
  createIsolatedBuildEnvironment,
  dispatchReleaseBuildEnvironment,
  isolatedBuildForwardedVariables,
  resolveDispatchSweepSource,
} from '../src/modules/release-self-build.js';
import { bundleSweep, isExcluded, resolveSweepSource } from '../scripts/bundle-sweep.mjs';
import { bakeMemtraceLicense } from '../scripts/bake-memtrace-license.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function scratch(prefix) {
  return mkdtempSync(join(tmpdir(), prefix));
}

function removeScratch(dir) {
  try {
    withoutAsar(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  } catch {
    // Electron caches an open handle to a real .asar, so Windows can leave the
    // probe file busy. The assertions already ran; temp cleanup is best-effort.
  }
}

function writeSweepCheckout(root) {
  mkdirSync(join(root, 'viewer'), { recursive: true });
  mkdirSync(join(root, 'harness'), { recursive: true });
  mkdirSync(join(root, 'context'), { recursive: true });
  writeFileSync(join(root, 'viewer', 'serve.js'), 'export const serve = true;\n', 'utf8');
  writeFileSync(join(root, 'harness', 'check.js'), 'export const check = true;\n', 'utf8');
  writeFileSync(join(root, 'context', 'notes.md'), 'dev only\n', 'utf8');
  writeFileSync(join(root, 'COMPLETION_LOG.md'), 'skip\n', 'utf8');
  return root;
}

async function writePhysicalAsar(dir) {
  const source = join(dir, 'asar-src');
  const asarPath = join(dir, 'app.asar');
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'package.json'), '{"name":"orbit-asar-probe"}\n', 'utf8');
  await asar.createPackage(source, asarPath);
  return asarPath;
}

function macFixture(scriptBody) {
  const root = scratch('orbit-7526-mac-');
  mkdirSync(join(root, 'scripts'), { recursive: true });
  writeFileSync(join(root, 'scripts', 'verify-mac-build.mjs'), scriptBody, 'utf8');
  mkdirSync(join(root, 'dist', 'mac-arm64', 'Orbit by Sivants.app', 'Contents', 'MacOS'), { recursive: true });
  writeFileSync(join(root, 'dist', 'Orbit-1.0.0-arm64.dmg'), 'x', 'utf8');
  return root;
}

test('#7526 missing Sweep is a hard failure, not a silent skip', () => {
  const isolated = join(scratch('orbit-7526-sweep-miss-'), 'orbit-release-builds', 'b1', 'worktree');
  mkdirSync(isolated, { recursive: true });
  const errors = [];
  const result = bundleSweep({
    orbitRoot: isolated,
    env: {},
    argv: ['node', 'bundle-sweep.mjs'],
    exists: () => false,
    gitCommonDir: null,
    pull: false,
    log: { error: (...args) => errors.push(args.join(' ')), log() {}, warn() {} },
  });
  assert.equal(result.status, 1);
  assert.equal(result.found, false);
  const output = errors.join('\n');
  assert.match(output, /ERROR: Sweep source not found/);
  assert.match(output, /ORBIT_SWEEP_SOURCE/);
  assert.doesNotMatch(output, /Skipping — resources\/sweep will be absent/);
});

test('#7526 isolated worktrees take Sweep from ORBIT_SWEEP_SOURCE, not the temp sibling', () => {
  const tmp = scratch('orbit-7526-sweep-src-');
  const isolated = join(tmp, 'orbit-release-builds', 'b1', 'worktree');
  const canonicalSweep = join(tmp, 'Sivants Projects', 'Sweep');
  writeSweepCheckout(canonicalSweep);
  mkdirSync(isolated, { recursive: true });

  const withoutEnv = resolveSweepSource({
    orbitRoot: isolated,
    env: {},
    argv: [],
    gitCommonDir: null,
  });
  assert.equal(withoutEnv.found, false, 'temp isolated sibling is not Sweep');

  const withEnv = resolveSweepSource({
    orbitRoot: isolated,
    env: { ORBIT_SWEEP_SOURCE: canonicalSweep },
    argv: [],
    gitCommonDir: null,
  });
  assert.equal(withEnv.found, true);
  assert.equal(withEnv.source, resolve(canonicalSweep));
});

test('#7526 canonical git common-dir sibling is a Sweep source for isolated worktrees', () => {
  const tmp = scratch('orbit-7526-sweep-git-');
  const canonical = join(tmp, 'Sivants Projects', 'Orbit');
  const sweep = join(tmp, 'Sivants Projects', 'Sweep');
  const isolated = join(tmp, 'orbit-release-builds', 'b1', 'worktree');
  writeSweepCheckout(sweep);
  mkdirSync(join(canonical, '.git'), { recursive: true });
  mkdirSync(isolated, { recursive: true });

  const resolved = resolveSweepSource({
    orbitRoot: isolated,
    env: {},
    argv: [],
    gitCommonDir: join(canonical, '.git'),
  });
  assert.equal(resolved.found, true);
  assert.equal(resolved.source, resolve(sweep));
});

test('#7526 Sweep exclude rules still match Electron long-path filter arguments', () => {
  const sweep = 'C:\\Sivants Projects\\Sweep';
  assert.equal(isExcluded(join(sweep, 'context'), sweep), true);
  assert.equal(isExcluded(join(sweep, 'context', 'notes.md'), sweep), true);
  assert.equal(isExcluded(`\\\\?\\${join(sweep, 'context')}`, sweep), true);
  assert.equal(isExcluded(join(sweep, 'viewer', 'serve.js'), sweep), false);
  assert.equal(isExcluded(join(sweep, 'COMPLETION_LOG.md'), sweep), true);
});

test('#7526 bundle-sweep copies viewer and harness from the explicit Sweep source', () => {
  const tmp = scratch('orbit-7526-sweep-copy-');
  const isolated = join(tmp, 'worktree');
  const sweep = writeSweepCheckout(join(tmp, 'Sweep'));
  const dest = join(tmp, 'staged-sweep');
  mkdirSync(isolated, { recursive: true });

  const result = bundleSweep({
    orbitRoot: isolated,
    env: { ORBIT_SWEEP_SOURCE: sweep },
    argv: ['--no-pull'],
    dest,
    pull: false,
    log: { error() {}, log() {}, warn() {} },
  });
  assert.equal(result.status, 0, JSON.stringify(result));
  assert.equal(existsSync(join(dest, 'viewer', 'serve.js')), true);
  assert.equal(existsSync(join(dest, 'harness', 'check.js')), true);
  assert.equal(existsSync(join(dest, 'context', 'notes.md')), false, 'dev context must stay out of the bundle');
  assert.equal(existsSync(join(dest, 'COMPLETION_LOG.md')), false);
});

test('#7526 Dispatch isolated env points bundle-sweep at the canonical sibling Sweep and marks a release build', () => {
  const tmp = scratch('orbit-7526-iso-env-');
  const projectRoot = join(tmp, 'Sivants Projects', 'Orbit');
  const buildRoot = join(tmp, 'orbit-release-builds', 'b1');
  mkdirSync(projectRoot, { recursive: true });

  const env = createIsolatedBuildEnvironment({
    buildRoot,
    buildId: 'b1',
    projectRoot,
    project: 'orbit',
    baseEnv: { KEEP: '1' },
  });
  assert.equal(env.ORBIT_RELEASE_BUILD, '1');
  assert.equal(env.ORBIT_SWEEP_SOURCE, resolveDispatchSweepSource(projectRoot));
  assert.equal(env.ORBIT_SWEEP_SOURCE, resolve(tmp, 'Sivants Projects', 'Sweep'));
  assert.equal(env.ORBIT_RELEASE_BUILD_ID, 'b1');

  const forwarded = isolatedBuildForwardedVariables(env);
  assert.equal(forwarded.ORBIT_RELEASE_BUILD, '1');
  assert.equal(forwarded.ORBIT_SWEEP_SOURCE, env.ORBIT_SWEEP_SOURCE);
  assert.equal(forwarded.ORBIT_RELEASE_BUILD_ID, 'b1');
  assert.equal(forwarded.KEEP, undefined, 'host env must not leak through the forwarded set');

  const dispatchEnv = dispatchReleaseBuildEnvironment(projectRoot, { project: 'orbit' });
  assert.equal(dispatchEnv.ORBIT_RELEASE_BUILD, '1');
  assert.equal(dispatchEnv.ORBIT_SWEEP_SOURCE, env.ORBIT_SWEEP_SOURCE);
});

test('#7526 bundle-sweep no longer documents a non-fatal skip', () => {
  const source = readFileSync(join(repoRoot, 'scripts', 'bundle-sweep.mjs'), 'utf8');
  assert.match(source, /ERROR: Sweep source not found/);
  assert.doesNotMatch(source, /Skipping — resources\/sweep will be absent/);
  assert.doesNotMatch(source, /exits 0 \(non-fatal skip\)/);
});

test('#7526 Electron fs reports a physical app.asar as a directory unless asar support is off', async () => {
  const dir = scratch('orbit-7526-asar-');
  const asarPath = await writePhysicalAsar(dir);
  const previous = process.noAsar;
  try {
    process.noAsar = false;
    const virtualized = statSync(asarPath);
    if (process.versions.electron) {
      assert.equal(virtualized.isFile(), false, 'Electron reports a .asar FILE as not a file');
      assert.equal(virtualized.isDirectory(), true, 'Electron reports a .asar FILE as a directory');
    } else {
      assert.equal(virtualized.isFile(), true, 'plain Node sees .asar as a file; run this suite under the Electron test runner to observe the Dispatch failure');
    }
    assert.equal(existsPhysicalFile(asarPath), true, 'existsPhysicalFile must see the real file');
    process.noAsar = true;
    assert.equal(statSync(asarPath).isFile(), true);
  } finally {
    process.noAsar = previous;
    removeScratch(dir);
  }
});

test('#7526 ELECTRON_NO_ASAR on a child makes app.asar read as a file', async (t) => {
  if (!process.versions.electron) {
    t.skip('requires the Electron test runner to observe asar virtualization');
    return;
  }
  const dir = scratch('orbit-7526-asar-child-');
  const asarPath = await writePhysicalAsar(dir);
  const script = `const {statSync}=require('fs'); const s=statSync(${JSON.stringify(asarPath)}); process.stdout.write(JSON.stringify({isFile:s.isFile(),isDirectory:s.isDirectory()}));`;
  try {
    const virtualized = spawnSync(process.execPath, ['-e', script], {
      encoding: 'utf8',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      windowsHide: true,
    });
    const physical = spawnSync(process.execPath, ['-e', script], {
      encoding: 'utf8',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ELECTRON_NO_ASAR: '1' },
      windowsHide: true,
    });
    assert.equal(virtualized.status, 0, virtualized.stderr || virtualized.stdout);
    assert.equal(physical.status, 0, physical.stderr || physical.stdout);
    const without = JSON.parse(String(virtualized.stdout).trim().split(/\r?\n/).at(-1));
    const withFlag = JSON.parse(String(physical.stdout).trim().split(/\r?\n/).at(-1));
    assert.equal(without.isFile, false);
    assert.equal(without.isDirectory, true);
    assert.equal(withFlag.isFile, true);
    assert.equal(withFlag.isDirectory, false);
  } finally {
    removeScratch(dir);
  }
});

test('#7526 the Mac verifier child env disables asar virtualization and marks a release build', () => {
  const env = macVerifierChildEnv({ PATH: '/bin', ORBIT_RELEASE_BUILD: '0' });
  assert.equal(env.ELECTRON_NO_ASAR, '1');
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
  assert.equal(env.ORBIT_RELEASE_BUILD, '1');
});

test('#7526 verifyMacBuild actually spawns with ELECTRON_NO_ASAR and ORBIT_RELEASE_BUILD', async () => {
  const root = macFixture([
    "if (process.env.ELECTRON_NO_ASAR !== '1') process.exit(41);",
    "if (process.env.ELECTRON_RUN_AS_NODE !== '1') process.exit(42);",
    "if (process.env.ORBIT_RELEASE_BUILD !== '1') process.exit(43);",
    "console.log('PASS app.asar exists');",
    "console.log('PASS resource sweep/viewer/serve.js');",
    "console.log('PASS resource sweep/harness/check.js');",
    "console.log('PASS release build excludes memtrace/memtrace-oem-key.json');",
    'process.exit(0);',
  ].join('\n'));
  try {
    const outcome = await verifyMacBuild({
      project: 'orbit',
      targetConfig: { platform: 'mac', kind: 'dmg' },
      root,
      platform: 'darwin',
      probeTooling: false,
      env: { PATH: process.env.PATH },
    });
    assert.equal(outcome.result, VERIFICATION_PASSED, outcome.detail);
    assert.match(outcome.detail, /PASS app\.asar exists/);
    assert.match(outcome.detail, /PASS resource sweep\/viewer\/serve\.js/);
    assert.match(outcome.detail, /PASS resource sweep\/harness\/check\.js/);
    assert.match(outcome.detail, /PASS release build excludes memtrace\/memtrace-oem-key\.json/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#7526 verify-mac-build uses the physical-file helper for app.asar', () => {
  const source = readFileSync(join(repoRoot, 'scripts', 'verify-mac-build.mjs'), 'utf8');
  assert.match(source, /existsPhysicalFile/);
  assert.match(source, /from '\.\.\/src\/no-asar-fs\.js'/);
});

test('#7526 bake-memtrace-license omits the OEM key when ORBIT_RELEASE_BUILD=1', async () => {
  const dir = scratch('orbit-7526-oem-');
  const outFile = join(dir, 'memtrace-oem-key.json');
  writeFileSync(outFile, JSON.stringify({ MEMTRACE_LICENSE_KEY: 'stale-key' }), 'utf8');
  const logs = [];
  const result = await bakeMemtraceLicense({
    releaseBuild: true,
    outDir: dir,
    outFile,
    env: { ORBIT_RELEASE_BUILD: '1', MEMTRACE_OEM_LICENSE_KEY: 'must-not-bake' },
    log: { log: (...args) => logs.push(args.join(' ')), warn: (...args) => logs.push(args.join(' ')) },
  });
  assert.equal(result.baked, false);
  assert.equal(result.releaseBuild, true);
  assert.equal(existsSync(outFile), false, 'stale baked key must be removed');
  assert.match(logs.join('\n'), /ORBIT_RELEASE_BUILD=1; removed stale baked OEM key/);
});

test('#7526 bake-memtrace-license still bakes from env when it is not a release build', async () => {
  const dir = scratch('orbit-7526-oem-dev-');
  const outFile = join(dir, 'memtrace-oem-key.json');
  const result = await bakeMemtraceLicense({
    releaseBuild: false,
    outDir: dir,
    outFile,
    env: { MEMTRACE_OEM_LICENSE_KEY: 'dev-only-key' },
    readVaultKey: () => {
      throw new Error('vault must not be consulted when env supplies the key');
    },
    log: { log() {}, warn() {} },
  });
  assert.equal(result.baked, true);
  assert.equal(JSON.parse(readFileSync(outFile, 'utf8')).MEMTRACE_LICENSE_KEY, 'dev-only-key');
});

test('#7526 Dispatch build-runner forwards the release Sweep env on both isolated and in-tree paths', () => {
  const runner = readFileSync(join(repoRoot, 'src', 'modules', 'build-runner.js'), 'utf8');
  assert.match(runner, /isolatedBuildForwardedVariables\(isolatedEnv\)/);
  assert.match(runner, /createIsolatedBuildEnvironment\(\{ buildRoot, buildId, projectRoot, project \}\)/);
  assert.match(runner, /dispatchReleaseBuildEnvironment\(projectRoot, \{ project \}\)/);
});
