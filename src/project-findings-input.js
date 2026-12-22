import { posix, win32 } from 'node:path';

function absoluteEvidencePath(value) {
  const path = String(value || '').trim().replace(/^c:[\\/]sivants projects(?=[\\/]|$)/i, 'D:');
  if (win32.isAbsolute(path)) return { path: win32.resolve(path), flavor: win32 };
  if (posix.isAbsolute(path)) return { path: posix.resolve(path), flavor: posix };
  return null;
}

function evidencePathBelongsToRoot(evidencePath, root) {
  const absoluteRoot = absoluteEvidencePath(root);
  if (!absoluteRoot || absoluteRoot.flavor !== evidencePath.flavor) return false;
  const relative = evidencePath.flavor.relative(absoluteRoot.path, evidencePath.path);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${evidencePath.flavor.sep}`)
    && !evidencePath.flavor.isAbsolute(relative));
}

export function wrongProjectEvidence(finding, project, projectRoot, getProjects) {
  const paths = finding.evidence.map(item => item.path).filter(Boolean);
  if (!paths.length) return null;
  const absolute = paths.map(absoluteEvidencePath);
  if (absolute.some(path => !path || evidencePathBelongsToRoot(path, projectRoot))) return null;
  const owner = Object.entries(getProjects() || {}).find(([slug, entry]) => slug !== project
    && absolute.every(path => evidencePathBelongsToRoot(path, entry?.path)))?.[0] || null;
  return {
    code: 'wrong_project',
    error: owner
      ? `Evidence belongs to project '${owner}', not '${project}'. File the finding under '${owner}'.`
      : `All absolute evidence paths are outside project '${project}'.`,
    ...(owner ? { owner_project: owner } : {}),
  };
}
