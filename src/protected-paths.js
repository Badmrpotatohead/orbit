import { resolve } from 'node:path';

const PROTECTED_ROOT_FILES = new Set(['package.json', 'package-lock.json']);

// Protect Orbit UI source files and a single manually-curated user doc from
// drive-by writes by generic surfaces during unrelated prompts.
// `context/roadmap.md` is a deliberate exception here because it has had
// recurring unintended appends and is maintained manually by the user.
const ORBIT_PROTECTED_SOURCE_PATTERNS = [
  'src/dashboard.html',
  'src/dashboard.css',
  'src/modules/',
  'context/roadmap.md',
];

function normalizePath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function isUnderPath(childPath, parentPath) {
  return childPath === parentPath || childPath.startsWith(`${parentPath}/`);
}

function matchesProtectedSourcePattern(relativePath, pattern) {
  const normalizedPattern = normalizePath(pattern);
  if (!normalizedPattern) return false;

  return relativePath === normalizedPattern || relativePath.startsWith(`${normalizedPattern}/`);
}

export function isProtectedSourcePath(absolutePath, projectRoot) {
  if (!absolutePath || !projectRoot) return false;

  const normalizedPath = normalizePath(resolve(absolutePath));
  const normalizedRoot = normalizePath(resolve(projectRoot));
  if (!isUnderPath(normalizedPath, normalizedRoot)) return false;

  const relativePath = normalizedPath.slice(normalizedRoot.length).replace(/^\/+/, '');
  if (!relativePath) return false;
  if (ORBIT_PROTECTED_SOURCE_PATTERNS.some((pattern) => matchesProtectedSourcePattern(relativePath, pattern))) {
    return true;
  }
  return PROTECTED_ROOT_FILES.has(relativePath);
}

/**
 * Backward-compatible Orbit-only wrapper for older call sites.
 */
export function isOrbitProtectedSource(projectSlug, resolvedPath) {
  if (projectSlug !== 'orbit' || !resolvedPath) return false;

  const normalized = String(resolvedPath).replace(/\\/g, '/');
  const lower = normalized.toLowerCase();
  const orbitIdx = lower.lastIndexOf('/orbit/');
  if (orbitIdx === -1) return false;

  const projectRoot = normalized.slice(0, orbitIdx + '/orbit'.length);
  return isProtectedSourcePath(resolvedPath, projectRoot);
}
