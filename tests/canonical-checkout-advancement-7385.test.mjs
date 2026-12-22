import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  clearStaleGitIndexLock,
  inspectGitIndexLock,
} from '../src/git-index-lock-health.js';
import {
  CHECKOUT_STALENESS_WARNING_COMMITS,
  buildCanonicalCheckoutHealth,
} from '../src/canonical-checkout-health.js';
import { buildNeedsYouInventory } from '../src/needs-you.js';
import { resetGitExecutorForTests, runGitInWorker } from '../src/git-executor.js';

const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
mkdirSync(scratchRoot, { recursive: true });
const roots = [];

after(async () => {
  await resetGitExecutorForTests();
  while (roots.length) rmSync(roots.pop(), { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
});

function tempRoot(prefix) {
  const root = mkdtempSync(join(scratchRoot, prefix));
  roots.push(root);
  return root;
}

test('Prompt #7385: a planted ownerless index lock is prominent and clearable', () => {
  const root = tempRoot('stale-index-lock-7385-');
  const lockPath = join(root, 'index.lock');
  writeFileSync(lockPath, '');
  const lock = inspectGitIndexLock({ lockPath, nowMs: 120_000, stat: () => ({ dev: 1, ino: 2, size: 0, mtimeMs: 0 }), findHolders: () => [] });
  assert.equal(lock.stale, true);
  assert.equal(lock.clearable, true);
  assert.match(lock.message, /no live owner.*age 2m/i);

  const cleared = clearStaleGitIndexLock({ lockPath, findHolders: () => [] });
  assert.equal(cleared.ok, true);
  assert.equal(cleared.cleared, true);
  assert.equal(existsSync(lockPath), false);
});

test('Prompt #7385: a live-held index lock is never cleared', () => {
  const root = tempRoot('live-index-lock-7385-');
  const lockPath = join(root, 'index.lock');
  writeFileSync(lockPath, 'live');
  const result = clearStaleGitIndexLock({
    lockPath,
    findHolders: () => [{ pid: 4411, name: 'git.exe' }],
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'live-owner');
  assert.equal(existsSync(lockPath), true);
});

test('Prompt #7385: Git failures name the blocking lock file and age', async () => {
  const root = tempRoot('git-lock-error-7385-');
  execFileSync('git', ['init', '-b', 'master'], { cwd: root, stdio: 'ignore' });
  writeFileSync(join(root, 'blocked.txt'), 'blocked\n');
  const lockPath = join(root, '.git', 'index.lock');
  writeFileSync(lockPath, '');
  const result = await runGitInWorker(root, ['add', '--all'], { label: 'test:prompt-7385-lock-diagnostic' });
  assert.notEqual(result.status, 0);
  assert.match(String(result.stderr), /Git operation blocked by .*index\.lock \(age \d+s, 0 bytes\)/i);
});

test('Prompt #7385: one commit behind is the named warning threshold and stale locks are critical', () => {
  assert.equal(CHECKOUT_STALENESS_WARNING_COMMITS, 1);
  const health = buildCanonicalCheckoutHealth({
    slug: 'image-studio',
    canonicalBranch: 'main',
    actualBranch: 'main',
    behindCount: 1,
    indexLock: {
      exists: true,
      stale: true,
      clearable: true,
      path: 'C:\\Image Studio\\.git\\index.lock',
      ageMs: 90_000,
      message: 'Stale Git index lock has no live owner (age 1m).',
      holders: [],
    },
  });
  assert.equal(health.issues.find(issue => issue.kind === 'behind-upstream')?.severity, 'warning');
  assert.equal(health.issues.find(issue => issue.kind === 'stale-git-index-lock')?.clearable, true);
  assert.equal(health.severity, 'critical');
});

test('Prompt #7385: behind and stale-lock incidents are visible in Needs You with one-click repairs', () => {
  const incidents = [
    { id: 81, project: 'image-studio', condition_id: 'canonical-checkout-behind', instance_key: 'behind', entity: 'Image Studio checkout', diagnosis: '39 commits behind', alarmed_at: 'observed', metadata_json: JSON.stringify({ branch: 'main', upstream: 'origin/main', behind: 39 }) },
    { id: 82, project: 'image-studio', condition_id: 'stale-git-index-lock', instance_key: 'lock', entity: 'Image Studio lock', diagnosis: 'ownerless lock', alarmed_at: 'observed', metadata_json: JSON.stringify({ lockPath: 'C:\\Image Studio\\.git\\index.lock', clearable: true }) },
  ];
  const inventory = buildNeedsYouInventory({ incidents });
  assert.equal(inventory.needsYou.length, 2);
  assert.deepEqual(inventory.needsYou.map(item => item.actions[0].type).sort(), ['clear-stale-lock', 'sync-checkout']);
});

test('Prompt #7385: static light/dark UI uses themed warning controls for both repair actions', async () => {
  const dashboard = await import('node:fs/promises').then(fs => fs.readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8'));
  assert.match(dashboard, /'sync-checkout': 'Sync checkout'/);
  assert.match(dashboard, /'clear-stale-lock': 'Clear stale lock'/);
  assert.match(dashboard, /\/api\/needs-you\/incidents\/\$\{item\.incidentId\}\/sync-checkout/);
  assert.match(dashboard, /\/api\/needs-you\/incidents\/\$\{item\.incidentId\}\/clear-stale-lock/);
  assert.match(dashboard, /var\(--theme-/);
  assert.match(dashboard, /dark:(?:bg|text|border)-/);
});
