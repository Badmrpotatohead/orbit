// Covers scripts/prune-foreign-arch.cjs and, more importantly, pins the reason
// it exists: the same trim expressed as `files` exclusions took the Windows
// installer from 683 MB to 1738 MB (b4a1c56ea, reverted in 0fbeade30).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const ORBIT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const prune = require(path.join(ORBIT_ROOT, 'scripts', 'prune-foreign-arch.cjs'));

const CONPTY_VERSION = '1.23.251008001';

// Mirrors the layout the signing log showed in the real packed output.
const LAYOUT = [
  'node-pty/prebuilds/win32-x64/pty.node',
  'node-pty/prebuilds/win32-x64/conpty/OpenConsole.exe',
  'node-pty/prebuilds/win32-x64/winpty-agent.exe',
  'node-pty/prebuilds/win32-arm64/pty.node',
  'node-pty/prebuilds/win32-arm64/conpty/OpenConsole.exe',
  'node-pty/prebuilds/win32-arm64/winpty-agent.exe',
  'node-pty/prebuilds/darwin-arm64/pty.node',
  'node-pty/prebuilds/darwin-x64/pty.node',
  `node-pty/third_party/conpty/${CONPTY_VERSION}/win10-x64/OpenConsole.exe`,
  `node-pty/third_party/conpty/${CONPTY_VERSION}/win10-arm64/OpenConsole.exe`,
  'clipboardy/fallbacks/windows/clipboard_x86_64.exe',
  'clipboardy/fallbacks/windows/clipboard_i686.exe',
  'clipboardy/fallbacks/windows/clipboard_aarch64.exe',
];

function makeFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-prune-'));
  const unpacked = path.join(root, 'resources', 'app.asar.unpacked', 'node_modules');
  for (const rel of LAYOUT) {
    const full = path.join(unpacked, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, 'x'.repeat(1024));
  }
  return root;
}

const rel = (root, p) => path.relative(path.join(root, 'resources', 'app.asar.unpacked', 'node_modules'), p).replace(/\\/g, '/');

test('an x64 build targets every foreign-architecture path and nothing else', () => {
  const root = makeFixture();
  try {
    const doomed = prune.foreignArchPaths(root, 'x64').map(p => rel(root, p)).sort();
    assert.deepEqual(doomed, [
      'clipboardy/fallbacks/windows/clipboard_aarch64.exe',
      'clipboardy/fallbacks/windows/clipboard_i686.exe',
      'node-pty/prebuilds/darwin-arm64',
      'node-pty/prebuilds/darwin-x64',
      'node-pty/prebuilds/win32-arm64',
      `node-pty/third_party/conpty/${CONPTY_VERSION}/win10-arm64`,
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('pruning an x64 build leaves every file the x64 runtime resolves', async () => {
  const root = makeFixture();
  try {
    await prune.default({ electronPlatformName: 'win32', arch: 1, appOutDir: root, runtimeImportVerifier() {} });
    const unpacked = path.join(root, 'resources', 'app.asar.unpacked', 'node_modules');
    const survives = [
      'node-pty/prebuilds/win32-x64/pty.node',
      'node-pty/prebuilds/win32-x64/conpty/OpenConsole.exe',
      'node-pty/prebuilds/win32-x64/winpty-agent.exe',
      `node-pty/third_party/conpty/${CONPTY_VERSION}/win10-x64/OpenConsole.exe`,
      'clipboardy/fallbacks/windows/clipboard_x86_64.exe',
    ];
    for (const keep of survives) {
      assert.ok(fs.existsSync(path.join(unpacked, keep)), `${keep} must survive`);
    }
    for (const gone of [
      'node-pty/prebuilds/win32-arm64',
      'node-pty/prebuilds/darwin-arm64',
      'node-pty/prebuilds/darwin-x64',
      `node-pty/third_party/conpty/${CONPTY_VERSION}/win10-arm64`,
      'clipboardy/fallbacks/windows/clipboard_i686.exe',
      'clipboardy/fallbacks/windows/clipboard_aarch64.exe',
    ]) {
      assert.ok(!fs.existsSync(path.join(unpacked, gone)), `${gone} must be gone`);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the selection inverts for a future win-arm64 target', () => {
  const root = makeFixture();
  try {
    const doomed = prune.foreignArchPaths(root, 'arm64').map(p => rel(root, p));
    assert.ok(doomed.includes('node-pty/prebuilds/win32-x64'));
    assert.ok(doomed.includes('clipboardy/fallbacks/windows/clipboard_x86_64.exe'));
    assert.ok(!doomed.includes('node-pty/prebuilds/win32-arm64'));
    assert.ok(!doomed.includes('clipboardy/fallbacks/windows/clipboard_aarch64.exe'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a non-Windows pack is left completely alone', async () => {
  const root = makeFixture();
  try {
    const before = fs.readdirSync(path.join(root, 'resources', 'app.asar.unpacked', 'node_modules', 'node-pty', 'prebuilds')).sort();
    let verified = null;
    await prune.default({
      electronPlatformName: 'darwin',
      arch: 3,
      appOutDir: root,
      packager: { projectDir: ORBIT_ROOT },
      runtimeImportVerifier(options) { verified = options; },
    });
    const after = fs.readdirSync(path.join(root, 'resources', 'app.asar.unpacked', 'node_modules', 'node-pty', 'prebuilds')).sort();
    assert.deepEqual(after, before);
    assert.deepEqual(verified, { appOutDir: root, sourceRoot: ORBIT_ROOT });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a missing directory is not an error', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-prune-empty-'));
  try {
    assert.deepEqual(prune.foreignArchPaths(root, 'x64'), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the trim is wired to afterPack and NOT expressed as files exclusions', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ORBIT_ROOT, 'package.json'), 'utf8'));
  assert.equal(pkg.build.afterPack, 'scripts/prune-foreign-arch.cjs');

  // The regression guard. app-builder-lib collects only '!' patterns from
  // config.files and the platform files into a separate node_modules matcher,
  // then prepends '**/*' the moment that matcher is non-empty — flipping
  // node_modules from its restrained default to copy-everything-then-subtract.
  // One exclusion anywhere here doubles the installer.
  const negations = [];
  const collect = (patterns, where) => {
    for (const p of patterns || []) {
      if (typeof p === 'string' && p.startsWith('!')) negations.push(`${where}: ${p}`);
    }
  };
  collect(pkg.build.files, 'build.files');
  for (const platform of ['win', 'mac', 'linux']) collect(pkg.build[platform]?.files, `build.${platform}.files`);
  assert.deepEqual(negations, [], 'exclusion patterns in files flip node_modules to copy-everything; prune in afterPack instead');
});
