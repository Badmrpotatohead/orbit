import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

import { auditPythonRequirements } from '../src/security/python-dependencies.js';
import { scanSast } from '../src/security/scanners.js';
import { createSecurityToolchainManager } from '../src/security/toolchain-manager.js';
import { loadSecurityToolCatalog, managedManifestPath, managedVenvDir, venvPythonPath } from '../src/security/toolchain-resolver.js';

const toolsRoot = join(process.cwd(), 'security-tools');
const limits = { maxFiles: 100, maxFileBytes: 100_000, maxBytes: 1_000_000, maxCommandOutputBytes: 1_000_000, commandTimeoutMs: 5_000 };

async function temporary(prefix, callback) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  try { return await callback(root); } finally { await rm(root, { recursive: true, force: true }); }
}

async function fakeInstaller({ tool, managedRoot, platform }) {
  const spec = loadSecurityToolCatalog({ toolsRoot, tool }); const venv = managedVenvDir(managedRoot, tool, spec.version, platform); const python = venvPythonPath(venv, platform);
  await mkdir(dirname(python), { recursive: true }); await writeFile(python, 'fake executable');
  await writeFile(managedManifestPath(managedRoot, tool, spec.version, platform), JSON.stringify({ tool, version: spec.version, pythonVersion: '3.12.10', lockHash: spec.lockHash, orbitVersion: 'test', installedAt: 'fixture' }));
}

const resolverRunCommand = (command, args) => ({ status: 0, stdout: String(command).includes('pip-audit') || args.includes('pip_audit') ? 'pip-audit 2.9.0' : 'semgrep 1.177.0', stderr: '', error: null });

async function provePlatform(platform) {
  await temporary(`orbit-tools-${platform}-`, async root => {
    const managedRoot = join(root, 'security-tools');
    const manager = createSecurityToolchainManager({ managedRoot, toolsRoot, platform, env: { PATH: '', Path: '' }, installer: fakeInstaller, resolverRunCommand });
    await manager.install('semgrep'); await manager.install('pip-audit');
    const semgrepLease = await manager.acquire('semgrep'); const pipLease = await manager.acquire('pip-audit');
    assert.equal(semgrepLease.descriptor.status, 'ready'); assert.equal(pipLease.descriptor.status, 'ready'); assert.ok(Object.isFrozen(semgrepLease.descriptor));
    const project = join(root, 'fixture'); await mkdir(project); await writeFile(join(project, 'app.js'), 'eval(input);\n'); await writeFile(join(project, 'requirements.txt'), 'demo==1.0.0\n');
    const sast = await scanSast({ root: project, limits, executionDescriptors: { semgrep: semgrepLease.descriptor }, runCommand: async ({ command, args }) => { assert.equal(command, semgrepLease.descriptor.command); assert.deepEqual(args.slice(0, semgrepLease.descriptor.prefix.length), semgrepLease.descriptor.prefix); return { code: 0, stdout: JSON.stringify({ results: [{ check_id: 'orbit.security.eval', path: join(args.at(-1), 'app.js'), start: { line: 1 }, extra: { message: 'Avoid eval', lines: 'eval(input);' } }], paths: { scanned: [join(args.at(-1), 'app.js')] }, errors: [], skipped_rules: [] }), stderr: '' }; } });
    const python = await auditPythonRequirements({ root: project, relativePath: 'requirements.txt', limits, executionDescriptor: pipLease.descriptor, runCommand: async ({ command, args }) => { assert.equal(command, pipLease.descriptor.command); assert.deepEqual(args.slice(0, pipLease.descriptor.prefix.length), pipLease.descriptor.prefix); return { code: 0, stdout: JSON.stringify({ dependencies: [{ name: 'demo', version: '1.0.0', vulns: [] }] }) }; } });
    assert.ok(sast.coverage.some(item => item.status === 'scanned')); assert.ok(python.coverage.some(item => item.status === 'scanned'));
    semgrepLease.release(); pipLease.release();
    await manager.remove('semgrep', loadSecurityToolCatalog({ toolsRoot, tool: 'semgrep' }).version); await manager.remove('pip-audit', loadSecurityToolCatalog({ toolsRoot, tool: 'pip-audit' }).version);
    assert.equal(existsSync(join(managedRoot, 'semgrep', loadSecurityToolCatalog({ toolsRoot, tool: 'semgrep' }).version)), false);
    assert.equal(existsSync(join(managedRoot, 'pip-audit', loadSecurityToolCatalog({ toolsRoot, tool: 'pip-audit' }).version)), false);
    const oldVersion = '1.176.0'; const oldVenv = managedVenvDir(managedRoot, 'semgrep', oldVersion, platform); const oldPython = venvPythonPath(oldVenv, platform);
    await mkdir(dirname(oldPython), { recursive: true }); await writeFile(oldPython, 'prior working executable');
    const oldManifest = managedManifestPath(managedRoot, 'semgrep', oldVersion, platform);
    await writeFile(oldManifest, JSON.stringify({ tool: 'semgrep', version: oldVersion, pythonVersion: '3.12.10', lockHash: 'prior-lock', orbitVersion: 'prior', installedAt: 'fixture' }));
    const failingUpdate = createSecurityToolchainManager({ managedRoot, toolsRoot, platform, env: { PATH: '', Path: '' }, resolverRunCommand, installer: async () => { throw new Error('injected update failure'); } });
    assert.equal((await failingUpdate.describe('semgrep')).uiState, 'update-available'); await assert.rejects(failingUpdate.update('semgrep'), /injected update failure/); assert.equal(existsSync(oldManifest), true);
    await failingUpdate.remove('semgrep', oldVersion); assert.equal(existsSync(oldManifest), false);
  });
}

