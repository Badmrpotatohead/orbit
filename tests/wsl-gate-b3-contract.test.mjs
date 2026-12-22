import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  DISPOSABLE_DISTROS,
  JAMMY_DISTRO,
  MATRIX_CELLS,
  NOBLE_DISTRO,
  reduceGateB3Verdict,
  validateDisposableRoot,
} from '../scripts/wsl-gate-b3/contract.mjs';

const ROOT = new URL('..', import.meta.url);
const source = path => readFileSync(new URL(path, ROOT), 'utf8');
const harness = source('scripts/wsl-gate-b3/run-gate-b3.mjs');
const matrix = source('scripts/wsl-gate-b3/matrix-linux.sh');
const builder = source('scripts/wsl-gate-b3/build-linux.sh');
const packageContract = source('scripts/wsl-node/package-contract.mjs');
const admin = source('scripts/wsl-node/orbit-node-admin.sh');

function passingEvidence() {
  const cells = Object.fromEntries(MATRIX_CELLS.map(cell => [cell, { status: 'pass' }]));
  return {
    live: true,
    artifact: { sha256: 'a'.repeat(64), manifestSha256: 'b'.repeat(64) },
    releases: {
      '22.04': {
        distro: JAMMY_DISTRO,
        artifactSha256: 'a'.repeat(64),
        manifestSha256: 'b'.repeat(64),
        nodeIdentityFingerprint: '111111111111',
        cells: structuredClone(cells),
      },
      '24.04': {
        distro: NOBLE_DISTRO,
        artifactSha256: 'a'.repeat(64),
        manifestSha256: 'b'.repeat(64),
        nodeIdentityFingerprint: '222222222222',
        cells: structuredClone(cells),
      },
    },
    protectedDistros: { unchanged: true },
    cleanup: { complete: true },
  };
}

