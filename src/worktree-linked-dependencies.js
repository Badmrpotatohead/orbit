import { managedWorktreeRoots } from './managed-worktree-locations.js';
import { spawnSync } from './instrumented-child-process.js';
import { createHash, randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmdirSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

import { isAsarPathSegment, withoutAsar } from './no-asar-fs.js';
import { samePhysicalPath as samePath } from './physical-path-identity.js';
import { LINKABLE_DEPENDENCY_DIRS } from './worktree-dependency-policy.js';
import {
  CANONICAL_DEPENDENCY_CANARY,
  CANONICAL_DEPENDENCY_INTEGRITY_ERROR_CODE,
  assertCanonicalDependencyIntegrity,
} from './canonical-dependency-integrity.js';
import {
  CANONICAL_TREE_DELETE_REFUSAL_CODE,
  removeRunOrPoolTree,
} from './worktree-delete-containment.js';

export const HARDLINK_MIRROR_MARKER = '.orbit-hardlink-mirror';
export const LINKED_DEPENDENCY_HARDLINK_FAILED = 'LINKED_DEPENDENCY_HARDLINK_FAILED';

const NATIVE_LOAD_RESULT_MARKER = 'ORBIT_LINKED_NATIVE_LOAD=';
const NATIVE_LOAD_TIMEOUT_MS = 30_000;
const DEPENDENCY_IDENTITY_FILES = Object.freeze({
  lockfileHash: 'package-lock.json',
  manifestHash: 'package.json',
});
const LINKED_DEPENDENCY_IRREVERSIBLE_LOSS = 'corruption of the shared canonical dependency tree while other in-flight runs are actively reading it';
export const LINKED_DEPENDENCY_MUTATION_LOSS = LINKED_DEPENDENCY_IRREVERSIBLE_LOSS;

export function linkedDependencyManifestIntegrationRefusal(metadata) {
  if (metadata?.dependencyModeRequested !== 'link'
      || metadata?.dependencyModeEffective !== 'link'
      || metadata?.dependencyDriftAtExit !== 'changed') return null;
  return Object.freeze({
    state: 'dependency-manifest-incompatible',
    reason: 'linked-dependency-manifest-changed',
    failureClass: 'ENVIRONMENT',
    category: 'environment_failure',
    retryable: false,
    headline: `This linked run changed package.json or its lockfile and was stopped before integration to prevent ${LINKED_DEPENDENCY_IRREVERSIBLE_LOSS}. Re-run it with isolated install dependencies.`,
  });
}

function entryExists(path) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') return false;
    throw error;
  }
}

function boundedError(error) {
  return String(error?.message || error || 'unknown failure').slice(0, 2_000);
}

function assertHardlinkVolume(source, target, { linkFile, resolveRealPath }) {
  const physicalSource = resolveRealPath(source);
  let parent = dirname(target);
  const missing = [basename(target)];
  let physicalParent;
  for (;;) {
    try {
      physicalParent = resolveRealPath(parent);
      break;
    } catch (error) {
      if (error?.code !== 'ENOENT' || dirname(parent) === parent) throw error;
      missing.unshift(basename(parent));
      parent = dirname(parent);
    }
  }
  const physicalTarget = join(physicalParent, ...missing);
  const detail = `logical: ${source} -> ${target}; physical: ${physicalSource} -> ${physicalTarget}; probe parent: ${physicalParent}`;
  const name = `.orbit-volume-probe-${randomUUID()}`;
  const probeSource = join(physicalSource, name);
  const probeTarget = join(physicalParent, name);
  let created = false;
  let linked = false;
  try {
    writeFileSync(probeSource, '', { flag: 'wx' });
    created = true;
    // A real hard link is the authority, including on Windows mount points.
    // Drive letters and stat device IDs cannot decide this reliably.
    linkFile(probeSource, probeTarget);
    linked = true;
  } catch (error) {
    const reason = error?.code === 'EXDEV'
      ? 'source and worktree are not on the same volume'
      : `hard-link volume probe failed: ${boundedError(error)}`;
    throw new Error(`${reason}; ${detail}`, { cause: error });
  } finally {
    try { if (linked) unlinkSync(probeTarget); }
    finally { if (created) unlinkSync(probeSource); }
  }
}