test('Windows managed install resolves immutable tools and scans matching fixtures', async () => provePlatform('win32'));
test('macOS managed install resolves immutable tools and scans matching fixtures', async () => provePlatform('darwin'));
test('Linux managed install resolves immutable tools and scans matching fixtures', async () => provePlatform('linux'));

test('an injected update failure preserves the prior managed version', async () => {
  await temporary('orbit-tools-update-', async root => {
    const managedRoot = join(root, 'security-tools'); const old = join(managedRoot, 'semgrep', '1.176.0'); await mkdir(old, { recursive: true });
    await writeFile(join(old, 'orbit-tool-manifest.json'), JSON.stringify({ tool: 'semgrep', version: '1.176.0', lockHash: 'old' }));
    const manager = createSecurityToolchainManager({ managedRoot, toolsRoot, env: { PATH: '', Path: '' }, resolverRunCommand: () => ({ status: 1, stdout: '', stderr: '', error: null }), installer: async () => { throw new Error('injected install failure'); } });
    assert.equal((await manager.describe('semgrep')).uiState, 'update-available');
    assert.equal((await manager.describe('semgrep')).status, 'unsupported-version');
    await assert.rejects(manager.update('semgrep'), /injected install failure/);
    assert.equal(existsSync(join(old, 'orbit-tool-manifest.json')), true);
  });
});

test('remove waits for an active scan lease and refuses linked directories', async () => {
  await temporary('orbit-tools-race-', async root => {
    const managedRoot = join(root, 'security-tools'); const manager = createSecurityToolchainManager({ managedRoot, toolsRoot, installer: fakeInstaller, resolverRunCommand, env: { PATH: '', Path: '' } });
    await manager.install('semgrep'); const lease = await manager.acquire('semgrep'); let removed = false;
    const removal = manager.remove('semgrep', '1.177.0').then(() => { removed = true; }); await new Promise(resolve => setImmediate(resolve)); assert.equal(removed, false); assert.equal(existsSync(lease.descriptor.command), true);
    lease.release(); await removal; assert.equal(removed, true);
    const outside = join(root, 'outside'); await mkdir(outside); await mkdir(join(managedRoot, 'pip-audit'), { recursive: true });
    const linked = managedVenvDir(managedRoot, 'pip-audit', '2.9.0'); await symlink(outside, linked, 'junction');
    await assert.rejects(manager.remove('pip-audit', '2.9.0'), /link or non-directory/);
    assert.equal(existsSync(outside), true);
  });
});

