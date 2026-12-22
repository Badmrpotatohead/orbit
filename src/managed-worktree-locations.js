// Location is a repository-local registration, not a global data-dir allowlist.
// Lifecycle rows, owner markers and Git registration remain the ownership authority.
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, promises as fs } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { projectRepositoryBoundary } from './project-repository-boundary.js';
import { physicalPath, physicalPathKey, physicalRelativePath } from './physical-path-identity.js';

const digest = value => createHash('sha256').update(value).digest('hex').slice(0, 24);
const readJson = path => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
const setupBlocker = message => Object.assign(new Error(message), { code: 'EXTERNAL_WORKTREE_SETUP_BLOCKED' });

function locationContext(projectRoot) {
  const boundary = projectRepositoryBoundary(projectRoot);
  if (!boundary) throw new Error('Orbit needs a Git repository before it can set up external working copies.');
  // Nested Git fixtures and monorepo subprojects must also escape outer repos.
  let containingRoot = boundary.repositoryRoot;
  for (let parent = dirname(containingRoot); ; parent = dirname(parent)) {
    if (existsSync(join(parent, '.git'))) containingRoot = parent;
    if (dirname(parent) === parent) break;
  }
  const directory = join(boundary.commonDir, 'orbit-worktree-locations');
  const file = join(directory, `${digest(boundary.projectRelativePath)}.json`);
  return { ...boundary, containingRoot, directory, file };
}

function outsideRepository(root, context) {
  return Boolean(physicalPath(root) && physicalPath(context.containingRoot))
    && physicalRelativePath(context.containingRoot, root) === null
    && physicalRelativePath(root, context.containingRoot) === null;
}

function registeredLocation(context) {
  const record = readJson(context.file);
  if (!record?.root || !record.projectId || !record.repositoryId) return null;
  const marker = readJson(join(record.root, '.orbit-managed-root.json'));
  if (marker?.projectId !== (record.locationIdentity || record.projectId) || marker?.repositoryId !== record.repositoryId
      || !outsideRepository(record.root, context)) return null;
  return record;
}