function detachReparsePoint(target) {
  try { unlinkSync(target); }
  catch (error) {
    if (process.platform !== 'win32') throw error;
    rmdirSync(target);
  }
}

export function isHardlinkMirrorDirectory(directory) {
  try {
    const info = lstatSync(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) return false;
    const parsed = JSON.parse(readFileSync(join(directory, HARDLINK_MIRROR_MARKER), 'utf8'));
    return parsed?.kind === 'hardlink-mirror';
  } catch {
    return false;
  }
}

function inspectExistingTarget(source, target) {
  let info;
  try { info = lstatSync(target); }
  catch (error) {
    if (error?.code === 'ENOENT') return { action: 'create' };
    throw error;
  }
  if (info.isSymbolicLink()) {
    const actual = realpathSync.native(target);
    const expected = realpathSync.native(source);
    if (!samePath(actual, expected)) {
      throw new Error(`refusing to replace a dependency link that does not point at the canonical tree: ${target} -> ${actual}`);
    }
    detachReparsePoint(target);
    return { action: 'converted-junction' };
  }
  if (info.isDirectory() && isHardlinkMirrorDirectory(target)) {
    return { action: 'already-mirrored' };
  }
  throw new Error(`link target already exists: ${target}`);
}

function mirrorHardlinkTree(sourceRoot, destRoot, { linkFile = linkSync } = {}) {
  mkdirSync(destRoot, { recursive: true });
  const pending = [''];
  let files = 0;
  let dirs = 0;
  let symlinks = 0;
  while (pending.length) {
    const rel = pending.pop();
    const srcDir = rel ? join(sourceRoot, rel) : sourceRoot;
    const destDir = rel ? join(destRoot, rel) : destRoot;
    for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
      if (!rel && (entry.name === HARDLINK_MIRROR_MARKER || entry.name === CANONICAL_DEPENDENCY_CANARY)) continue;
      const src = join(srcDir, entry.name);
      const dest = join(destDir, entry.name);
      const info = lstatSync(src);
      if (info.isSymbolicLink()) {
        let linkTarget;
        try { linkTarget = realpathSync.native(src); }
        catch (error) {
          throw new Error(`linked dependency reparse point is unverifiable: ${src}: ${boundedError(error)}`);
        }
        const followed = lstatSync(linkTarget);
        if (followed.isDirectory()) {
          throw new Error(`linked dependencies refuse directory reparse points inside ${sourceRoot}: ${src}`);
        }
        symlinkSync(readlinkSync(src), dest);
        symlinks += 1;
        continue;
      }
      if (info.isDirectory()) {
        if (isAsarPathSegment(src)) {
          throw new Error(`linked dependencies refuse to recurse into an asar path: ${src}`);
        }
        mkdirSync(dest);
        pending.push(rel ? `${rel}/${entry.name}` : entry.name);
        dirs += 1;
        continue;
      }
      if (!info.isFile()) {
        throw new Error(`linked dependencies refuse unsupported file type at ${src}`);
      }
      linkFile(src, dest);
      files += 1;
    }
  }
  return { files, dirs, symlinks };
}

export function hardlinkRefusalMessage(detail) {
  return `Linked dependencies could not be hard-linked (${detail}). Orbit will not create a junction. Re-provision this worktree after the files are on the same volume and the filesystem allows hard links.`;
}

/**
 * Shared by session worktrees and dependencyMode 'link'. The worktree receives a
 * real directory of hard links. A junction is never created, including as a
 * fallback when a hard link fails.
 */
