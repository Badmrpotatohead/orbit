import { createHash } from 'node:crypto';
import { constants as fsConstants, fstatSync, lstatSync, openSync, readSync, realpathSync, closeSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

// Extends the existing dispatch receipt, rather than creating a second dispatch authority.
export function securityApprovalScope(row) {
  let metadata = row?.metadata;
  try { if (typeof metadata === 'string') metadata = JSON.parse(metadata); } catch { return null; }
  const security = metadata?.security;
  return security && typeof security === 'object' ? security : null;
}
export function securityApprovalRefusal(row, { surface, eventType = 'approved', checkSource = true } = {}) {
  const scope = securityApprovalScope(row);
  if (!scope) return null;
  if (!['security', 'native'].includes(surface) || eventType !== 'approved') return 'security_fix_requires_individual_preview_approval';
  if (!scope.fixId || !scope.findingId || !scope.previewHash || !scope.projectRoot || !scope.beforeFiles || !scope.oneApproval) return 'security_fix_scope_invalid';
  const entries = Object.entries(scope.beforeFiles);
  if (!entries.length || entries.length > 30) return 'security_fix_scope_invalid';
  if (!checkSource) return null;
  try {
    const root = realpathSync(scope.projectRoot);
    for (const [path, expected] of entries) {
      if (!path || isAbsolute(path) || /^[A-Za-z]:/.test(path) || path.includes('\0') || path.replaceAll('\\', '/').split('/').some(x => x === '..' || x === '.')) return 'security_fix_scope_invalid';
      const full = resolve(root, path);
      const rel = relative(root, full);
      if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return 'security_fix_scope_invalid';
      let current = root;
      for (const segment of rel.split(sep)) {
        current = resolve(current, segment);
        if (lstatSync(current).isSymbolicLink()) return 'security_fix_source_changed';
      }
      // Resolve the complete path before opening it. This closes the ordinary
      // ancestor-symlink case; Node does not expose openat-style traversal, so
      // a hostile concurrent rename can still race these checks.
      if (realpathSync(root) !== root || realpathSync(full) !== full) return 'security_fix_source_changed';
      const stat = lstatSync(full);
      if (!stat.isFile() || stat.size > 2_000_000) return 'security_fix_source_changed';
      let descriptor;
      try {
        const noFollow = fsConstants.O_NOFOLLOW ?? 0;
        descriptor = openSync(full, fsConstants.O_RDONLY | noFollow);
        const stable = fstatSync(descriptor);
        if (!stable.isFile() || stable.size > 2_000_000 || stable.dev !== stat.dev || stable.ino !== stat.ino) return 'security_fix_source_changed';
        const bytes = Buffer.allocUnsafe(stable.size); let offset = 0;
        while (offset < bytes.length) {
          const read = readSync(descriptor, bytes, offset, bytes.length - offset, offset);
          if (!read) break;
          offset += read;
        }
        if (offset !== bytes.length) return 'security_fix_source_changed';
        const after = fstatSync(descriptor);
        if (after.dev !== stat.dev || after.ino !== stat.ino || after.size !== stable.size) return 'security_fix_source_changed';
        if (realpathSync(root) !== root || realpathSync(full) !== full) return 'security_fix_source_changed';
        const afterPath = lstatSync(full);
        if (afterPath.dev !== stat.dev || afterPath.ino !== stat.ino || !afterPath.isFile()) return 'security_fix_source_changed';
        const digest = createHash('sha256').update(bytes).digest('hex');
        if (digest !== expected) return 'security_fix_source_changed';
      } catch (error) {
        if (error?.code === 'ELOOP') return 'security_fix_source_changed';
        return 'security_fix_source_unavailable';
      } finally { if (descriptor !== undefined) { try { closeSync(descriptor); } catch { /* already closed */ } } }
    }
  } catch { return 'security_fix_source_unavailable'; }
  return null;
}
