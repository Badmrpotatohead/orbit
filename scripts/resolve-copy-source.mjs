// Shared resolver for "copy" entries in defaults/sync-manifest.json.
// Used by scripts/sync-release-defaults.mjs (to refresh defaults/) and
// scripts/verify-asar.mjs (to gate on defaults/ being fresh before packaging).
import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

export function latestReferencePath(root, source) {
  const dir = resolve(root, source.directory);
  if (!existsSync(dir)) return null;
  const pattern = new RegExp(`^${source.slug.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-reference-v(\\d+)\\.md$`, 'i');
  const matches = readdirSync(dir).map(name => ({ name, match: name.match(pattern) }))
    .filter(item => item.match).sort((a, b) => Number(b.match[1]) - Number(a.match[1]));
  return matches[0] ? join(dir, matches[0].name) : null;
}

export function resolveCopySource(root, entry) {
  if (entry.source?.kind === 'latest-reference') return latestReferencePath(root, entry.source);
  return entry.source?.path ? resolve(root, entry.source.path) : null;
}
