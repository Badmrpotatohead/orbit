import { existsSync, readFileSync, realpathSync, statSync, promises as fs } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export async function projectRepositoryBoundaryAsync(projectPath, identity) {
  const projectRoot = await identity.path(projectPath);
  if (!projectRoot) throw new Error('Project root is unreadable.');
  let repositoryRoot = projectRoot;
  for (;;) {
    try { await fs.access(join(repositoryRoot, '.git')); break; }
    catch { const parent = dirname(repositoryRoot); if (parent === repositoryRoot) return null; repositoryRoot = parent; }
  }
  const marker = join(repositoryRoot, '.git');
  const pointer = (await fs.stat(marker)).isFile()
    ? /^gitdir:\s*(.+)$/im.exec(await fs.readFile(marker, 'utf8'))?.[1]?.trim() : null;
  const gitDir = await identity.path(pointer ? resolve(repositoryRoot, pointer) : marker);
  let commonDir = gitDir;
  try { commonDir = await identity.path(resolve(gitDir, (await fs.readFile(join(gitDir, 'commondir'), 'utf8')).trim())); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  return { repositoryRoot, commonDir, gitDir, projectRoot,
    projectRelativePath: relative(repositoryRoot, projectRoot).split(sep).join('/') };
}

export function projectRepositoryBoundary(projectPath) {
  const projectRoot = realpathSync.native(projectPath);
  let repositoryRoot = projectRoot;
  while (!existsSync(join(repositoryRoot, '.git'))) {
    const parent = dirname(repositoryRoot);
    if (parent === repositoryRoot) return null;
    repositoryRoot = parent;
  }
  const marker = join(repositoryRoot, '.git');
  const pointer = statSync(marker).isFile()
    ? /^gitdir:\s*(.+)$/im.exec(readFileSync(marker, 'utf8'))?.[1]?.trim() : null;
  const gitDir = realpathSync.native(pointer ? resolve(repositoryRoot, pointer) : marker);
  const commonMarker = join(gitDir, 'commondir');
  const commonDir = existsSync(commonMarker)
    ? realpathSync.native(resolve(gitDir, readFileSync(commonMarker, 'utf8').trim())) : gitDir;
  return { repositoryRoot, commonDir, gitDir, projectRoot,
    projectRelativePath: relative(repositoryRoot, projectRoot).split(sep).join('/') };
}

export function projectPathInWorktree(worktreePath, authority) {
  const subpath = String(authority?.projectRelativePath || '');
  if (isAbsolute(subpath) || subpath.split(/[\\/]/).includes('..')) throw new Error('Invalid registered project subpath');
  return resolve(worktreePath, subpath);
}

/** Only explicit action lines in the approved prompt extend project scope. */
export function resolveNestedProjectScope(authority, content = '') {
  const project = authority?.projectRelativePath || '';
  if (!project) return { allowedRepositoryPaths: [''], externalReadPaths: [], externalWritePaths: [] };
  const allowed = new Set([project]);
  const externalReadPaths = new Set();
  const externalWritePaths = new Set();
  const parentName = basename(authority.repositoryRoot).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const namedParent = new RegExp('(^|[^a-z0-9_.-])' + parentName + '($|[^a-z0-9_.-])', 'i');
  for (const line of String(content).split(/\r?\n/)) {
    if (/\b(do not|don't|never|must not|cannot|without|not authorized)\b/i.test(line)) continue;
    const instruction = line.replace(/^.*?Prompt\s*#\S+\s*[—–-]\s*/i, '').replace(/^\s*#+\s*/, '');
    if (!/^\s*(?:[-*]|\d+[.)])?\s*(?:(?:you may|you must|please)\s+)?(inspect|read|review|reconcile|integrate|merge|edit|modify|update|repair)\b/i.test(instruction)) continue;
    const writable = /\b(reconcile|integrate|merge|edit|modify|update|repair)\b/i.test(line);
    // A named parent repository/branch reconciliation authorizes that repository,
    // not every nested run. Plain background mentions do not qualify.
    if (namedParent.test(line)
      && /\b(repository|repo|branches)\b/i.test(line)) {
      if (writable) allowed.add('');
      externalReadPaths.add(authority.repositoryRoot);
    }
    for (const match of line.matchAll(/`([^`]+)`|"([^"]+)"/g)) {
      const named = match[1] || match[2];
      if (!isAbsolute(named) && !named.startsWith('../') && !named.includes('/')) continue;
      const absolute = resolve(authority.projectRoot, named);
      const rel = relative(authority.repositoryRoot, absolute);
      if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`)) {
        const path = rel.split(sep).join('/');
        if (writable && !path.split('/').includes('.git')) allowed.add(path);
        if (existsSync(absolute) && statSync(absolute).isDirectory()) externalReadPaths.add(realpathSync.native(absolute));
      } else if (existsSync(absolute) && statSync(absolute).isDirectory()) {
        externalReadPaths.add(realpathSync.native(absolute));
        if (writable) externalWritePaths.add(realpathSync.native(absolute));
      }
    }
  }
  return { allowedRepositoryPaths: [...allowed], externalReadPaths: [...externalReadPaths], externalWritePaths: [...externalWritePaths] };
}

export function repositoryPathAllowed(path, ownership) {
  if (!ownership?.projectRelativePath) return true;
  const normalized = String(path).replaceAll('\\', '/');
  if (normalized.split('/').some(part => part === '..' || part === '.git') || isAbsolute(normalized)) return false;
  return (ownership.allowedRepositoryPaths || [ownership.projectRelativePath])
    .some(root => root === '' || normalized === root || normalized.startsWith(`${root}/`));
}
