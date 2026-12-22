#!/usr/bin/env node
// Keeps installer defaults that mirror living project docs in sync. This is
// intentionally invoked only by publish:release, never by dev/start scripts.
import { execFileSync } from '../src/managed-child-process.js';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCopySource } from './resolve-copy-source.mjs';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');

export { resolveCopySource };

export function syncReleaseDefaults({ root = repoRoot, manifestPath = join(repoRoot, 'defaults', 'sync-manifest.json'), dryRun = false } = {}) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const copies = manifest.entries.filter(entry => entry.kind === 'copy');
  const authored = manifest.entries.filter(entry => entry.kind === 'authored');
  const missing = copies.filter(entry => {
    const source = resolveCopySource(root, entry);
    return !source || !existsSync(source);
  });
  if (missing.length) {
    throw new Error(`Release defaults sync failed; missing canonical source(s):\n${missing.map(entry => `- ${entry.destination} (${entry.project})`).join('\n')}`);
  }
  const changed = [];
  for (const entry of copies) {
    const source = resolveCopySource(root, entry);
    const destination = resolve(root, 'defaults', entry.destination);
    const same = existsSync(destination) && readFileSync(source).equals(readFileSync(destination));
    if (!same) changed.push(entry.destination);
    if (!dryRun && !same) {
      mkdirSync(dirname(destination), { recursive: true });
      copyFileSync(source, destination);
    }
  }
  return { copies: copies.map(entry => entry.destination), authored: authored.map(entry => entry.destination), changed };
}

function commitRefreshedDefaults(changed) {
  if (!changed.length) return;
  const paths = changed.map(file => join('defaults', file));
  execFileSync('git', ['add', '--', ...paths], { cwd: repoRoot, stdio: 'inherit', windowsHide: true });
  execFileSync('git', ['commit', '-m', '[Orbit] chore: sync release defaults'], { cwd: repoRoot, stdio: 'inherit', windowsHide: true });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dryRun = process.argv.includes('--dry-run');
  const commit = process.argv.includes('--commit');
  const result = syncReleaseDefaults({ dryRun });
  console.log(`[release-defaults-sync] copies: ${result.copies.join(', ') || '(none)'}`);
  console.log(`[release-defaults-sync] authored: ${result.authored.join(', ') || '(none)'}`);
  console.log(`[release-defaults-sync] ${dryRun ? 'would refresh' : 'refreshed'}: ${result.changed.join(', ') || '(none)'}`);
  if (commit && !dryRun) commitRefreshedDefaults(result.changed);
}
