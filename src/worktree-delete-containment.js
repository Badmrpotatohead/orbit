import { randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, rmdirSync, unlinkSync, writeFileSync, promises as fs } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { spawnableDirectory } from './spawnable-directory.js';
import { physicalPathKey as comparablePath, physicalRelativePath } from './physical-path-identity.js';
import { scanReparsePointsSync } from './worktree-reparse-scan.js';

// Resolve ancestors lexically, stopping BEFORE any link is traversed. In
// particular, `.orbit` itself may be a junction; only its entry may be detached.
export function containedDeleteTarget(targetPath, allowedRoot) {
  const root = resolve(allowedRoot);
  const target = resolve(targetPath);
  if (lstatSync(root).isSymbolicLink()) throw new Error('scratch delete containment refused');
  let rel = relative(root, target);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    // A Git backlink may spell the same worktree through another drive or
    // junction alias. Resolve both identities, then walk the relative path
    // under the caller's root spelling so nested links are still detected
    // before any content is traversed.
    rel = physicalRelativePath(root, target);
  }
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error('scratch delete containment refused');
  }
  let current = root;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    try { if (lstatSync(current).isSymbolicLink()) return current; }
    catch (error) { if (error.code === 'ENOENT') return target; throw error; }
  }
  return target;
}

export async function containedDeleteTargetAsync(targetPath, allowedRoot, identity) {
  const root = resolve(allowedRoot), target = resolve(targetPath);
  if ((await fs.lstat(root)).isSymbolicLink()) throw new Error('scratch delete containment refused');
  let rel = relative(root, target);
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) rel = await identity.relative(root, target);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new Error('scratch delete containment refused');
  let current = root;
  for (const part of rel.split(sep)) {
    current = join(current, part);
    try { if ((await fs.lstat(current)).isSymbolicLink()) return current; }
    catch (error) { if (error.code === 'ENOENT') return target; throw error; }
  }
  return target;
}

function detachLink(path) {
  if (!lstatSync(path).isSymbolicLink()) throw new Error(`reparse point changed before detach: ${path}`);
  try { unlinkSync(path); }
  catch { rmdirSync(path); } // Non-recursive: never removes target contents.
}

export const CANONICAL_TREE_DELETE_REFUSAL_CODE = 'ORBIT_CANONICAL_TREE_DELETE_REFUSED';
export const CANONICAL_TREE_DELETE_QUARANTINE_STATE = 'canonical-tree-delete-refusals';

function isEqualToOrInside(path, directory) {
  const candidate = comparablePath(path);
  const root = comparablePath(directory);
  return candidate === root || candidate.startsWith(`${root}/`);
}

export function canonicalTreeDeleteQuarantineDirectory(projectRoot) {
  return join(resolve(projectRoot), '.orbit', 'quarantine', CANONICAL_TREE_DELETE_QUARANTINE_STATE);
}

function recordCanonicalTreeDeleteRefusal({ projectRoot, attemptedPath, resolvedPath, canonicalDependencyRoot, operation, reason }) {
  const directory = canonicalTreeDeleteQuarantineDirectory(projectRoot);
  const recordPath = join(directory, `${randomUUID()}.json`);
  const record = Object.freeze({
    state: 'quarantined',
    action: 'recursive-delete-refused',
    disposition: 'retained-in-place',
    destination: null,
    reason,
    projectRoot,
    attemptedTarget: attemptedPath,
    resolvedTarget: resolvedPath,
    caller: operation,
    callerContext: operation,
    context: Object.freeze({ operation }),
    operation,
    attemptedPath,
    resolvedPath,
    canonicalDependencyRoot,
  });
  try {
    mkdirSync(directory, { recursive: true });
    writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    return { recordPath, recordError: null };
  } catch (error) {
    return { recordPath: null, recordError: error?.message || String(error) };
  }
}

/**
 * Final physical-path containment boundary for destructive run/pool cleanup.
 * Quarantine is deliberately non-destructive: retain the target in place,
 * durably record the refusal under projectRoot/.orbit/quarantine, then throw.
 */
