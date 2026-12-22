import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const allowed = new Set([
  'src/dispatch-approval-authority.js',
].map((value) => value.replace(/\\/g, '/')));

const skipDirs = new Set([
  'node_modules',
  'dist',
  'build',
  '.git',
  'tmp',
  '.orbit',
  '.orbit-tmp',
  'orbit-mobile',
  'landing',
  'tests',
  'test',
  'context',
  'docs',
  'scripts',
  'packages',
]);

function walk(dir, files = []) {
  for (const entry of readdirSync(dir)) {
    if (skipDirs.has(entry)) continue;
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) walk(full, files);
    else if (/\.(js|mjs|cjs)$/.test(entry)) files.push(full);
  }
  return files;
}

function isFixtureOrMigration(rel, source) {
  if (rel.startsWith('tests/') || rel.startsWith('test/')) return true;
  if (rel.includes('.test.') || rel.includes('.spec.')) return true;
  if (/ensureDispatchApprovalSchema|grandfathered_pre_receipt/.test(source) && rel.endsWith('dispatch-approval-authority.js')) {
    return true;
  }
  return false;
}

test('no production pending_approval -> pending write exists outside approveQueueRow', () => {
  const files = walk(join(root, 'src')).concat(walk(join(root, 'electron')));
  const offenders = [];
  const pattern = /UPDATE\s+prompts[\s\S]{0,400}SET\s+status\s*=\s*['"]pending['"][\s\S]{0,400}pending_approval/i;
  const inverse = /pending_approval[\s\S]{0,400}UPDATE\s+prompts[\s\S]{0,400}status\s*=\s*['"]pending['"]/i;
  const compact = /status\s*=\s*['"]pending['"]\s*WHERE\s+status\s+IN\s*\([^)]*pending_approval/i;

  for (const file of files) {
    const rel = relative(root, file).replace(/\\/g, '/');
    if (allowed.has(rel)) continue;
    const source = readFileSync(file, 'utf8');
    if (isFixtureOrMigration(rel, source)) continue;
    if (pattern.test(source) || inverse.test(source) || compact.test(source)) {
      offenders.push(rel);
    }
  }

  assert.deepEqual(offenders, [], `direct pending_approval -> pending writes must go through approveQueueRow: ${offenders.join(', ')}`);
});

test('canonical service is the only approveQueueRow implementation', () => {
  const src = readFileSync(join(root, 'src/dispatch-approval-authority.js'), 'utf8');
  assert.match(src, /export function approveQueueRow/);
  assert.match(src, /export function resolveDispatchApproval/);
  const queueSrc = readFileSync(join(root, 'src/queue.js'), 'utf8');
  assert.match(queueSrc, /approveQueueRow\(/);
  assert.doesNotMatch(
    queueSrc,
    /UPDATE prompts SET status = 'pending' WHERE status IN \('pending_approval', 'pending_review'\)/,
  );
});
