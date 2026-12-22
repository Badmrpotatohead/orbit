import { isAbsolute, relative, resolve } from 'node:path';

export const DISPOSABLE_DISTRO = 'Ubuntu-22.04';
export const PROTECTED_DISTRO = 'Ubuntu-24.04';
export const NODE_VERSION = '20.18.3';
export const NODE_SHA256 = '595bcc9a28e6d1ee5fc7277b5c3cb029275b98ec0524e162a0c566c992a7ee5c';
export const ELECTRON_VERSION = '33.4.11';
export const ELECTRON_MODULE_ABI = '130';
export const NATIVE_DEPENDENCIES = Object.freeze({
  'better-sqlite3': '12.8.0',
  'node-pty': '1.1.0',
  keytar: '7.9.0',
  sharp: '0.34.5',
});

export function pathIsInside(root, target) {
  const value = relative(resolve(root), resolve(target));
  return value === '' || (value && !value.startsWith('..') && !isAbsolute(value));
}

export function assertNativeLinuxPath(value, label = 'path') {
  const normalized = String(value || '').replaceAll('\\', '/');
  if (!normalized.startsWith('/')) throw new Error(`${label} is not an absolute Linux path: ${normalized}`);
  if (/^\/mnt\/[a-z](?:\/|$)/i.test(normalized)
      || normalized.startsWith('//')
      || /(?:^|\/)(?:Windows|Program Files)(?:\/|$)/i.test(normalized)) {
    throw new Error(`${label} resolves through Windows or WSL interop: ${normalized}`);
  }
  return normalized;
}

export function assertContainedArtifact(root, target, label = 'native artifact') {
  const nativeRoot = assertNativeLinuxPath(root, `${label} root`);
  const nativeTarget = assertNativeLinuxPath(target, label);
  if (!pathIsInside(nativeRoot, nativeTarget)) {
    throw new Error(`${label} escapes the isolated installation: ${nativeTarget}`);
  }
  return nativeTarget;
}

export function assertElectronRuntime(versions) {
  if (String(versions?.electron) !== ELECTRON_VERSION) {
    throw new Error(`Electron ${ELECTRON_VERSION} required; got ${versions?.electron || 'none'}`);
  }
  if (String(versions?.modules) !== ELECTRON_MODULE_ABI) {
    throw new Error(`Electron NODE_MODULE_VERSION ${ELECTRON_MODULE_ABI} required; got ${versions?.modules || 'unknown'}`);
  }
  return true;
}

export function credentialLifecyclePass(evidence) {
  return evidence?.imported === true
    && evidence?.set === true
    && evidence?.sameProcessGet === true
    && evidence?.freshProcessGet === true
    && evidence?.exactServiceRestarted === true
    && evidence?.postRestartFreshProcessGet === true
    && evidence?.deleted === true
    && evidence?.freshProcessAbsent === true
    && evidence?.nonInteractiveSystemdStartup === true
    && evidence?.secureUnlockModel === true
    && typeof evidence?.backend === 'string'
    && evidence.backend.length > 0;
}

export function gateB1Verdict(evidence) {
  const nativePass = ['better-sqlite3', 'node-pty', 'sharp']
    .every((name) => evidence?.dependencies?.[name]?.status === 'passed');
  const keytarPass = evidence?.dependencies?.keytar?.status === 'passed'
    && credentialLifecyclePass(evidence?.secureStore);
  if (nativePass && keytarPass && evidence?.isolation?.status === 'passed') return 'PASS';
  if (evidence?.isolation?.status === 'passed' && (nativePass || evidence?.dependencies)) return 'PARTIAL';
  return 'FAIL';
}