export function linkCanonicalDependencies(projectRoot, worktreePath, {
  linkFile = linkSync,
  resolveRealPath = realpathSync.native,
} = {}) {
  if (!String(projectRoot || '').trim() || !String(worktreePath || '').trim()) {
    return Object.freeze({
      status: 'link_failed', linked: false, source: null, target: null,
      error: hardlinkRefusalMessage('projectRoot and worktreePath are required for linked dependencies'),
      links: Object.freeze([]),
    });
  }
  const root = resolve(String(projectRoot || ''));
  const worktree = resolve(String(worktreePath || ''));
  const links = [];

  try {
    assertCanonicalDependencyIntegrity({ projectRoot: root });
  } catch (error) {
    if (error?.code !== CANONICAL_DEPENDENCY_INTEGRITY_ERROR_CODE) throw error;
    return Object.freeze({
      status: 'link_failed', linked: false, source: join(root, LINKABLE_DEPENDENCY_DIRS[0]),
      target: join(worktree, LINKABLE_DEPENDENCY_DIRS[0]), reasonCode: error.code,
      error: error.message, links: Object.freeze(links),
    });
  }

  for (const dependencyDir of LINKABLE_DEPENDENCY_DIRS) {
    const source = join(root, dependencyDir);
    const target = join(worktree, dependencyDir);
    let sourcePresent;
    try {
      sourcePresent = existsSync(source);
    } catch (error) {
      return Object.freeze({
        status: 'link_failed', linked: false, source, target,
        error: hardlinkRefusalMessage(boundedError(error)), links: Object.freeze(links),
      });
    }
    if (!sourcePresent) {
      return Object.freeze({
        status: 'source_missing', linked: false, source, target,
        error: null, links: Object.freeze(links),
      });
    }
    let prepared;
    try {
      prepared = inspectExistingTarget(source, target);
    } catch (error) {
      return Object.freeze({
        status: 'link_failed', linked: false, source, target,
        error: hardlinkRefusalMessage(boundedError(error)), links: Object.freeze(links),
      });
    }
    if (prepared.action === 'already-mirrored') {
      links.push(Object.freeze({
        dependencyDir, source, target, kind: 'hardlink-mirror', action: prepared.action,
      }));
      continue;
    }
    try {
      assertHardlinkVolume(source, target, { linkFile, resolveRealPath });
    } catch (error) {
      return Object.freeze({
        status: 'link_failed', linked: false, source, target,
        error: hardlinkRefusalMessage(boundedError(error)),
        links: Object.freeze(links),
      });
    }
    try {
      const stats = withoutAsar(() => mirrorHardlinkTree(source, target, { linkFile }));
      writeFileSync(join(target, HARDLINK_MIRROR_MARKER), `${JSON.stringify({
        kind: 'hardlink-mirror',
        source,
        createdAt: new Date().toISOString(),
        ...stats,
      }, null, 2)}\n`, 'utf8');
      links.push(Object.freeze({
        dependencyDir, source, target, kind: 'hardlink-mirror', action: prepared.action, ...stats,
      }));
    } catch (error) {
      try {
        removeRunOrPoolTree(
          target,
          root,
          { recursive: true, force: true, maxRetries: 3, retryDelay: 25 },
          'linked-dependency-partial-mirror-cleanup',
        );
      } catch (cleanupError) {
        if (cleanupError?.code === CANONICAL_TREE_DELETE_REFUSAL_CODE) throw cleanupError;
        // A failed partial destination must not be mistaken for a valid link.
      }
      return Object.freeze({
        status: 'link_failed', linked: false, source, target,
        error: hardlinkRefusalMessage(boundedError(error)), links: Object.freeze(links),
      });
    }
  }

  return Object.freeze({
    status: 'linked', linked: true,
    source: links[0]?.source || null,
    target: links[0]?.target || null,
    error: null,
    kind: 'hardlink-mirror',
    links: Object.freeze(links),
  });
}

export const DEPENDENCY_LINK_WORKER_CONCURRENCY = 2;
const dependencyLinkWorkerQueue = [];
let activeDependencyLinkWorkers = 0;

function drainDependencyLinkWorkers() {
  while (activeDependencyLinkWorkers < DEPENDENCY_LINK_WORKER_CONCURRENCY && dependencyLinkWorkerQueue.length) {
    const queued = dependencyLinkWorkerQueue.shift();
    activeDependencyLinkWorkers += 1;
    let running;
    try { running = queued.task(); }
    catch (error) { running = Promise.reject(error); }
    Promise.resolve(running).then(queued.resolve, queued.reject).finally(() => {
      activeDependencyLinkWorkers -= 1;
      drainDependencyLinkWorkers();
    });
  }
}

