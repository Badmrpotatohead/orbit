import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  clearCanonicalWorktreeDriftsForTests,
  detectCanonicalWorktreeDrift,
} from '../src/canonical-worktree-sync.js';
import { inspectCanonicalProjectStates } from '../src/autonomy-stall-detector.js';
import {
  ORBIT_MANAGED_PATHS,
  isOrbitManagedPath,
  orbitManagedGitignoreRules,
} from '../src/git-exclude.js';
import { scaffoldProject } from '../src/project-scaffold.js';

const scratchRoot = join(process.cwd(), '.orbit', 'tmp');

function makeRepo() {
  mkdirSync(scratchRoot, { recursive: true });
  const root = mkdtempSync(join(scratchRoot, 'managed-drift-6167-'));
  const git = (args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'orbit-test@sivants.local']);
  git(['config', 'user.name', 'Orbit Test']);
  writeFileSync(join(root, 'src.js'), 'export const value = 1;\n');
  writeFileSync(join(root, 'COMPLETION_LOG.archive.md'), '# archive\n');
  git(['add', '--', 'src.js', 'COMPLETION_LOG.archive.md']);
  git(['commit', '-m', 'fixture']);
  return { root, git };
}

test('the managed inventory matches only Orbit-owned paths', () => {
  for (const entry of ORBIT_MANAGED_PATHS) assert.equal(isOrbitManagedPath(entry.path), true, entry.path);
  assert.equal(isOrbitManagedPath('.orbit/managed-mcp-project.json'), true);
  assert.equal(isOrbitManagedPath('scripts/qa/qa-module-integrity.mjs'), true);
  assert.equal(isOrbitManagedPath('src/server.js'), false);
  assert.equal(isOrbitManagedPath('scripts/qa/custom-user-check.mjs'), false);
  assert.equal(isOrbitManagedPath('COMPLETION_LOG.md'), false);
});

test('canonical drift ignores managed artifacts but still reports real source edits', async () => {
  const { root } = makeRepo();
  try {
    writeFileSync(join(root, 'COMPLETION_LOG.archive.md'), '# Orbit update\n');
    let drift = await detectCanonicalWorktreeDrift({ projectRoot: root, project: 'fixture' });
    assert.equal(drift.files, 0);

    writeFileSync(join(root, 'src.js'), 'export const value = 2;\n');
    drift = await detectCanonicalWorktreeDrift({ projectRoot: root, project: 'fixture' });
    assert.equal(drift.files, 1);
    assert.deepEqual(drift.paths, ['src.js']);
  } finally {
    clearCanonicalWorktreeDriftsForTests();
    rmSync(root, { recursive: true, force: true });
  }
});

test('canonical dirty inspection applies the same managed inventory', async () => {
  const states = await inspectCanonicalProjectStates({ fixture: { path: '/fixture' } }, {
    runGit: async (_command, args) => {
      const command = args.join(' ');
      if (command.startsWith('symbolic-ref')) return { ok: true, stdout: 'main\n', stderr: '' };
      if (command.startsWith('status ')) {
        return {
          ok: true,
          stdout: ' M COMPLETION_LOG.archive.md\0 M scripts/qa/qa-git-clean.mjs\0 M src/app.js\0',
          stderr: '',
        };
      }
      if (command.startsWith('for-each-ref')) return { ok: true, stdout: '', stderr: '' };
      if (command.includes('refs/remotes/origin/main')) return { ok: false, stdout: '', stderr: '' };
      return { ok: true, stdout: '', stderr: '' };
    },
  });
  assert.deepEqual(states[0].dirtyPaths, ['src/app.js']);
});

test('fresh and repaired scaffolds share the managed ignore rules', () => {
  mkdirSync(scratchRoot, { recursive: true });
  const fresh = mkdtempSync(join(scratchRoot, 'fresh-scaffold-6167-'));
  const repaired = mkdtempSync(join(scratchRoot, 'repair-scaffold-6167-'));
  try {
    scaffoldProject(fresh, 'Fresh', 'fresh', { mode: 'repair' });
    writeFileSync(join(repaired, '.gitignore'), '# user rule\nbuild/\n');
    const result = scaffoldProject(repaired, 'Repaired', 'repaired', { mode: 'repair' });

    for (const root of [fresh, repaired]) {
      const content = readFileSync(join(root, '.gitignore'), 'utf8');
      for (const rule of orbitManagedGitignoreRules()) assert.match(content, new RegExp(`^${rule.replace('.', '\\.')}$`, 'm'));
    }
    assert.match(readFileSync(join(repaired, '.gitignore'), 'utf8'), /^build\/$/m);
    assert.ok(result.filesWritten.includes('.gitignore'));
  } finally {
    rmSync(fresh, { recursive: true, force: true });
    rmSync(repaired, { recursive: true, force: true });
  }
});
