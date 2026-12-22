import { managedWorktreeRoots } from './managed-worktree-locations.js';
import {
  lstatSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs';
import { join, posix, resolve, win32 } from 'node:path';

export const CANONICAL_ROOT_LINK_REFUSAL_CODE = 'ORBIT_CANONICAL_ROOT_LINK_REFUSED';
export const CANONICAL_ROOT_LINK_INSPECTION_CODE = 'ORBIT_CANONICAL_ROOT_LINK_INSPECTION_FAILED';

// There is no legitimate need for a shorter alias into an agent's own slot.
// Queued agents already receive the absolute active path in the generated
// ACTIVE PROJECT/PATH context and ORBIT_PROJECT_ROOT. Keep the alternative in
// the error itself so a refusal teaches the next agent what to use.
export const CANONICAL_ROOT_LINK_ALTERNATIVE =
  'Use the absolute active worktree path from Orbit\'s ACTIVE PROJECT/PATH context (or ORBIT_PROJECT_ROOT); do not create a link.';

function comparablePath(value, platform = process.platform) {
  const pathApi = platform === 'win32' ? win32 : posix;
  const normalized = pathApi.resolve(String(value || '')).replace(/\\/g, '/').replace(/\/+$/, '');
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function samePath(left, right, platform = process.platform) {
  const pathApi = platform === 'win32' ? win32 : posix;
  const a = pathApi.resolve(String(left || '')).replace(/\\/g, '/').replace(/\/+$/, '');
  const b = pathApi.resolve(String(right || '')).replace(/\\/g, '/').replace(/\/+$/, '');
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isEqualToOrInside(candidate, root, platform = process.platform) {
  const value = comparablePath(candidate, platform);
  const base = comparablePath(root, platform);
  if (platform === 'win32') return value === base || value.startsWith(`${base}/`);
  return value === base || value.startsWith(`${base}/`);
}

function hasPathSegment(value, segment, platform = process.platform) {
  const needle = platform === 'win32' ? segment.toLowerCase() : segment;
  return comparablePath(value, platform).split('/').some(part => (platform === 'win32' ? part.toLowerCase() : part) === needle);
}

function defaultRealpath(value) {
  return realpathSync.native(value);
}

function fsFor(overrides = {}) {
  return {
    lstat: overrides.lstat || lstatSync,
    readdir: overrides.readdir || readdirSync,
    realpath: overrides.realpath || defaultRealpath,
    rmdir: overrides.rmdir || rmdirSync,
    unlink: overrides.unlink || unlinkSync,
  };
}

function missingPath(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR';
}

function readLstat(fs, path) {
  try {
    return fs.lstat(path);
  } catch (error) {
    if (missingPath(error)) return null;
    throw error;
  }
}

function directoryIdentity(info) {
  if (info == null || info.dev == null || info.ino == null) return null;
  return `${String(info.dev)}:${String(info.ino)}`;
}

function isDirectory(info) {
  return Boolean(info?.isDirectory?.());
}

function isSymbolicLink(info) {
  return Boolean(info?.isSymbolicLink?.());
}

function listDirectoryEntries(fs, directory) {
  try {
    return fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (missingPath(error)) return [];
    throw error;
  }
}

/**
 * Collect identities for worktree directories without traversing any link.
 * The direct worktree roots and dependency-pool slots are the only directory
 * identities a canonical-root hardlink can legitimately target. We never call
 * readdir on a symbolic/reparse point, so inspection cannot walk into a slot.
 */
function knownWorktreeDirectories(canonicalRoot, fs) {
  const worktreeRoots = managedWorktreeRoots(canonicalRoot);
  const identities = new Map();
  const add = (path, info) => {
    const identity = directoryIdentity(info);
    if (identity && !identities.has(identity)) identities.set(identity, path);
  };

  for (const worktreesRoot of worktreeRoots) {
    const worktreesInfo = readLstat(fs, worktreesRoot);
    if (!isDirectory(worktreesInfo) || isSymbolicLink(worktreesInfo)) continue;
    add(worktreesRoot, worktreesInfo);

    for (const entry of listDirectoryEntries(fs, worktreesRoot)) {
      if (!entry?.isDirectory?.() || entry.isSymbolicLink?.()) continue;
      const child = join(worktreesRoot, entry.name);
      const childInfo = readLstat(fs, child);
      if (!isDirectory(childInfo) || isSymbolicLink(childInfo)) continue;
      add(child, childInfo);
      if (entry.name.toLowerCase() !== 'dependency-pool') continue;
      for (const slot of listDirectoryEntries(fs, child)) {
        if (!slot?.isDirectory?.() || slot.isSymbolicLink?.()) continue;
        const slotPath = join(child, slot.name);
        const slotInfo = readLstat(fs, slotPath);
        if (isDirectory(slotInfo) && !isSymbolicLink(slotInfo)) add(slotPath, slotInfo);
      }
    }
  }
  return identities;
}

function targetPathForReparse(fs, linkPath) {
  try {
    return fs.realpath(linkPath);
  } catch (error) {
    if (missingPath(error)) return null;
    throw error;
  }
}

function unsafeTargetReason(targetPath, canonicalRoot, platform) {
  if (!targetPath) return 'unresolved-link-target';
  const worktreesRoot = join(canonicalRoot, '.worktrees');
  if (managedWorktreeRoots(canonicalRoot).some(root => isEqualToOrInside(targetPath, root, platform))
      || isEqualToOrInside(targetPath, worktreesRoot, platform)
      || hasPathSegment(targetPath, '.worktrees', platform)
      || hasPathSegment(targetPath, 'dependency-pool', platform)) {
    return 'target-inside-worktree-or-dependency-pool';
  }
  return null;
}

function describeReparseKind({ platform, targetInfo }) {
  if (platform === 'win32' && isDirectory(targetInfo)) {
    // Node exposes Windows junctions as symbolic links through lstat. The
    // explicit wording keeps the Windows mechanism visible in reports even
    // though Node does not expose the native reparse tag in Stats.
    return 'junction-or-directory-symlink';
  }
  return 'symlink';
}

function rootLinkRecord({ canonicalRoot, linkPath, info, fs, knownDirectories, platform }) {
  if (isSymbolicLink(info)) {
    const targetPath = targetPathForReparse(fs, linkPath);
    const targetInfo = targetPath ? readLstat(fs, targetPath) : null;
    const reason = unsafeTargetReason(targetPath, canonicalRoot, platform);
    if (!reason) return null;
    return Object.freeze({
      linkPath,
      targetPath,
      kind: describeReparseKind({ platform, targetInfo }),
      mechanism: platform === 'win32' ? 'Windows reparse point (symlink or junction)' : 'POSIX symlink',
      reason,
      removable: true,
    });
  }

  if (!isDirectory(info)) return null;
  const identity = directoryIdentity(info);
  const knownTarget = identity ? knownDirectories.get(identity) : null;
  // On Windows, ordinary directory hardlinks are not normal filesystem state;
  // nlink > 1 is therefore a conservative hardlinked-directory signal. On
  // POSIX, directory nlink counts include child directories, so only an inode
  // match with a known worktree directory is treated as a hardlink.
  const hardlinkedDirectory = platform === 'win32'
    ? Number(info.nlink) > 1
    : Boolean(knownTarget && !samePath(linkPath, knownTarget, platform));
  if (!hardlinkedDirectory) return null;
  const targetPath = knownTarget || null;
  const reason = targetPath
    ? unsafeTargetReason(targetPath, canonicalRoot, platform) || 'hardlinked-directory-target'
    : 'hardlinked-directory-target-unresolved';
  return Object.freeze({
    linkPath,
    targetPath,
    identity,
    kind: 'hardlinked-directory',
    mechanism: 'directory hardlink',
    reason,
    removable: true,
  });
}

function inspectRootLink({ canonicalRoot, fs, platform }) {
  const rootInfo = readLstat(fs, canonicalRoot);
  if (!rootInfo) return [];
  if (isSymbolicLink(rootInfo)) {
    const targetPath = targetPathForReparse(fs, canonicalRoot);
    const reason = unsafeTargetReason(targetPath, canonicalRoot, platform);
    return reason ? [Object.freeze({
      linkPath: canonicalRoot,
      targetPath,
      kind: describeReparseKind({ platform, targetInfo: targetPath ? readLstat(fs, targetPath) : null }),
      mechanism: platform === 'win32' ? 'Windows reparse point (symlink or junction)' : 'POSIX symlink',
      reason,
      removable: true,
      scope: 'project-root',
    })] : [];
  }
  if (!isDirectory(rootInfo)) return [];

  const knownDirectories = knownWorktreeDirectories(canonicalRoot, fs);
  return listDirectoryEntries(fs, canonicalRoot)
    .map(entry => {
      if (!entry?.name) return null;
      const linkPath = join(canonicalRoot, entry.name);
      return rootLinkRecord({
        canonicalRoot,
        linkPath,
        info: readLstat(fs, linkPath),
        fs,
        knownDirectories,
        platform,
      });
    })
    .filter(Boolean);
}

export function inspectCanonicalRootLinks(projectRoot, {
  fs: fsOverrides = {},
  platform = process.platform,
} = {}) {
  if (!String(projectRoot || '').trim()) throw new TypeError('inspectCanonicalRootLinks requires projectRoot');
  const canonicalRoot = resolve(String(projectRoot));
  const fs = fsFor(fsOverrides);
  try {
    const links = inspectRootLink({ canonicalRoot, fs, platform });
    return Object.freeze({
      projectRoot: canonicalRoot,
      worktreesRoot: join(canonicalRoot, '.worktrees'),
      links: Object.freeze(links),
      inspected: true,
      error: null,
    });
  } catch (error) {
    const detail = String(error?.message || error || 'filesystem inspection failed');
    return Object.freeze({
      projectRoot: canonicalRoot,
      worktreesRoot: join(canonicalRoot, '.worktrees'),
      links: Object.freeze([]),
      inspected: false,
      error: detail,
    });
  }
}

export function canonicalRootLinkRefusalMessage({
  projectRoot,
  linkPath,
  targetPath = null,
  kind = 'link',
  reason = 'target-inside-worktree-or-dependency-pool',
} = {}) {
  const target = targetPath || 'an unresolved target';
  const why = reason === 'unresolved-link-target'
    ? 'Orbit could not prove that its target is safe'
    : `it points into ${target}`;
  return `Refusing canonical project root ${projectRoot}: ${kind} ${linkPath} is unsafe because ${why}. Recursive operations from a canonical root can follow a link into a live agent worktree and destroy another run. ${CANONICAL_ROOT_LINK_ALTERNATIVE}`;
}

export function assertCanonicalRootLinksSafe(projectRoot, options = {}) {
  const inspection = inspectCanonicalRootLinks(projectRoot, options);
  if (!inspection.inspected) {
    const error = new Error(
      `Refusing canonical project root ${inspection.projectRoot}: Orbit could not inspect it for links (${inspection.error}). ${CANONICAL_ROOT_LINK_ALTERNATIVE}`,
    );
    error.code = CANONICAL_ROOT_LINK_INSPECTION_CODE;
    error.projectRoot = inspection.projectRoot;
    error.reason = 'inspection-failed';
    throw error;
  }
  const violation = inspection.links.find(link => link.reason === 'target-inside-worktree-or-dependency-pool'
    || link.kind === 'hardlinked-directory'
    || link.reason === 'unresolved-link-target');
  if (!violation) return inspection;
  const error = new Error(canonicalRootLinkRefusalMessage({
    projectRoot: inspection.projectRoot,
    linkPath: violation.linkPath,
    targetPath: violation.targetPath,
    kind: violation.kind,
    reason: violation.reason,
  }));
  error.code = CANONICAL_ROOT_LINK_REFUSAL_CODE;
  error.projectRoot = inspection.projectRoot;
  error.linkPath = violation.linkPath;
  error.targetPath = violation.targetPath;
  error.kind = violation.kind;
  error.reason = violation.reason;
  throw error;
}

function removeLinkEntry(link, {
  fs: fsOverrides = {},
  platform = process.platform,
} = {}) {
  const fs = fsFor(fsOverrides);
  const before = readLstat(fs, link.linkPath);
  if (!before) return { removed: true, method: 'already-absent', error: null };
  if (!isSymbolicLink(before) && link.kind !== 'hardlinked-directory') {
    return { removed: false, method: null, error: 'refusing to remove a path that is no longer a link' };
  }
  if (link.kind === 'hardlinked-directory' && link.identity
      && directoryIdentity(before) !== link.identity) {
    return { removed: false, method: null, error: 'refusing to remove a hardlinked directory whose identity changed' };
  }

  // These are deliberately non-recursive. rmdir removes a junction or an
  // empty directory entry; unlink removes a symlink/file entry. Neither call
  // follows the target, and this module never uses rmSync({ recursive: true }).
  const methods = platform === 'win32'
    ? [['rmdir', fs.rmdir], ['unlink', fs.unlink]]
    : [['unlink', fs.unlink], ['rmdir', fs.rmdir]];
  let lastError = null;
  for (const [method, remove] of methods) {
    try {
      remove(link.linkPath);
      if (!readLstat(fs, link.linkPath)) return { removed: true, method, error: null };
    } catch (error) {
      lastError = String(error?.message || error || 'link removal failed');
    }
  }
  return { removed: false, method: null, error: lastError || 'link remained after non-recursive removal' };
}

export function sweepCanonicalRootLinks({
  projects = {},
  projectFilter = null,
  remove = false,
  fs: fsOverrides = {},
  platform = process.platform,
  log = () => {},
} = {}) {
  const summary = {
    scannedProjects: 0,
    projectsWithLinks: 0,
    detected: [],
    removed: [],
    removalFailures: [],
    diagnostics: [],
  };
  for (const [slug, project] of Object.entries(projects || {})) {
    if (projectFilter && String(slug) !== String(projectFilter)) continue;
    const projectRoot = String(project?.path || '').trim();
    if (!projectRoot) continue;
    summary.scannedProjects += 1;
    const inspection = inspectCanonicalRootLinks(projectRoot, { fs: fsOverrides, platform });
    if (!inspection.inspected) {
      summary.diagnostics.push({ project: slug, projectRoot: inspection.projectRoot, error: inspection.error });
      log(`[canonical-root-links] ${slug}: inspection failed — ${inspection.error}`);
      continue;
    }
    if (inspection.links.length) summary.projectsWithLinks += 1;
    for (const link of inspection.links) {
      const found = { project: slug, projectRoot: inspection.projectRoot, ...link };
      summary.detected.push(found);
      log(`[canonical-root-links] ${slug}: found ${link.kind} ${link.linkPath} -> ${link.targetPath || '(unresolved)'}`);
      if (!remove) continue;
      const result = removeLinkEntry(link, { fs: fsOverrides, platform });
      if (result.removed) {
        summary.removed.push({ ...found, method: result.method });
        log(`[canonical-root-links] ${slug}: removed link entry ${link.linkPath} with non-recursive ${result.method}`);
      } else {
        summary.removalFailures.push({ ...found, error: result.error });
        log(`[canonical-root-links] ${slug}: REFUSED to remove ${link.linkPath} — ${result.error}`);
      }
    }
  }
  return summary;
}