test('remove selects one version, prunes only stale versions by default, and requires removeAll for all versions', async () => {
  await temporary('orbit-tools-remove-selection-', async root => {
    const managedRoot = join(root, 'managed');
    const manager = createSecurityToolchainManager({ managedRoot, toolsRoot, installer: fakeInstaller, resolverRunCommand, env: { PATH: '', Path: '' } });
    await manager.install('semgrep');
    const pinned = managedVenvDir(managedRoot, 'semgrep', '1.177.0');
    const writeOld = async (version) => {
      const target = managedVenvDir(managedRoot, 'semgrep', version);
      await mkdir(target, { recursive: true });
      await writeFile(managedManifestPath(managedRoot, 'semgrep', version), JSON.stringify({ tool: 'semgrep', version, lockHash: 'old' }));
      return target;
    };
    const firstOld = await writeOld('1.176.0');
    const selected = await manager.remove('semgrep', '1.176.0');
    assert.deepEqual(selected.removedVersions, ['1.176.0']);
    assert.equal(existsSync(firstOld), false);
    assert.equal(existsSync(pinned), true);

    const secondOld = await writeOld('1.175.0');
    const stale = await manager.remove('semgrep');
    assert.deepEqual(stale.removedVersions, ['1.175.0']);
    assert.equal(existsSync(secondOld), false);
    assert.equal(existsSync(pinned), true);

    const nothingStale = await manager.remove('semgrep');
    assert.equal(nothingStale.removal, 'not-installed');
    assert.deepEqual(nothingStale.removedVersions, []);
    assert.equal(existsSync(pinned), true);

    const removedAll = await manager.remove('semgrep', undefined, { removeAll: true });
    assert.deepEqual(removedAll.removedVersions, ['1.177.0']);
    assert.equal(existsSync(pinned), false);
  });
});

test('remove reports not-installed when the managed root or requested version is absent', async () => {
  await temporary('orbit-tools-remove-absent-', async root => {
    const manager = createSecurityToolchainManager({ managedRoot: join(root, 'missing'), toolsRoot, resolverRunCommand, env: { PATH: '', Path: '' } });
    const result = await manager.remove('semgrep', '1.177.0');
    assert.equal(result.removal, 'not-installed');
    assert.equal(result.uiState, 'not-installed');
  });
});

test('packaged manager loads the external catalog and exact locked packages', async () => {
  await temporary('orbit-tools-packaged-', async root => {
    const resourcesPath = join(root, 'resources'); const packagedTools = join(resourcesPath, 'security-tools');
    await mkdir(packagedTools, { recursive: true });
    for (const name of ['tools.json', 'semgrep.lock.txt', 'pip-audit.lock.txt']) await copyFile(join(toolsRoot, name), join(packagedTools, name));
    const manager = createSecurityToolchainManager({ managedRoot: join(root, 'managed'), resourcesPath, packaged: true, resolverRunCommand, env: { PATH: '', Path: '' } });
    const listed = await manager.list();
    assert.deepEqual(listed.map(item => [item.tool, item.pinnedVersion]), [['semgrep', '1.177.0'], ['pip-audit', '2.9.0']]);
    assert.ok(listed.every(item => item.packages.some(pkg => pkg.name.toLowerCase() === item.tool && pkg.version === item.pinnedVersion)));
  });
});

test('both committed locks are fully hashed and are the catalog version source', async () => {
  for (const tool of ['semgrep', 'pip-audit']) {
    const spec = loadSecurityToolCatalog({ toolsRoot, tool }); const source = await readFile(spec.lockFile, 'utf8');
    assert.match(source, new RegExp(`${tool}==${spec.version.replaceAll('.', '\\.')}`)); assert.match(source, /--hash=sha256:[a-f0-9]{64}/);
  }
});