test('fixed disposable names are the only lifecycle targets and collisions fail before import', () => {
  assert.deepEqual(DISPOSABLE_DISTROS, [
    'Orbit-GateB3-Ubuntu-22.04',
    'Orbit-GateB3-Ubuntu-24.04',
  ]);
  assert.match(harness, /assertNamesAbsent\(\)/);
  assert.match(harness, /refusing collision with registered disposable name/);
  assert.doesNotMatch(harness, /--shutdown/);
  assert.match(harness, /terminateExactLiteral\('Orbit-GateB3-Ubuntu-22\.04'/);
  assert.match(harness, /terminateExactLiteral\('Orbit-GateB3-Ubuntu-24\.04'/);
  assert.match(harness, /unregisterExactLiteral\('Orbit-GateB3-Ubuntu-22\.04'/);
  assert.match(harness, /unregisterExactLiteral\('Orbit-GateB3-Ubuntu-24\.04'/);
  assert.doesNotMatch(harness, /\['--(?:terminate|unregister)',\s*process\.(?:argv|env)/);
});

test('authoritative Ubuntu rootfs acquisition is HTTPS, checksummed, signed, and never cloned', () => {
  assert.match(harness, /https:\/\/cloud-images\.ubuntu\.com\/wsl\/jammy\/current/);
  assert.match(harness, /https:\/\/cdimage\.ubuntu\.com\/ubuntu-wsl\/noble\/daily-live\/current/);
  assert.match(harness, /SHA256SUMS\.gpg/);
  assert.match(harness, /gpgv --keyring/);
  assert.match(harness, /843938DF228D22F7B3742BC0D94AA3F0EFE21092/);
  assert.match(harness, /https:\/\/keyserver\.ubuntu\.com\/pks\/lookup/);
  assert.match(harness, /--with-colons --show-keys/);
  assert.match(harness, /actual !== expected/);
  assert.doesNotMatch(harness, /wsl\.exe['"],\s*\['--export'/);
  assert.doesNotMatch(harness, /Ubuntu-22\.04['"],\s*['"]--export|Ubuntu-24\.04['"],\s*['"]--export/);
});

test('ownership registry, marker, distro identity, import path, run identity, and audit gate every destructive action', () => {
  for (const token of [
    'ownership-registry.json',
    '/etc/orbit-gate-b3-ownership.json',
    'markerSha256',
    'distroIdentity',
    'importPathHash',
    'registryKey',
    'verifyOwnership(name)',
    'auditExact(name)',
  ]) assert.ok(harness.includes(token), token);
  assert.match(harness, /chattr \+i/);
  assert.match(harness, /unexpected user processes/);
  assert.match(harness, /has interactive sessions/);
  assert.match(harness, /evidenceExportedBeforeUnregister: true/);
});

test('safe import roots reject broad, external, or linked targets and cleanup remains exact', () => {
  const project = new URL('..', import.meta.url);
  const projectPath = decodeURIComponent(project.pathname).replace(/^\/([A-Za-z]:)/, '$1').replace(/\/$/, '');
  const disposable = join(projectPath, 'wsl-gate-b3-disposable', 'contract-fixture', 'imports');
  mkdirSync(disposable, { recursive: true });
  try {
    assert.equal(validateDisposableRoot(projectPath, disposable), disposable);
    assert.throws(() => validateDisposableRoot(projectPath, projectPath), /beneath/);
    assert.throws(() => validateDisposableRoot(projectPath, join(projectPath, 'other-root')), /exact wsl-gate-b3-disposable/);
    assert.throws(() => validateDisposableRoot(projectPath, join(projectPath, '..', 'outside')), /beneath/);
  } finally {
    rmSync(join(projectPath, 'wsl-gate-b3-disposable', 'contract-fixture'), { recursive: true, force: true });
  }
  assert.match(harness, /validateDisposableRoot\(PROJECT, path\)/);
  assert.match(harness, /refusing linked cleanup root/);
  assert.match(harness, /VHD remains after unregister/);
});

test('one native Linux artifact is built once, streamed unchanged, and reverified in each release', () => {
  assert.match(harness, /builtOnceInNativeLinux: true/);
  assert.match(harness, /builder-incarnation-complete/);
  assert.match(harness, /SOURCE_REVISION = '58f0217a5e73eb0841978f79f6ea3b2bdf715dcd'/);
  assert.match(harness, /git['"], \['-c', 'core\.autocrlf=false', 'archive', '--format=tar', SOURCE_REVISION\]/);
  assert.match(harness, /orbit-node-2\.163\.9\.tar\.gz/);
  assert.match(matrix, /sha256sum "\$ROOT\/orbit-node-2\.163\.9\.tar\.gz"/);
  assert.match(matrix, /sha256sum "\$A\/manifest\.json"/);
  assert.match(matrix, /verify-package\.py" "\$A"/);
  assert.match(harness, /same-artifact invariant failed/);
  assert.doesNotMatch(matrix, /(?:^|\n)\s*(?:npm|node-gyp|electron-rebuild|gcc|g\+\+)\s/m);
  assert.match(builder, /npm ci --ignore-scripts/);
  assert.match(builder, /electron-rebuild --version 33\.4\.11/);
  assert.match(builder, /NODE_VERSION=20\.18\.3/);
});

test('clean baseline and runtime-only prerequisite contracts cover release-specific t64 packages', () => {
  for (const token of [
    'test ! -e /opt/orbit-node',
    'test ! -e /var/lib/orbit-node',
    'getent passwd orbit-node',
    'systemctl list-unit-files',
    'packages-initial.tsv',
    'packages-runtime.tsv',
    'command -v "$tool"',
  ]) assert.ok(matrix.includes(token), token);
  for (const token of ['libasound2t64', 'libatk1.0-0t64', 'libcups2t64', 'libgtk-3-0t64']) {
    assert.ok(matrix.includes(token), token);
    assert.ok(packageContract.includes(token), token);
    assert.ok(admin.includes(token), token);
  }
  assert.match(packageContract, /RUNTIME_PACKAGES_BY_DISTRO/);
});

test('both releases execute every required lifecycle, credential, native, restart, and uninstall cell', () => {
  for (const token of [
    'pre-restart',
    'post-restart',
    'orbit-node-admin.sh" install',
    'run_vault set',
    'systemctl restart orbit-credential-broker.service',
    'systemctl restart orbit-node.service',
    'native-smoke.cjs',
    'repair',
    'package-negatives.py',
    'upgrade "$B"',
    'upgrade "$C"',
    'state-after-restart.sha256',
    'orbit-node-admin.sh uninstall',
    'normalUninstallPreservedState',
    'syntheticStateCleanup',
  ]) assert.ok(matrix.includes(token), token);
  assert.match(harness, /runReleaseMatrix\(JAMMY_DISTRO, '22\.04'\)/);
  assert.match(harness, /runReleaseMatrix\(NOBLE_DISTRO, '24\.04'\)/);
  assert.match(harness, /node identities collide/);
});

test('secret-negative and native dependency checks are functional, contained, and keytar-free', () => {
  const vaultSmoke = source('scripts/wsl-gate-b3/vault-smoke.mjs');
  const nativeSmoke = source('scripts/wsl-gate-b3/native-smoke.cjs');
  for (const scope of ['argv', 'environment', 'journal', 'crash-output', 'persistent-temporary-files']) {
    assert.ok(vaultSmoke.includes(scope), scope);
  }
  assert.match(vaultSmoke, /randomBytes\(48\)/);
  assert.doesNotMatch(vaultSmoke, /console\.log\(.*secret|process\.stdout\.write\(.*secret/);
  for (const token of ['better-sqlite3', 'node-pty', 'sharp', 'freshReopen', 'exactProcessCleanup', '7f454c46']) {
    assert.ok(nativeSmoke.includes(token), token);
  }
  assert.match(source('scripts/wsl-node/build-artifact.mjs'), /keytar/);
  assert.match(source('scripts/wsl-node/build-artifact.mjs'), /!\S*keytar/);
});

test('structured evidence is required; report prose cannot make Gate B pass', () => {
  const value = passingEvidence();
  assert.deepEqual(reduceGateB3Verdict(value), { gateB3: 'PASS', overallGateB: 'PASS', failures: [] });
  for (const mutate of [
    item => { item.live = false; },
    item => { delete item.releases['24.04']; },
    item => { item.releases['22.04'].artifactSha256 = 'c'.repeat(64); },
    item => { item.releases['24.04'].cells.repair.status = 'partial'; },
    item => { item.releases['24.04'].nodeIdentityFingerprint = item.releases['22.04'].nodeIdentityFingerprint; },
    item => { item.protectedDistros.unchanged = false; },
    item => { item.cleanup.complete = false; },
  ]) {
    const failed = structuredClone(value);
    mutate(failed);
    const verdict = reduceGateB3Verdict(failed);
    assert.equal(verdict.gateB3, 'FAIL');
    assert.equal(verdict.overallGateB, 'OPEN');
    assert.ok(verdict.failures.length);
  }
});

test('evidence is copied before unregister and rerun safety leaves no simulated-pass path', () => {
  assert.ok(harness.indexOf('await exportLinuxEvidence(name, release)') < harness.indexOf('await cleanupRegistered()'));
  assert.match(harness, /registrationsAbsent/);
  assert.match(harness, /vhdAndImportRootsAbsent/);
  assert.match(harness, /assertNamesAbsent\(\)/);
  assert.doesNotMatch(harness, /simulat|mockMatrix|staticPass/i);
  assert.match(harness, /evidence\.verdict = reduceGateB3Verdict\(evidence\)/);
});
