import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  findCompatiblePython,
  formatSecurityToolFailure,
  isPathInsideAsar,
  loadSecurityToolCatalog,
  managedManifestPath,
  managedVenvDir,
  packagedSecurityToolRulePath,
  resolveSecurityToolsRoot,
  resolveSecurityTool,
  SECURITY_TEST_SETUP_HINT,
  toolBinaryPath,
} from '../src/security/toolchain-resolver.js';
import { verifyHashedLock } from '../scripts/provision-security-test-tools.mjs';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const resolverSourcePath = join(repoRoot, 'src', 'security', 'toolchain-resolver.js');

function catalog(overrides = {}) {
  return {
    tool: 'semgrep',
    version: '1.177.0',
    versionRange: [1, 177, 0],
    pythonMin: [3, 10],
    pythonMax: [3, 13],
    pythonMinLabel: '3.10',
    pythonMaxLabel: '3.13',
    lockFile: 'semgrep.lock.txt',
    lockHash: 'lockhash',
    ...overrides,
  };
}

function runMap(handlers) {
  return (command, args) => {
    const key = `${command} ${args.join(' ')}`;
    for (const [match, reply] of handlers) {
      if (typeof match === 'function' ? match(command, args) : key.includes(match)) {
        return typeof reply === 'function' ? reply(command, args) : reply;
      }
    }
    return { status: 1, stdout: '', stderr: 'not found', error: null };
  };
}

