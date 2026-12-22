import { execFile } from './managed-child-process.js';
import { spawnSync } from './instrumented-child-process.js';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';

import {
  NATIVE_VERIFIER_SPEC_VERSION,
  attachNativeVerificationResult,
  validateDeclaredNativeModulesInstalled,
} from './worktree-isolation-contracts.js';

const RESULT_MARKER = 'ORBIT_WORKTREE_NATIVE_VERIFY=';

function pathIsInside(root, candidate) {
  const rel = relative(resolve(root), resolve(candidate));
  return rel === '' || (!!rel && !rel.startsWith('..') && !isAbsolute(rel));
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function packageLockIdentity(worktreePath, nativeModules) {
  const lockfilePath = join(resolve(worktreePath), 'package-lock.json');
  if (!existsSync(lockfilePath)) throw new Error('native verification requires a slot-local package-lock.json');
  const lockfile = JSON.parse(readFileSync(lockfilePath, 'utf8'));
  const installed = {};
  for (const declaration of nativeModules) {
    const key = `node_modules/${declaration.name}`;
    const version = String(lockfile?.packages?.[key]?.version || '').trim();
    if (!version) throw new Error(`package-lock.json has no locked installed version for '${declaration.name}'`);
    installed[declaration.name] = version;
  }
  return {
    lockfileHash: sha256File(lockfilePath),
    lockedModules: validateDeclaredNativeModulesInstalled(nativeModules, installed),
  };
}

function resolveRuntimeExecutable(worktreePath, runtimeType) {
  if (runtimeType === 'node') return process.execPath;
  if (runtimeType !== 'electron') throw new Error(`unsupported native runtime '${runtimeType || 'missing'}'`);
  const electronDir = join(resolve(worktreePath), 'node_modules', 'electron');
  const pathFile = join(electronDir, 'path.txt');
  if (!existsSync(pathFile)) throw new Error('slot-local Electron path.txt is missing');
  const relativeExecutable = String(readFileSync(pathFile, 'utf8')).trim();
  const executable = resolve(electronDir, 'dist', relativeExecutable);
  if (!relativeExecutable || !pathIsInside(electronDir, executable) || !existsSync(executable)) {
    throw new Error(`slot-local Electron executable is missing: ${executable}`);
  }
  return executable;
}

function parseVerifierResult(output) {
  const line = String(output || '').split(/\r?\n/).find(value => value.startsWith(RESULT_MARKER));
  if (!line) throw new Error(`native verifier did not emit ${RESULT_MARKER}`);
  try { return JSON.parse(line.slice(RESULT_MARKER.length)); } catch {
    throw new Error('native verifier emitted invalid JSON');
  }
}

function skippedVerification() {
  return Object.freeze({
    skipped: true,
    reason: 'no-declared-native-modules',
    result: Object.freeze({ passed: true, skipped: true }),
  });
}

function finalizeVerification({ worktreePath, worktreeConfig, runtimeType, executable, verifierPath, env, result }) {
  const spawnContext = `runtime=${runtimeType} executable=${executable} verifier=${verifierPath} PATH=${env.PATH || '(unset)'}`;
  if (result.error) {
    const err = result.error;
    const detail = [err.code, err.syscall, err.message].filter(Boolean).join(' ');
    throw new Error(`native verification could not spawn the runtime: ${detail || String(err)} — ${spawnContext}`);
  }
  const verification = parseVerifierResult(result.stdout);
  if (result.status !== 0 || verification?.passed !== true) {
    const detail = verification?.error || String(result.stderr || '').trim() || `exit ${result.status}`;
    throw new Error(`native verification failed: ${detail} — ${spawnContext}`);
  }
  if (!pathIsInside(worktreePath, verification.runtime?.executable || executable)
      && runtimeType === 'electron') {
    throw new Error(`native verifier executed outside the worktree: ${verification.runtime?.executable}`);
  }
  const nativeModules = Array.isArray(worktreeConfig?.nativeModules) ? worktreeConfig.nativeModules : [];
  const { lockfileHash, lockedModules } = packageLockIdentity(worktreePath, nativeModules);
  const fingerprint = {
    lockfileHash,
    runtime: verification.runtime,
    observedAbi: verification.runtime?.abi,
    platform: verification.runtime?.platform,
    arch: verification.runtime?.arch,
    nativeModules: lockedModules,
    prepare: worktreeConfig?.prepare
      ? { command: worktreeConfig.prepare.command, args: [...(worktreeConfig.prepare.args || [])] }
      : { command: '', args: [] },
    verifierSpecVersion: NATIVE_VERIFIER_SPEC_VERSION,
    verifiedNativeBinaryChecksums: verification.verifiedNativeBinaryChecksums,
  };
  return attachNativeVerificationResult(fingerprint, {
    passed: true,
    modules: verification.modules,
  });
}

function verificationCommand(worktreePath, worktreeConfig) {
  const runtimeType = String(worktreeConfig?.nativeRuntime || '');
  const executable = resolveRuntimeExecutable(worktreePath, runtimeType);
  const verifierPath = join(resolve(worktreePath), 'scripts', 'verify-worktree-native-runtime.cjs');
  if (!existsSync(verifierPath)) throw new Error(`slot-local native verifier is missing: ${verifierPath}`);
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: runtimeType === 'electron' ? '1' : process.env.ELECTRON_RUN_AS_NODE,
    NODE_PATH: '',
    ORBIT_NATIVE_RUNTIME: runtimeType,
    ORBIT_NATIVE_DECLARATIONS: JSON.stringify(worktreeConfig.nativeModules),
  };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key];
  return { runtimeType, executable, verifierPath, env };
}

