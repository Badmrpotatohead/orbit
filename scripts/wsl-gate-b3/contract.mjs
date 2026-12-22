import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';

export const JAMMY_DISTRO = 'Orbit-GateB3-Ubuntu-22.04';
export const NOBLE_DISTRO = 'Orbit-GateB3-Ubuntu-24.04';
export const DISPOSABLE_DISTROS = Object.freeze([JAMMY_DISTRO, NOBLE_DISTRO]);
export const PROTECTED_DISTROS = Object.freeze(['Ubuntu-22.04', 'Ubuntu-24.04']);
export const MATRIX_CELLS = Object.freeze([
  'baseline',
  'runtimePrerequisites',
  'cleanInstall',
  'secureCredentialLifecycle',
  'nativeDependencies',
  'stateAndIdentity',
  'repair',
  'upgradeAndRollback',
  'fullDistroRestart',
  'normalUninstall',
  'syntheticStateCleanup',
  'disposableCleanup',
]);

export function isInside(parent, candidate) {
  const rel = relative(resolve(parent), resolve(candidate));
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

export function validateDisposableRoot(projectRoot, candidate, label = 'disposable root') {
  const project = realpathSync(projectRoot);
  const target = resolve(candidate);
  if (!isInside(project, target)) throw new Error(`${label} must be beneath the project root`);
  if (!target.includes(`${process.platform === 'win32' ? '\\' : '/'}wsl-gate-b3-disposable${process.platform === 'win32' ? '\\' : '/'}`)) {
    throw new Error(`${label} must be beneath the exact wsl-gate-b3-disposable directory`);
  }
  for (let current = target; isInside(project, current); current = resolve(current, '..')) {
    try {
      const info = lstatSync(current);
      if (info.isSymbolicLink()) throw new Error(`${label} may not contain a reparse/symbolic link`);
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  return target;
}

export function reduceGateB3Verdict(evidence) {
  const releases = evidence?.releases || {};
  const expected = [
    ['22.04', JAMMY_DISTRO],
    ['24.04', NOBLE_DISTRO],
  ];
  const failures = [];
  if (!evidence?.live) failures.push('matrix was not live');
  if (!evidence?.artifact?.sha256 || !evidence?.artifact?.manifestSha256) failures.push('artifact digests missing');
  for (const [release, distro] of expected) {
    const item = releases[release];
    if (!item || item.distro !== distro) {
      failures.push(`${release} missing or wrong target`);
      continue;
    }
    if (item.artifactSha256 !== evidence.artifact.sha256) failures.push(`${release} did not use the shared artifact`);
    if (item.manifestSha256 !== evidence.artifact.manifestSha256) failures.push(`${release} manifest differs`);
    for (const cell of MATRIX_CELLS) {
      if (item.cells?.[cell]?.status !== 'pass') failures.push(`${release}:${cell}`);
    }
  }
  if (releases['22.04']?.nodeIdentityFingerprint
      && releases['22.04']?.nodeIdentityFingerprint === releases['24.04']?.nodeIdentityFingerprint) {
    failures.push('disposable node identities collide');
  }
  if (evidence?.protectedDistros?.unchanged !== true) failures.push('protected distro invariants not proven');
  if (evidence?.cleanup?.complete !== true) failures.push('cleanup incomplete');
  return {
    gateB3: failures.length === 0 ? 'PASS' : 'FAIL',
    overallGateB: failures.length === 0 ? 'PASS' : 'OPEN',
    failures,
  };
}