export function assertNotCanonicalTree(realResolvedPath, projectRoot, {
  operation = 'run-or-pool-recursive-delete',
} = {}) {
  if (!String(realResolvedPath || '').trim() || !String(projectRoot || '').trim()) {
    throw new TypeError('assertNotCanonicalTree requires a target path and project root');
  }
  const attemptedPath = resolve(String(realResolvedPath));
  let resolvedPath;
  try {
    resolvedPath = realpathSync.native(attemptedPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
  const resolvedProjectRoot = realpathSync.native(resolve(String(projectRoot || '')));
  const canonicalDependencyPath = join(resolvedProjectRoot, 'node_modules');
  let canonicalDependencyRoot;
  try {
    canonicalDependencyRoot = realpathSync.native(canonicalDependencyPath);
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
    canonicalDependencyRoot = resolve(canonicalDependencyPath);
  }
  if (!isEqualToOrInside(resolvedPath, canonicalDependencyRoot)) return resolvedPath;

  const reason = 'resolved-target-inside-canonical-dependency-tree';
  const quarantine = recordCanonicalTreeDeleteRefusal({
    projectRoot: resolvedProjectRoot,
    attemptedPath,
    resolvedPath,
    canonicalDependencyRoot,
    operation,
    reason,
  });
  const error = new Error(
    `Refusing ${operation}: ${attemptedPath} resolves inside the canonical dependency tree ${canonicalDependencyRoot}`,
  );
  error.code = CANONICAL_TREE_DELETE_REFUSAL_CODE;
  error.attemptedPath = attemptedPath;
  error.resolvedPath = resolvedPath;
  error.canonicalDependencyRoot = canonicalDependencyRoot;
  error.reason = reason;
  error.quarantineRecord = quarantine.recordPath;
  error.quarantineError = quarantine.recordError;
  throw error;
}

/**
 * `options.keepEntries` (an array of names) removes the directory's CONTENTS
 * except those top-level names instead of the directory itself; each child is
 * containment-checked on its own. The worktree content sweep (#8026) uses it to
 * keep `.git` and owner markers until Git removes the shell.
 */
export function removeRunOrPoolTree(targetPath, projectRoot, options, operation) {
  const { detachReparsePoints, allowedRoot, ...deleteOptions } = options || {};
  if (detachReparsePoints) {
    targetPath = containedDeleteTarget(targetPath, allowedRoot);
    try {
      if (lstatSync(targetPath).isSymbolicLink()) { detachLink(targetPath); return true; }
    } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    assertNotCanonicalTree(targetPath, projectRoot, { operation });
    const scan = scanReparsePointsSync(targetPath);
    if (!scan.ok) throw new Error(`reparse scan refused deletion: ${scan.error}`);
    for (const point of scan.points.sort((a, b) => b.depth - a.depth)) detachLink(point.path);
  }
  const resolvedPath = assertNotCanonicalTree(targetPath, projectRoot, { operation });
  if (resolvedPath == null) return false;
  const { keepEntries, keepPaths, ...rmOptions } = deleteOptions;
  if (Array.isArray(keepPaths)) {
    const tracked = new Set(keepPaths.map(value => String(value).replaceAll('\\', '/')));
    for (const path of tracked) {
      if (!path || path.startsWith('/') || path.split('/').some(part => !part || part === '.' || part === '..')) {
        throw new Error('tracked-path preservation refused an invalid relative path');
      }
    }
    const removeExceptTracked = path => {
      const rel = relative(targetPath, path).replaceAll('\\', '/');
      const exact = tracked.has(rel);
      const hasTrackedChild = [...tracked].some(entry => entry.startsWith(`${rel}/`));
      if (exact) return;
      const stat = lstatSync(path);
      if (!stat.isDirectory() || stat.isSymbolicLink() || !hasTrackedChild) {
        if (assertNotCanonicalTree(path, projectRoot, { operation }) != null) rmSync(path, rmOptions);
        return;
      }
      for (const name of readdirSync(path)) removeExceptTracked(join(path, name));
    };
    for (const name of readdirSync(targetPath)) removeExceptTracked(join(targetPath, name));
    return true;
  }
  if (!Array.isArray(keepEntries)) {
    rmSync(targetPath, rmOptions);
    return true;
  }
  const keep = new Set(keepEntries.map(String));
  for (const name of readdirSync(targetPath)) {
    if (keep.has(name)) continue;
    const child = join(targetPath, name);
    if (assertNotCanonicalTree(child, projectRoot, { operation }) != null) rmSync(child, rmOptions);
  }
  return true;
}

export const RUN_OR_POOL_TREE_REMOVE_RESULT_MARKER = 'ORBIT_RUN_OR_POOL_TREE_REMOVE=';
const TREE_REMOVE_HELPER_PATH = fileURLToPath(new URL('./worktree-tree-remove-helper.js', import.meta.url));
// The helper script may live inside app.asar (still loadable through the
// patched fs) but its directory can never be a spawn cwd.
const TREE_REMOVE_HELPER_CWD = spawnableDirectory(dirname(TREE_REMOVE_HELPER_PATH));
// The same budget the dependency-tree fingerprint already gives one walk of
// this exact tree (src/worktree-run-isolation.js). The delete it replaces held
// Orbit's main thread 15.7 s (freeze capture 2026-10-01T21-17-43) and 19.9 s
// (launch-stage "event-loop hold 19937ms", 19:13Z) for a ~687-package orbit
// node_modules, so this is >6x the slowest measured removal.
const TREE_REMOVE_HELPER_TIMEOUT_MS = 120_000;

function treeRemoveHelperFailure(result) {
  const detail = result?.error?.message || String(result?.stderr || '').trim() || `exit ${result?.status}`;
  return new Error(`run/pool tree removal helper failed: ${detail}`);
}

function parseTreeRemoveHelperResult(result) {
  if (result?.error) throw treeRemoveHelperFailure(result);
  const line = String(result?.stdout || '').split(/\r?\n/)
    .find(value => value.startsWith(RUN_OR_POOL_TREE_REMOVE_RESULT_MARKER));
  if (!line) throw treeRemoveHelperFailure(result);
  let envelope;
  try {
    envelope = JSON.parse(line.slice(RUN_OR_POOL_TREE_REMOVE_RESULT_MARKER.length));
  } catch {
    throw new Error('run/pool tree removal helper emitted invalid JSON');
  }
  if (envelope?.ok === true) {
    if (result?.status !== 0) throw treeRemoveHelperFailure(result);
    return envelope.removed === true;
  }
  const reported = envelope?.error || {};
  const error = new Error(reported.message || 'run/pool tree removal helper failed');
  // A refusal raised at the helper's own containment check keeps the exact
  // identity the in-process guard produces, so callers that special-case it
  // (linked-dependency cleanup rethrows it) still recognize it.
  for (const key of ['code', 'attemptedPath', 'resolvedPath', 'canonicalDependencyRoot', 'reason', 'quarantineRecord', 'quarantineError']) {
    if (reported[key] !== undefined) error[key] = reported[key];
  }
  throw error;
}

/**
 * removeRunOrPoolTree for callers on Orbit's server thread.
 *
 * A pool slot's node_modules is ~687 packages including an Electron.app; the
 * synchronous recursive delete held the event loop for 15-20 s and starved
 * concurrent launches into stage timeouts. The delete itself must run with
 * Electron's asar shim off (a `.asar` FILE otherwise reports as a directory,
 * see no-asar-fs.js), and process.noAsar is process-global, so it cannot be an
 * awaited fs.promises.rm inside withoutAsar on this thread. It runs instead in
 * a short-lived helper process started by the existing scan executor worker —
 * the same off-thread route the fingerprint walk of the same tree takes — and
 * the helper performs the unchanged synchronous removeRunOrPoolTree inside
 * withoutAsar, where the flag cannot leak to unrelated work.
 *
 * Containment is checked twice: here before anything is submitted (so a
 * refusal never starts a helper and is recorded exactly once), and again by the
 * helper at the moment of deletion.
 */
export async function removeRunOrPoolTreeAsync(targetPath, projectRoot, options, operation, {
  runTask = null,
} = {}) {
  // A confined link is detached, never recursively removed or traversed.
  const effectiveTarget = options?.detachReparsePoints
    ? containedDeleteTarget(targetPath, options.allowedRoot) : targetPath;
  let isLink = false;
  try { isLink = options?.detachReparsePoints && lstatSync(effectiveTarget).isSymbolicLink(); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const resolvedPath = isLink ? effectiveTarget : assertNotCanonicalTree(effectiveTarget, projectRoot, { operation });
  if (resolvedPath == null) return false;
  const submit = runTask || (await import('./scan-executor.js')).runScanTaskInWorker;
  const result = await submit('run-or-pool-tree-remove', {
    execPath: process.execPath,
    helperPath: TREE_REMOVE_HELPER_PATH,
    helperDirectory: TREE_REMOVE_HELPER_CWD,
    targetPath: resolve(String(targetPath)),
    projectRoot: resolve(String(projectRoot)),
    operation: String(operation),
    options: options || {},
    timeoutMs: TREE_REMOVE_HELPER_TIMEOUT_MS,
  });
  return parseTreeRemoveHelperResult(result);
}
