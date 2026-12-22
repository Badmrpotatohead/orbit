import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  if (result.status !== 0) throw new Error(result.stderr || result.stdout);
}

test('read-only report accounts for every configured alias and regenerates byte-identically', (t) => {
  const sandbox = mkdtempSync(join(tmpdir(), 'orbit-workspace-report-'));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const root = join(sandbox, 'repository');
  git(sandbox, ['init', root]);
  git(root, ['config', 'user.email', 'phase2@example.invalid']);
  git(root, ['config', 'user.name', 'Phase 2']);
  writeFileSync(join(root, 'one.txt'), 'one\n');
  git(root, ['add', 'one.txt']);
  git(root, ['commit', '-m', 'base']);
  const configPath = join(sandbox, 'config.json');
  writeFileSync(configPath, `${JSON.stringify({
    projects: {
      valid: { path: root, gitPublish: { mode: 'commit-only' } },
      unresolved: { path: join(sandbox, 'missing'), gitPublish: { mode: 'commit-only' } },
    },
  }, null, 2)}\n`);
  const command = () => spawnSync(process.execPath, [
    'scripts/publication-workspace-report.mjs',
    '--config', configPath,
    '--db', join(sandbox, 'missing.db'),
    '--no-process-scan',
  ], { cwd: process.cwd(), encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  const first = command();
  const second = command();
  assert.equal(first.status, 0, first.stderr || first.stdout);
  assert.equal(second.status, 0, second.stderr || second.stdout);
  assert.equal(second.stdout, first.stdout);
  const report = JSON.parse(first.stdout);
  assert.equal(report.inventory.configuredProjectCount, 2);
  assert.equal(report.inventory.accountedProjectCount, 2);
  assert.equal(report.inventory.unresolvedProjectCount, 1);
  assert.equal(report.publicationAuthorityGranted, false);
  assert.deepEqual(report.remainingPhase3Blockers, [
    'receipt-authoritative replacement fields',
    'complete fail-closed writer gates',
    'live canary cutover',
  ]);
});
