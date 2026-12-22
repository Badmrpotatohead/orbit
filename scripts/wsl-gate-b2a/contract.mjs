import { isAbsolute, relative, resolve } from 'node:path';

export const DISPOSABLE_DISTRO = 'Ubuntu-22.04';
export const PROTECTED_DISTRO = 'Ubuntu-24.04';
export const BACKEND = Object.freeze({
  aead: 'AES-256-GCM',
  library: 'python3-cryptography',
  libraryVersion: '3.4.8-1ubuntu2.4',
  nonceBytes: 12,
  keyBytes: 32,
  systemdVersion: '249.11-0ubuntu3.21',
});
export const LIMITS = Object.freeze({
  maxRecords: 32,
  maxRequestBytes: 8192,
  maxSecretBytes: 4096,
  socketTimeoutSeconds: 2,
});
export const AUTHENTICATED_FIELDS = Object.freeze([
  'format',
  'version',
  'namespace',
  'accountId',
  'revision',
]);

export function pathIsInside(root, target) {
  const value = relative(resolve(root), resolve(target));
  return value === '' || (value && !value.startsWith('..') && !isAbsolute(value));
}

export function gateB2aVerdict(evidence) {
  const lifecycle = evidence?.lifecycle;
  const negative = evidence?.negative;
  const isolation = evidence?.isolation;
  if (!lifecycle || !negative || !isolation) return 'FAIL';
  const lifecyclePass = [
    'provisioned',
    'freshProcessGet',
    'serviceRestartGet',
    'wslRestartGet',
    'deleted',
    'freshProcessAbsent',
    'nonInteractiveSystemdStart',
  ].every((key) => lifecycle[key] === true);
  const negativePass = [
    'unauthorizedUid',
    'spoofedUid',
    'malformed',
    'oversized',
    'traversal',
    'tamper',
    'truncation',
    'recordSwap',
    'wrongKey',
    'missingKey',
    'rollbackDefined',
    'symlink',
    'hardlink',
    'concurrentWrites',
    'crashAtomicity',
    'secretAbsence',
  ].every((key) => negative[key] === true);
  const isolationPass = isolation.protectedDistroUnchanged === true
    && isolation.cleanupScoped === true
    && isolation.noResidualProcess === true
    && isolation.keyOutsideOrbit === true;
  return lifecyclePass && negativePass && isolationPass ? 'PASS' : 'PARTIAL';
}
