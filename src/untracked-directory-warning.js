import { createHash, createHmac, randomBytes } from 'node:crypto';
import { lstat, stat, readdir, realpath } from 'node:fs/promises';
import { resolve, relative, isAbsolute } from 'node:path';

// Operator-card policy only. Reuses projects[slug].settings in config.json.
export const DEFAULT_UNTRACKED_COMMIT_LIMIT = 250 * 1024 * 1024;
const confirmationKey = randomBytes(32);
export function normalizeWarningPath(path) {
  const value = String(path).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!value || isAbsolute(value) || /^[a-z]:/i.test(value) || value.split('/').some(p => p === '..' || p === '.' || !p)) throw new Error('Invalid directory path');
  return value;
}
export function isOrbitInternalPath(path) {
  return normalizeWarningPath(path).split('/').some(p => ['.orbit', '.orbit-artifacts'].includes(p.toLowerCase()));
}
export function warningSignature(paths) {
  return createHash('sha256').update(JSON.stringify([...new Set(paths.map(normalizeWarningPath))].sort())).digest('hex');
}
export function commitLimit(settings = {}) {
  return Number.isSafeInteger(settings.untrackedCommitLimitBytes) && settings.untrackedCommitLimitBytes > 0
    ? Math.min(DEFAULT_UNTRACKED_COMMIT_LIMIT, settings.untrackedCommitLimitBytes) : DEFAULT_UNTRACKED_COMMIT_LIMIT;
}
export function confirmationToken(project, annotations, limit) {
  return createHmac('sha256', confirmationKey).update(JSON.stringify({ project, limit, annotations })).digest('hex');
}
export async function annotateDirectories(root, paths, runGit) {
  const results = [];
  for (const input of [...new Set(paths.map(normalizeWarningPath))]) {
    const info = { path: input, bytes: 0, lfsBytes: 0, lfs: false, junction: false, orbitInternal: isOrbitInternalPath(input), errors: [] };
    const files = [];
    async function walk(full, ancestors) {
      try {
        const link = await lstat(full);
        if (link.isSymbolicLink()) info.junction = true;
        const actual = await realpath(full);
        const targetPath = relative(root, actual).replace(/\\/g, '/');
        if (targetPath && !targetPath.startsWith('../') && !isAbsolute(targetPath) && isOrbitInternalPath(targetPath)) info.orbitInternal = true;
        const visiblePath = relative(root, full).replace(/\\/g, '/');
        if (visiblePath && isOrbitInternalPath(visiblePath)) info.orbitInternal = true;
        const entry = await stat(full);
        if (entry.isDirectory()) {
          if (ancestors.has(actual)) throw new Error('Reparse-point cycle');
          const next = new Set([...ancestors, actual]);
          for (const name of await readdir(full)) await walk(resolve(full, name), next);
        } else if (entry.isFile()) {
          info.bytes += entry.size;
          files.push({ path: relative(root, full).replace(/\\/g, '/'), bytes: entry.size });
        }
      } catch (error) { info.errors.push(`${relative(root, full)}: ${error.message}`); }
    }
    let ancestor = resolve(root);
    for (const segment of input.split('/')) {
      ancestor = resolve(ancestor, segment);
      try { if ((await lstat(ancestor)).isSymbolicLink()) info.junction = true; } catch { /* walk reports missing paths */ }
    }
    await walk(resolve(root, input), new Set());
    for (let offset = 0; offset < files.length; offset += 100) {
      const batch = files.slice(offset, offset + 100);
      const result = await runGit(['check-attr', '-z', 'filter', '--', ...batch.map(f => f.path)], root);
      if (result.code !== 0) { info.errors.push('Unable to inspect Git LFS attributes'); continue; }
      const values = result.stdout.split('\0');
      const sizes = new Map(batch.map(f => [f.path, f.bytes]));
      for (let i = 0; i + 2 < values.length; i += 3) {
        if (values[i + 2] === 'lfs') { info.lfs = true; info.lfsBytes += sizes.get(values[i]) || 0; }
      }
    }
    results.push(info);
  }
  return results.sort((a, b) => b.bytes - a.bytes || a.path.localeCompare(b.path));
}
export async function buildUntrackedWarning(root, paths, settings, runGit) {
  const policy = settings?.untrackedDismissals || {};
  const allowed = paths.filter(p => !isOrbitInternalPath(p) && !(policy.paths || []).some(d => normalizeWarningPath(d) === normalizeWarningPath(p) || normalizeWarningPath(p).startsWith(normalizeWarningPath(d) + '/')));
  const signature = warningSignature(allowed);
  const directories = (policy.signatures || []).includes(signature) ? [] : allowed;
  return { directories, signature, annotations: await annotateDirectories(root, directories.length ? [...directories, ...paths.filter(isOrbitInternalPath)] : [], runGit), clear: directories.length === 0, limitBytes: commitLimit(settings) };
}
export async function readUntrackedWarning(root, settings, runGit) {
  const status = await runGit(['status', '--short', '-z'], root);
  if (status.code !== 0) throw new Error('Unable to read untracked directories');
  const paths = status.stdout.split('\0').filter(l => l.startsWith('?? ')).map(l => l.slice(3).trim())
    .filter(p => p.endsWith('/') && !['node_modules/', 'dist/', 'Orbit data directory'].includes(p) && !/\.log\/$/.test(p));
  return buildUntrackedWarning(root, paths, settings, runGit);
}
export function untrackedCommitRefusal(project, annotations, settings, token) {
  const internals = annotations.filter(d => d.orbitInternal);
  if (internals.length) return { status: 400, error: `Refusing to stage Orbit-internal path(s): ${internals.map(d => d.path).join(', ')}. Remove them from Commit & Push.` };
  if (annotations.some(d => d.errors.length)) return { status: 400, error: 'Cannot safely measure the selected directories.', annotations };
  const totalBytes = annotations.reduce((n, d) => n + d.bytes, 0);
  const lfsBytes = annotations.reduce((n, d) => n + d.lfsBytes, 0);
  const limitBytes = commitLimit(settings);
  const expected = confirmationToken(project, annotations, limitBytes);
  if (totalBytes > limitBytes && token !== expected) return { status: 409, error: 'Explicit confirmation required for this selection.', totalBytes, lfsBytes, limitBytes, confirmToken: expected };
  return null;
}