function scheduleDependencyLinkWorker(task) {
  return new Promise((resolve, reject) => {
    dependencyLinkWorkerQueue.push({ task, resolve, reject });
    drainDependencyLinkWorkers();
  });
}

/**
 * Off-main-thread variant of linkCanonicalDependencies. Same contract and
 * result shape; the synchronous hardlink mirror runs in a worker thread so a
 * multi-minute node_modules walk can never hold the server event loop (the
 * production stall this replaces measured 51s inside agent-spawn:orbit:queue).
 * Worker infrastructure failures resolve as link_failed — the launch retry
 * ladder owns recovery; there is deliberately NO in-process sync fallback.
 */
export function linkCanonicalDependenciesInWorker(projectRoot, worktreePath, {
  timeoutMs = 600_000,
  WorkerImpl = null,
} = {}) {
  return scheduleDependencyLinkWorker(() => runCanonicalDependencyLinkWorker(
    projectRoot,
    worktreePath,
    { timeoutMs, WorkerImpl },
  ));
}

function runCanonicalDependencyLinkWorker(projectRoot, worktreePath, {
  timeoutMs,
  WorkerImpl,
}) {
  return new Promise(resolve => {
    const failed = detail => Object.freeze({
      status: 'link_failed', linked: false, source: null, target: null,
      error: hardlinkRefusalMessage(detail), links: Object.freeze([]),
    });
    let worker;
    try {
      const Ctor = WorkerImpl || Worker;
      worker = new Ctor(new URL('./worktree-linked-dependencies-worker.js', import.meta.url), {
        workerData: { projectRoot, worktreePath },
      });
    } catch (error) {
      resolve(failed(`dependency link worker failed to start: ${boundedError(error)}`));
      return;
    }
    let settled = false;
    let timer = null;
    const finish = value => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // Keep the concurrency slot until termination completes. A timeout must
      // not admit another filesystem walk while its old worker is still alive.
      Promise.resolve(worker.terminate()).catch(() => {}).then(() => resolve(value));
    };
    timer = setTimeout(() => {
      finish(failed(`dependency link worker timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    worker.once('message', message => {
      if (message?.ok && message.result) finish(message.result);
      else finish(failed(message?.error || 'dependency link worker failed'));
    });
    worker.once('error', error => finish(failed(`dependency link worker error: ${boundedError(error)}`)));
    worker.once('exit', code => {
      finish(failed(`dependency link worker exited ${code} without a result`));
    });
  });
}

export function assertLinkedDependenciesReady(dependencyLink) {
  if (dependencyLink?.status !== 'link_failed') return dependencyLink;
  const error = new Error(dependencyLink.error || hardlinkRefusalMessage('unknown hard-link failure'));
  error.code = LINKED_DEPENDENCY_HARDLINK_FAILED;
  throw error;
}

export function listLinkedWorktreeCandidates(projectRoot) {
  const root = resolve(String(projectRoot || ''));
  const candidates = [];
  const worktreeRoots = managedWorktreeRoots(root);
  const skip = new Set(['dependency-pool']);
  const collect = (dir, kind) => {
    let entries;
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (!entry.isDirectory() || skip.has(entry.name)) continue;
      if (kind === 'root' && entry.name === 'sessions') continue;
      candidates.push({
        kind,
        worktreePath: join(dir, entry.name),
      });
    }
  };
  for (const worktreeRoot of worktreeRoots) {
    collect(join(worktreeRoot, 'sessions'), 'session');
    collect(worktreeRoot, 'root');
  }
  return candidates;
}

export function inspectWorktreeDependencyShape(projectRoot, worktreePath) {
  const source = join(resolve(projectRoot), LINKABLE_DEPENDENCY_DIRS[0]);
  const target = join(resolve(worktreePath), LINKABLE_DEPENDENCY_DIRS[0]);
  try {
    const info = lstatSync(target);
    if (info.isSymbolicLink()) {
      let actual = null;
      try { actual = realpathSync.native(target); } catch { actual = null; }
      return { shape: 'junction', target, source, actual, canonical: samePath(actual || '', source) };
    }
    if (isHardlinkMirrorDirectory(target)) return { shape: 'hardlink-mirror', target, source };
    if (info.isDirectory()) return { shape: 'real-directory', target, source };
    return { shape: 'other', target, source };
  } catch (error) {
    if (error?.code === 'ENOENT') return { shape: 'missing', target, source };
    return { shape: 'unreadable', target, source, error: boundedError(error) };
  }
}

function hashIdentityFile(worktreePath, fileName) {
  try {
    return {
      known: true,
      hash: createHash('sha256').update(readFileSync(join(resolve(worktreePath), fileName))).digest('hex'),
    };
  } catch (error) {
    if (error?.code === 'ENOENT') return { known: true, hash: null };
    return { known: false, hash: null };
  }
}

export function inspectLinkedDependencyIdentity({ projectRoot, worktreePath } = {}) {
  const values = {};
  let known = true;
  for (const [field, fileName] of Object.entries(DEPENDENCY_IDENTITY_FILES)) {
    const result = hashIdentityFile(worktreePath, fileName);
    values[field] = result.hash;
    known = known && result.known;
  }
  return Object.freeze({
    ...values,
    runtimeAbi: String(process.versions.modules || ''),
    canonicalPath: String(projectRoot || '').trim()
      ? join(resolve(String(projectRoot)), LINKABLE_DEPENDENCY_DIRS[0])
      : null,
    known,
  });
}

export function linkedDependencyDriftAtExit({ worktreePath, dependencyIdentity } = {}) {
  if (!dependencyIdentity || typeof dependencyIdentity !== 'object') return 'unknown';
  const current = inspectLinkedDependencyIdentity({
    projectRoot: resolve(String(dependencyIdentity.canonicalPath || ''), '..'),
    worktreePath,
  });
  if (!current.known) return 'unknown';
  for (const field of Object.keys(DEPENDENCY_IDENTITY_FILES)) {
    if (current[field] !== dependencyIdentity[field]) return 'changed';
  }
  return 'unchanged';
}

const NATIVE_LOAD_SCRIPT = [
  "const { createRequire } = require('node:module');",
  "const { join } = require('node:path');",
  'const root = process.argv[1];',
  'const names = JSON.parse(process.argv[2]);',
  "const localRequire = createRequire(join(root, 'package.json'));",
  'const modules = [];',
  'for (const name of names) {',
  '  try { localRequire(name); modules.push({ name, passed: true }); }',
  "  catch (error) { modules.push({ name, passed: false, error: String(error && (error.message || error)).slice(0, 1000) }); }",
  '}',
  `process.stdout.write('${NATIVE_LOAD_RESULT_MARKER}' + JSON.stringify({ passed: modules.every(item => item.passed), modules }));`,
].join('\n');

function nativeModuleNames(worktreeConfig) {
  return Array.isArray(worktreeConfig?.nativeModules)
    ? worktreeConfig.nativeModules.map(item => String(item?.name || '').trim()).filter(Boolean)
    : [];
}

function skippedNativeLoad(reason) {
  return Object.freeze({ status: 'skipped', reason, modules: Object.freeze([]) });
}

function nativeLoadEnvironment() {
  const env = {
    ...process.env,
    ELECTRON_RUN_AS_NODE: '1',
    NODE_PATH: '',
  };
  for (const key of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_COMMON_DIR']) delete env[key];
  return env;
}

function parseNativeLoadResult(result) {
  if (result?.error) {
    return Object.freeze({ status: 'failed', reason: boundedError(result.error), modules: Object.freeze([]) });
  }
  const line = String(result?.stdout || '').split(/\r?\n/)
    .find(value => value.startsWith(NATIVE_LOAD_RESULT_MARKER));
  if (!line) {
    return Object.freeze({
      status: 'failed',
      reason: boundedError(result?.stderr || `native load check exited ${result?.status ?? 'without a result'}`),
      modules: Object.freeze([]),
    });
  }
  try {
    const parsed = JSON.parse(line.slice(NATIVE_LOAD_RESULT_MARKER.length));
    const modules = Object.freeze(Array.isArray(parsed?.modules) ? parsed.modules.map(Object.freeze) : []);
    return Object.freeze({
      status: parsed?.passed === true && result?.status === 0 ? 'passed' : 'failed',
      reason: parsed?.passed === true && result?.status === 0 ? null : 'one or more declared native modules failed to load',
      modules,
    });
  } catch (error) {
    return Object.freeze({ status: 'failed', reason: boundedError(error), modules: Object.freeze([]) });
  }
}

export function checkLinkedNativeModules({ worktreePath, worktreeConfig, spawnImpl = spawnSync } = {}) {
  const names = nativeModuleNames(worktreeConfig);
  if (names.length === 0) return skippedNativeLoad('no-declared-native-modules');
  try {
    return parseNativeLoadResult(spawnImpl(process.execPath, ['-e', NATIVE_LOAD_SCRIPT, resolve(worktreePath), JSON.stringify(names)], {
      cwd: resolve(worktreePath),
      env: nativeLoadEnvironment(),
      encoding: 'utf8',
      timeout: NATIVE_LOAD_TIMEOUT_MS,
      windowsHide: process.platform === 'win32',
      shell: false,
      maxBuffer: 4 * 1024 * 1024,
    }));
  } catch (error) {
    return Object.freeze({ status: 'failed', reason: boundedError(error), modules: Object.freeze([]) });
  }
}

export async function checkLinkedNativeModulesAsync({ worktreePath, worktreeConfig, execFileImpl } = {}) {
  const names = nativeModuleNames(worktreeConfig);
  if (names.length === 0) return skippedNativeLoad('no-declared-native-modules');
  if (typeof execFileImpl !== 'function') {
    return Object.freeze({ status: 'failed', reason: 'native load checker is unavailable', modules: Object.freeze([]) });
  }
  try {
    const result = await new Promise(resolveResult => {
      execFileImpl(process.execPath, ['-e', NATIVE_LOAD_SCRIPT, resolve(worktreePath), JSON.stringify(names)], {
        cwd: resolve(worktreePath),
        env: nativeLoadEnvironment(),
        encoding: 'utf8',
        timeout: NATIVE_LOAD_TIMEOUT_MS,
        windowsHide: process.platform === 'win32',
        shell: false,
        maxBuffer: 4 * 1024 * 1024,
      }, (error, stdout, stderr) => resolveResult({
        status: error ? (Number.isInteger(Number(error.code)) ? Number(error.code) : -1) : 0,
        stdout: String(stdout || error?.stdout || ''),
        stderr: String(stderr || error?.stderr || ''),
        error,
      }));
    });
    return parseNativeLoadResult(result);
  } catch (error) {
    return Object.freeze({ status: 'failed', reason: boundedError(error), modules: Object.freeze([]) });
  }
}

export function dependencyLinkEnvironmentFailure(metadata, runStatus) {
  const manifestRefusal = linkedDependencyManifestIntegrationRefusal(metadata);
  if (manifestRefusal) {
    return Object.freeze({
      ...manifestRefusal,
      reasonCode: manifestRefusal.reason,
      dependencyLinkStatus: metadata?.dependencyLinkStatus || 'linked',
    });
  }
  const status = String(runStatus || '').trim().toLowerCase();
  if (!['failed', 'launch_failed', 'failed_setup'].includes(status)) return null;
  if (metadata?.dependencyModeRequested !== 'link') return null;
  if (metadata?.dependencyLinkStatus === 'linked') return null;
  const linkStatus = metadata?.dependencyLinkStatus || 'unrecorded';
  return Object.freeze({
    failureClass: 'ENVIRONMENT',
    category: 'environment_failure',
    state: 'ENVIRONMENT_FAILURE',
    reasonCode: 'dependency-link-unavailable',
    headline: `Linked dependencies were unavailable (${linkStatus}); this failure is environmental, not attributable to the agent or code.`,
    dependencyLinkStatus: linkStatus,
  });
}
