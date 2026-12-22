import { isAbsolute, relative, resolve } from 'node:path';

const registeredBuildSources = new Map();
const emittedWriteAttempts = new Set();

function normalizePath(value, platform = process.platform) {
  const normalized = resolve(String(value || '')).replace(/\\/g, '/').replace(/\/+$/, '');
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function pathIsInside(child, parent) {
  const rel = relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function isIsolatedOrbitPath(root, target) {
  const rel = relative(root, target).replace(/\\/g, '/');
  return rel === '.worktrees'
    || rel.startsWith('.worktrees/')
    || rel === '.orbit/tmp'
    || rel.startsWith('.orbit/tmp/');
}

export function registerBuildSourceCheckout(projectRoot, { source = 'release-config' } = {}) {
  const absolute = resolve(String(projectRoot || '').trim());
  if (!String(projectRoot || '').trim()) throw new Error('A build-source checkout path is required.');
  const key = normalizePath(absolute);
  registeredBuildSources.set(key, { path: absolute, source: String(source || 'release-config') });
  return registeredBuildSources.get(key);
}

export function unregisterBuildSourceCheckout(projectRoot) {
  return registeredBuildSources.delete(normalizePath(projectRoot));
}

export function buildSourceCheckoutForPath(filePath) {
  const absolute = resolve(String(filePath || ''));
  const matches = [...registeredBuildSources.values()]
    .filter(entry => pathIsInside(absolute, entry.path) && !isIsolatedOrbitPath(entry.path, absolute))
    .sort((a, b) => b.path.length - a.path.length);
  return matches[0] || null;
}

export function isBuildSourceCheckout(projectRoot) {
  return registeredBuildSources.has(normalizePath(projectRoot));
}

export function assertBuildSourceWriteAllowed(filePath, {
  writer = 'unknown',
  explicitUserSourceOperation = false,
  log = console.error,
} = {}) {
  const buildSource = buildSourceCheckoutForPath(filePath);
  if (!buildSource || explicitUserSourceOperation) return { allowed: true, buildSource };

  const absolute = resolve(String(filePath || ''));
  const safeWriter = String(writer || 'unknown').replace(/[\r\n\t]/g, ' ').slice(0, 160);
  const key = `${normalizePath(absolute)}\0${safeWriter}`;
  if (!emittedWriteAttempts.has(key)) {
    emittedWriteAttempts.add(key);
    try {
      log(`[build-source-immutability] prohibited-write writer=${safeWriter} path=${absolute}`);
    } catch {
      /* Observability must never conceal the enforcement result. */
    }
  }
  const error = new Error(`Orbit writer ${safeWriter} may not modify build-source checkout path ${absolute}.`);
  error.code = 'ERR_BUILD_SOURCE_CHECKOUT_IMMUTABLE';
  error.writer = safeWriter;
  error.path = absolute;
  error.buildSource = buildSource.path;
  throw error;
}

export const __buildSourceImmutabilityInternals = {
  normalizePath,
  isIsolatedOrbitPath,
  resetForTests() {
    registeredBuildSources.clear();
    emittedWriteAttempts.clear();
  },
  registrations() {
    return [...registeredBuildSources.values()].map(entry => ({ ...entry }));
  },
};
