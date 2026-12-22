// ============================================================
// Orbit - Apollo path safety primitives (Phase 1c-a-1)
// ============================================================

import fs from 'node:fs';
import path from 'node:path';

function normalizeForScope(absPath) {
  const normalized = path.normalize(absPath).replace(/\\/g, '/');
  const root = path.parse(normalized).root.replace(/\\/g, '/');
  let result = normalized;

  while (result.length > root.length && result.endsWith('/')) {
    result = result.slice(0, -1);
  }

  return process.platform === 'win32' ? result.toLowerCase() : result;
}

function hasScopePrefix(candidatePath, scopePath) {
  const candidate = normalizeForScope(candidatePath);
  const scope = normalizeForScope(scopePath);
  return candidate === scope || candidate.startsWith(`${scope}/`);
}

/**
 * Checks whether a relative path stays within the project root after string
 * resolution, then after realpath resolution if the target already exists.
 *
 * This intentionally does not defend against TOCTOU symlink swaps between this
 * check and a downstream readFileSync call; Apollo runs locally in one process.
 *
 * @param {string} projectPath
 * @param {string} relativePath
 * @returns {{safe: boolean, resolvedAbsolutePath?: string, reason?: string}}
 */
export function isPathSafeStrict(projectPath, relativePath) {
  const stringAbs = path.resolve(projectPath, relativePath);

  if (!hasScopePrefix(stringAbs, projectPath)) {
    return { safe: false, reason: 'path escapes project root' };
  }

  if (!fs.existsSync(stringAbs)) {
    return { safe: true, resolvedAbsolutePath: stringAbs };
  }

  const realAbs = fs.realpathSync(stringAbs);
  const realProjectPath = fs.realpathSync(projectPath);

  if (!hasScopePrefix(realAbs, realProjectPath)) {
    return { safe: false, reason: 'symlink resolves outside project root' };
  }

  return { safe: true, resolvedAbsolutePath: realAbs };
}