function stableRepositoryId(context) {
  const path = join(context.directory, 'repository-id');
  try { writeFileSync(path, randomUUID(), { flag: 'wx' }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  const id = readFileSync(path, 'utf8').trim();
  if (!/^[a-f0-9-]{36}$/i.test(id)) throw new Error('Orbit working-copy repository identity is unreadable.');
  return id;
}

/** Explicit registration/provisioning operation; readers below never create roots. */
export function registerManagedWorktreeLocation(projectRoot, { projectId = null, externalRoot = null } = {}) {
  const context = locationContext(projectRoot);
  const current = registeredLocation(context);
  if (!current && existsSync(context.file)) {
    throw setupBlocker(`Orbit cannot read its registered working-copy location. The registration is preserved at ${context.file}. Restore access to that external folder before retrying.`);
  }
  if (current && (!projectId || current.projectId === projectId) && !externalRoot) return current;
  if (current && externalRoot && (!projectId || current.projectId === projectId)) {
    const requested = join(resolve(externalRoot), current.repositoryId, digest(current.locationIdentity || current.projectId));
    if (!outsideRepository(requested, context)) {
      throw setupBlocker('Orbit needs a working-copy folder outside your Git repository. The existing external registration has been preserved.');
    }
    if (physicalPathKey(requested) === physicalPathKey(current.root)) return current;
    throw setupBlocker(`Orbit already registered working copies at ${current.root}. Keep using that folder; changing the registration would leave existing copies behind.`);
  }
  // A path-only recovery/cleanup reader can establish the local identity before
  // the first configured launch. Binding its first stable registration must not
  // strand those copies or mistake existing legacy slots for a retired project.
  if (current?.projectId.startsWith('local-') && projectId && !externalRoot) {
    const bound = { ...current, projectId, legacyProjectId: projectId, locationIdentity: current.projectId };
    const temporary = `${context.file}.${randomUUID()}.tmp`;
    writeFileSync(temporary, JSON.stringify(bound));
    renameSync(temporary, context.file);
    return bound;
  }
  mkdirSync(context.directory, { recursive: true });
  const repositoryId = stableRepositoryId(context);
  const identity = projectId || current?.projectId || `local-${randomUUID()}`;
  const candidates = externalRoot ? [resolve(externalRoot)] : [
    join(dirname(context.containingRoot), '.orbit-worktrees'),
    join(homedir(), '.orbit', 'working-copies'),
  ];
  const failures = [];
  for (const base of candidates) {
    const root = join(base, repositoryId, digest(identity));
    try {
      if (!outsideRepository(root, context)) throw new Error('the location is inside the containing repository');
      mkdirSync(root, { recursive: true });
      // Check again after creation: a pre-existing junction must not redirect us.
      if (!outsideRepository(root, context)) throw new Error('the location resolves inside the containing repository');
      const markerPath = join(root, '.orbit-managed-root.json');
      const marker = { repositoryId, projectId: identity };
      try { writeFileSync(markerPath, JSON.stringify(marker), { flag: 'wx' }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      const actual = readJson(markerPath);
      if (actual?.repositoryId !== repositoryId || actual?.projectId !== identity) throw new Error('the location belongs to another registration');
      const record = { ...marker, root: physicalPath(root), projectRelativePath: context.projectRelativePath,
        legacyProjectId: current?.legacyProjectId || current?.projectId || identity };
      // Publish only a completely established location. A racing constructor uses
      // the winner's registration instead of inventing another local identity.
      if (!current && !projectId && !externalRoot) {
        try { writeFileSync(context.file, JSON.stringify(record), { flag: 'wx' }); }
        catch (error) { if (error.code !== 'EEXIST') throw error; }
        const winner = registeredLocation(context);
        if (!winner) throw new Error('the location registration is unreadable');
        return winner;
      }
      const temporary = `${context.file}.${randomUUID()}.tmp`;
      writeFileSync(temporary, JSON.stringify(record));
      renameSync(temporary, context.file);
      return record;
    } catch (error) { failures.push(`${base}: ${error.message}`); }
  }
  const error = new Error(`Orbit could not set up a working-copy folder outside your Git repository. Make one of these external folders writable, or configure another external location, then retry. ${failures.join('; ')}`);
  error.code = 'EXTERNAL_WORKTREE_SETUP_BLOCKED';
  throw error;
}

export function managedWorktreeRoot(projectRoot) {
  return registerManagedWorktreeLocation(projectRoot).root;
}

/** Read-only list of bases that can contain this repository's managed roots. */
export function managedWorktreeBaseDirectories(projectRoot) {
  const context = locationContext(projectRoot);
  const record = registeredLocation(context);
  const bases = [
    record?.root ? dirname(dirname(record.root)) : null,
    join(dirname(context.containingRoot), '.orbit-worktrees'),
    join(homedir(), '.orbit', 'working-copies'),
  ].filter(Boolean).map(path => resolve(path));
  return [...new Map(bases.map(path => [physicalPathKey(path) || path.toLowerCase(), path])).values()];
}

export function assertExternalWorktreeCreation(projectRoot, worktreePath) {
  const context = locationContext(projectRoot);
  const record = registeredLocation(context);
  if (!record || !outsideRepository(worktreePath, context)
      || physicalRelativePath(record.root, worktreePath) === null
      || !managedWorktreeKind(projectRoot, worktreePath)) {
    const error = new Error(`Orbit cannot create a working copy at ${worktreePath}. Set up a registered external working-copy folder outside the containing Git repository and retry.`);
    error.code = 'EXTERNAL_WORKTREE_SETUP_BLOCKED';
    throw error;
  }
}

export function managedWorktreeMigrationFile(projectRoot, slotId) {
  const context = locationContext(projectRoot);
  mkdirSync(context.directory, { recursive: true });
  return join(context.directory, `${digest(context.projectRelativePath)}-slot-${Number(slotId)}-move.json`);
}

export function managedWorktreeRoots(projectRoot) {
  const roots = [join(resolve(projectRoot), '.worktrees')];
  try {
    const record = registeredLocation(locationContext(projectRoot));
    if (record) {
      if (record.legacyProjectId && record.legacyProjectId !== record.projectId) roots.length = 0;
      roots.unshift(record.root);
    }
  } catch { /* Legacy readers must work while repository setup is unavailable. */ }
  return roots;
}

// Inspection reads the registration once, using its pass-local async identity.
export async function managedWorktreeRootsAsync(projectRoot, boundary, identity) {
  const roots = [join(resolve(projectRoot), '.worktrees')];
  try {
    if (!boundary) return roots;
    let containingRoot = boundary.repositoryRoot;
    for (let parent = dirname(containingRoot); ; parent = dirname(parent)) {
      try { await fs.access(join(parent, '.git')); containingRoot = parent; } catch { /* absent ancestor */ }
      if (dirname(parent) === parent) break;
    }
    const file = join(boundary.commonDir, 'orbit-worktree-locations', `${digest(boundary.projectRelativePath)}.json`);
    const record = JSON.parse(await fs.readFile(file, 'utf8'));
    if (!record?.root || !record.projectId || !record.repositoryId) return roots;
    const marker = JSON.parse(await fs.readFile(join(record.root, '.orbit-managed-root.json'), 'utf8'));
    if (marker?.projectId !== (record.locationIdentity || record.projectId) || marker?.repositoryId !== record.repositoryId
        || !await identity.path(record.root) || !await identity.path(containingRoot)
        || await identity.relative(containingRoot, record.root) !== null
        || await identity.relative(record.root, containingRoot) !== null) return roots;
    if (record.legacyProjectId && record.legacyProjectId !== record.projectId) roots.length = 0;
    roots.unshift(record.root);
  } catch { /* Same legacy fallback as the synchronous reader. */ }
  return roots;
}

/** Exact family/leaf recognition, including retained legacy copies. */
export function managedWorktreeKind(projectRoot, candidate) {
  if (!projectRoot || !candidate) return null;
  for (const root of managedWorktreeRoots(projectRoot)) {
    const rel = physicalRelativePath(root, candidate)?.replaceAll('\\', '/');
    const kind = managedWorktreeKindFromRelativePath(rel);
    if (kind) return kind;
  }
  return null;
}

export function managedWorktreeKindFromRelativePath(rel) {
  if (/^run-q[1-9]\d*$/.test(rel || '')) return 'run';
  if (/^dependency-pool\/slot-[1-9]\d*$/.test(rel || '')) return 'pool';
  if (/^sessions\/[^/]+$/.test(rel || '')) return 'session';
  return rel === 'integration' ? 'integration' : null;
}

export function isManagedProjectWorktreeCwd(projectRoot, candidate) {
  if (managedWorktreeKind(projectRoot, candidate)) return true;
  try {
    const boundary = projectRepositoryBoundary(projectRoot);
    if (!boundary?.projectRelativePath) return false;
    let tree = resolve(candidate);
    for (const _ of boundary.projectRelativePath.split('/')) tree = dirname(tree);
    return physicalPathKey(join(tree, boundary.projectRelativePath)) === physicalPathKey(candidate)
      && Boolean(managedWorktreeKind(projectRoot, tree));
  } catch { return false; }
}
