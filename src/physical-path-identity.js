import { realpathSync, promises as fs } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';

// Git can report a drive-letter mount while Orbit stores the junction path.
// Resolve the nearest existing ancestor so paths for files that have not been
// created yet retain the same physical identity as their parent directory.
export function physicalPath(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  let current = resolve(value);
  const missing = [];
  for (;;) {
    try {
      return resolve(realpathSync.native(current), ...missing);
    } catch (error) {
      if (error?.code !== 'ENOENT') return null;
      const parent = dirname(current);
      if (parent === current) return null;
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

export function physicalPathKey(value) {
  const path = physicalPath(value);
  return pathKey(path);
}

function pathKey(path) {
  if (!path) return null;
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

// One inspection owns one cache, including failed paths and missing ancestors.
// Cache promises too: overlapping lookups never issue duplicate filesystem work.
export function createPhysicalPathCache({ realpath = path => fs.realpath(path) } = {}) {
  const paths = new Map();
  const keys = new Map();
  const path = value => {
    if (typeof value !== 'string' || !value.trim()) return Promise.resolve(null);
    const absolute = resolve(value);
    if (!paths.has(absolute)) paths.set(absolute, (async () => {
      try { return resolve(await realpath(absolute)); }
      catch (error) {
        const parent = dirname(absolute);
        if (error?.code !== 'ENOENT' || parent === absolute) return null;
        const ancestor = await path(parent);
        return ancestor ? resolve(ancestor, basename(absolute)) : null;
      }
    })());
    return paths.get(absolute);
  };
  const key = value => {
    if (!keys.has(value)) keys.set(value, path(value).then(pathKey));
    return keys.get(value);
  };
  const relativePath = async (parent, child) => {
    const [root, target] = await Promise.all([path(parent), path(child)]);
    if (!root || !target) return null;
    const relation = relative(root, target);
    return relation === '..' || relation.startsWith(`..${sep}`) || isAbsolute(relation) ? null : relation;
  };
  return { path, key, relative: relativePath };
}

export function samePhysicalPath(left, right) {
  const a = physicalPathKey(left);
  return a !== null && a === physicalPathKey(right);
}

// Returns null for an unrelated path, or the relative path ('' for the root).
export function physicalRelativePath(parent, child) {
  const root = physicalPath(parent);
  const target = physicalPath(child);
  if (!root || !target) return null;
  const relation = relative(root, target);
  if (relation === '..' || relation.startsWith(`..${sep}`) || isAbsolute(relation)) return null;
  return relation;
}