/**
 * Prove that every explicitly declared native module resolves from this
 * worktree and functions under the runtime that will execute the runner.
 * The returned evidence is both the immutable identity tuple and the gate.
 */
export function verifyWorktreeNativeRuntime({
  worktreePath,
  worktreeConfig,
  spawnImpl = spawnSync,
} = {}) {
  const nativeModules = Array.isArray(worktreeConfig?.nativeModules) ? worktreeConfig.nativeModules : [];
  if (nativeModules.length === 0) return skippedVerification();
  const { runtimeType, executable, verifierPath, env } = verificationCommand(worktreePath, worktreeConfig);
  const result = spawnImpl(executable, [verifierPath], {
    cwd: resolve(worktreePath),
    env,
    encoding: 'utf8',
    timeout: 60_000,
    windowsHide: process.platform === 'win32',
    shell: false,
    maxBuffer: 64 * 1024 * 1024,
  });
  return finalizeVerification({ worktreePath, worktreeConfig, runtimeType, executable, verifierPath, env, result });
}

export async function verifyWorktreeNativeRuntimeAsync({
  worktreePath,
  worktreeConfig,
  execFileImpl = execFile,
} = {}) {
  const nativeModules = Array.isArray(worktreeConfig?.nativeModules) ? worktreeConfig.nativeModules : [];
  if (nativeModules.length === 0) return skippedVerification();
  const { runtimeType, executable, verifierPath, env } = verificationCommand(worktreePath, worktreeConfig);
  const result = await new Promise((resolveResult) => {
    execFileImpl(executable, [verifierPath], {
      cwd: resolve(worktreePath),
      env,
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: process.platform === 'win32',
      shell: false,
      maxBuffer: 64 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      resolveResult({
        status: error ? (Number.isInteger(Number(error.code)) ? Number(error.code) : -1) : 0,
        stdout: String(stdout || error?.stdout || ''),
        stderr: String(stderr || error?.stderr || ''),
        error,
      });
    });
  });
  return finalizeVerification({ worktreePath, worktreeConfig, runtimeType, executable, verifierPath, env, result });
}
