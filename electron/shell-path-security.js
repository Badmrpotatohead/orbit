import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';

function isContained(root, candidate) {
  const rel = relative(root, candidate);
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

export async function resolveProjectTrashTarget(projectRoot, relativePath) {
  if (typeof projectRoot !== 'string' || !projectRoot || typeof relativePath !== 'string'
      || !relativePath || relativePath.includes('\0') || isAbsolute(relativePath)) {
    throw Object.assign(new Error('Choose a file inside a registered project.'), { code: 'INVALID_TRASH_PATH' });
  }
  const canonicalRoot = await realpath(projectRoot);
  const lexicalTarget = resolve(canonicalRoot, relativePath);
  if (!isContained(canonicalRoot, lexicalTarget)) {
    throw Object.assign(new Error('The file is outside the registered project.'), { code: 'TRASH_PATH_ESCAPE' });
  }

  // Resolve the parent so a renderer cannot route deletion through a directory
  // symlink. Keep the final component unresolved so deleting a symlink inside
  // the project trashes the link itself, not its target.
  const canonicalParent = await realpath(dirname(lexicalTarget));
  const target = resolve(canonicalParent, basename(lexicalTarget));
  if (!isContained(canonicalRoot, target)) {
    throw Object.assign(new Error('The file is outside the registered project.'), { code: 'TRASH_PATH_ESCAPE' });
  }
  await lstat(target);
  return target;
}