async function withTemp(prefix, fn) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  try {
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function writeManaged(root, { tool = 'semgrep', platform = process.platform, manifest, binary = true } = {}) {
  const venv = managedVenvDir(root, tool, '1.177.0', platform);
  await mkdir(dirname(toolBinaryPath(venv, tool, platform)), { recursive: true });
  if (binary) await writeFile(toolBinaryPath(venv, tool, platform), platform === 'win32' ? 'fake' : '#!/bin/sh\n');
  if (manifest) await writeFile(managedManifestPath(root, tool, '1.177.0', platform), typeof manifest === 'string' ? manifest : `${JSON.stringify(manifest)}\n`);
  return venv;
}

test('resolver does not hard-code a managed storage path', async () => {
  const source = await readFile(resolverSourcePath, 'utf8');
  assert.doesNotMatch(source, /\.orbit\/tmp/);
  assert.doesNotMatch(source, /semgrep-venv\.tmp/);
});

test('security tools root precedence is explicit, packaged resources, then source checkout', () => {
  const explicit = join(tmpdir(), 'explicit-security-tools');
  const resourcesPath = join(tmpdir(), 'packaged-resources');
  assert.equal(resolveSecurityToolsRoot({ toolsRoot: explicit, resourcesPath, packaged: true }), explicit);
  assert.equal(resolveSecurityToolsRoot({ resourcesPath, packaged: true }), join(resourcesPath, 'security-tools'));
  assert.equal(resolveSecurityToolsRoot({ resourcesPath, packaged: false }), join(repoRoot, 'security-tools'));
});

test('package configuration ships security-tools outside app.asar', () => {
  const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  assert.ok(pkg.build.extraResources.some(entry => entry.from === 'security-tools' && entry.to === 'security-tools'));
  assert.ok(pkg.build.extraResources.some(entry => entry.from === 'src/security/rules' && entry.to === 'security-tools/rules'));
  assert.ok(!pkg.build.files.some(entry => String(entry).replaceAll('\\', '/').startsWith('security-tools/')));
});

test('packaged Semgrep rules resolve beside the external catalog', () => {
  const resourcesPath = join(tmpdir(), 'packaged-resources');
  assert.equal(packagedSecurityToolRulePath('semgrep', { resourcesPath, packaged: true }), join(resourcesPath, 'security-tools', 'rules', 'semgrep.yml'));
  assert.equal(isPathInsideAsar(packagedSecurityToolRulePath('semgrep', { resourcesPath, packaged: true })), false);
});

test('pip lock paths inside app.asar are rejected by the installer guard', () => {
  assert.equal(isPathInsideAsar(join('C:\\Program Files', 'Orbit', 'resources', 'app.asar', 'security-tools', 'semgrep.lock.txt')), true);
  assert.equal(isPathInsideAsar(join('C:\\Program Files', 'Orbit', 'resources', 'security-tools', 'semgrep.lock.txt')), false);
});

test('managed install wins over PATH and python -m when the manifest matches', async () => {
  await withTemp('orbit-security-tool-managed-', async (root) => {
    await writeManaged(root, {
      manifest: { tool: 'semgrep', version: '1.177.0', pythonVersion: '3.12.10', lockHash: 'lockhash', createdAt: '2026-09-14T00:00:00.000Z' },
    });
    const pathDir = join(root, 'path');
    await mkdir(pathDir);
    await writeFile(join(pathDir, process.platform === 'win32' ? 'semgrep.exe' : 'semgrep'), 'path-semgrep');
    const managedBinary = toolBinaryPath(managedVenvDir(root, 'semgrep', '1.177.0'), 'semgrep');
    const resolved = resolveSecurityTool({
      tool: 'semgrep',
      managedRoot: root,
      catalog: catalog(),
      env: { PATH: pathDir, Path: pathDir },
      platform: process.platform,
      fileExists: existsSync,
      readFile: readFileSync,
      runCommand: runMap([
        [(command, args) => command === managedBinary && args[0] === '--version', { status: 0, stdout: '1.177.0\n', stderr: '', error: null }],
        ['--version', { status: 0, stdout: '9.9.9\n', stderr: '', error: null }],
      ]),
    });
    assert.equal(resolved.status, 'ready');
    assert.equal(resolved.source, 'managed');
    assert.equal(resolved.version, '1.177.0');
    assert.equal(resolved.command, managedBinary);
    assert.deepEqual(resolved.prefix, []);
  });
});

test('PATH install is ready only inside the pinned version range', async () => {
  await withTemp('orbit-security-tool-path-', async (root) => {
    const pathDir = join(root, 'bin');
    const binary = join(pathDir, process.platform === 'win32' ? 'semgrep.exe' : 'semgrep');
    await mkdir(pathDir);
    await writeFile(binary, 'semgrep');
    const ready = resolveSecurityTool({
      tool: 'semgrep',
      managedRoot: join(root, 'missing'),
      catalog: catalog(),
      env: { PATH: pathDir, Path: pathDir },
      platform: process.platform,
      fileExists: existsSync,
      runCommand: runMap([
        [(command, args) => command === binary && args[0] === '--version', { status: 0, stdout: 'semgrep 1.177.0', stderr: '', error: null }],
      ]),
    });
    assert.equal(ready.status, 'ready');
    assert.equal(ready.source, 'path');
    assert.equal(ready.version, '1.177.0');

    const incompatible = resolveSecurityTool({
      tool: 'semgrep',
      managedRoot: join(root, 'missing'),
      catalog: catalog(),
      env: { PATH: pathDir, Path: pathDir },
      platform: process.platform,
      fileExists: existsSync,
      runCommand: runMap([
        [(command, args) => command === binary && args[0] === '--version', { status: 0, stdout: 'semgrep 1.176.0', stderr: '', error: null }],
      ]),
    });
    assert.equal(incompatible.status, 'unsupported-version');
    assert.notEqual(incompatible.status, 'ready');
    assert.match(incompatible.reason, /1\.176\.0/);
  });
});

test('python -m is used after PATH when the module version is pinned', async () => {
  await withTemp('orbit-security-tool-module-', async (root) => {
    const python = join(root, process.platform === 'win32' ? 'python.exe' : 'python3');
    await writeFile(python, 'python');
    const resolved = resolveSecurityTool({
      tool: 'semgrep',
      managedRoot: join(root, 'missing'),
      catalog: catalog(),
      env: { PATH: root, Path: root },
      platform: process.platform,
      fileExists: existsSync,
      runCommand: runMap([
        [(command, args) => command === python && args[0] === '-c', { status: 0, stdout: '3.12.10\n', stderr: '', error: null }],
        [(command, args) => command === python && args[0] === '-m', { status: 0, stdout: '1.177.0\n', stderr: '', error: null }],
      ]),
    });
    assert.equal(resolved.status, 'ready');
    assert.equal(resolved.source, 'module');
    assert.equal(resolved.command, python);
    assert.deepEqual(resolved.prefix, ['-m', 'semgrep']);
  });
});

test('python-missing when no compatible interpreter exists', () => {
  const resolved = findCompatiblePython({
    catalog: catalog(),
    env: { PATH: '', Path: '' },
    platform: process.platform,
    fileExists: () => false,
    runCommand: () => ({ status: 1, stdout: '', stderr: '', error: null }),
  });
  assert.equal(resolved.status, 'python-missing');
  assert.match(resolved.reason, /3\.10–3\.13/);
  const tool = resolveSecurityTool({
    tool: 'semgrep',
    managedRoot: join(tmpdir(), 'orbit-security-absent'),
    catalog: catalog(),
    env: { PATH: '', Path: '' },
    platform: process.platform,
    fileExists: () => false,
    runCommand: () => ({ status: 1, stdout: '', stderr: '', error: null }),
  });
  assert.equal(tool.status, 'python-missing');
  assert.doesNotMatch(tool.reason, /npm run/i);
  assert.match(formatSecurityToolFailure(tool), new RegExp(SECURITY_TEST_SETUP_HINT));
});

test('product-facing resolver reasons never contain a test setup command', async () => {
  await withTemp('orbit-security-tool-reasons-', async (root) => {
    const binary = join(root, process.platform === 'win32' ? 'semgrep.exe' : 'semgrep');
    await writeFile(binary, 'semgrep');
    const resolved = resolveSecurityTool({
      tool: 'semgrep',
      managedRoot: join(root, 'managed'),
      catalog: catalog(),
      env: { PATH: root, Path: root },
      platform: process.platform,
      fileExists: existsSync,
      runCommand: runMap([
        [(command, args) => command === binary && args[0] === '--version', { status: 0, stdout: 'semgrep 1.176.0', stderr: '', error: null }],
      ]),
    });
    assert.equal(resolved.status, 'unsupported-version');
    assert.match(resolved.reason, /this Orbit build needs 1\.177\.0/);
    assert.doesNotMatch(resolved.reason, /npm run/i);
  });
});

test('corrupt or incomplete managed manifest is never ready', async () => {
  await withTemp('orbit-security-tool-corrupt-', async (root) => {
    await writeManaged(root, { manifest: '{not-json' });
    const corrupt = resolveSecurityTool({
      tool: 'semgrep',
      managedRoot: root,
      catalog: catalog(),
      env: { PATH: '', Path: '' },
      platform: process.platform,
      fileExists: existsSync,
      readFile: readFileSync,
      runCommand: () => ({ status: 1, stdout: '', stderr: '', error: null }),
    });
    assert.notEqual(corrupt.status, 'ready');

    await writeManaged(root, {
      manifest: { tool: 'semgrep', version: '1.177.0', pythonVersion: '3.12.10', lockHash: 'other', createdAt: '2026-09-14T00:00:00.000Z' },
    });
    const drifted = resolveSecurityTool({
      tool: 'semgrep',
      managedRoot: root,
      catalog: catalog(),
      env: { PATH: '', Path: '' },
      platform: process.platform,
      fileExists: existsSync,
      readFile: readFileSync,
      runCommand: () => ({ status: 1, stdout: '', stderr: '', error: null }),
    });
    assert.notEqual(drifted.status, 'ready');

    await rm(managedVenvDir(root, 'semgrep', '1.177.0'), { recursive: true, force: true });
    const tmp = join(root, 'semgrep-venv.tmp-killed');
    await mkdir(join(tmp, process.platform === 'win32' ? 'Scripts' : 'bin'), { recursive: true });
    await writeFile(join(tmp, 'orbit-tool-manifest.json'), JSON.stringify({
      tool: 'semgrep', version: '1.177.0', pythonVersion: '3.12.10', lockHash: 'lockhash', createdAt: '2026-09-14T00:00:00.000Z',
    }));
    const interrupted = resolveSecurityTool({
      tool: 'semgrep',
      managedRoot: root,
      catalog: catalog(),
      env: { PATH: '', Path: '' },
      platform: process.platform,
      fileExists: existsSync,
      readFile: readFileSync,
      runCommand: () => ({ status: 0, stdout: '1.177.0', stderr: '', error: null }),
    });
    assert.notEqual(interrupted.status, 'ready');
  });
});

test('committed lock pins semgrep and hashes every requirement', async () => {
  const spec = loadSecurityToolCatalog({ toolsRoot: join(repoRoot, 'security-tools'), tool: 'semgrep' });
  assert.equal(spec.version, '1.177.0');
  const source = await readFile(spec.lockFile, 'utf8');
  const verified = verifyHashedLock(source, { tool: 'semgrep', version: '1.177.0' });
  assert.ok(verified.packages > 1);
  assert.throws(
    () => verifyHashedLock('semgrep==1.177.0\nclick==8.1.8\n', { tool: 'semgrep', version: '1.177.0' }),
    /unhashed/,
  );
});

test('Windows resolution never returns a .cmd or .bat command', () => {
  const resolved = resolveSecurityTool({
    tool: 'semgrep',
    managedRoot: 'C:\\tmp\\managed',
    catalog: catalog(),
    env: { Path: 'C:\\Python;C:\\Tools' },
    platform: 'win32',
    fileExists: (value) => /semgrep\.cmd$/i.test(value) || /python\.cmd$/i.test(value),
    runCommand: () => ({ status: 0, stdout: '1.177.0', stderr: '', error: null }),
  });
  assert.notEqual(resolved.status, 'ready');
  assert.equal(resolved.command, null);
});
