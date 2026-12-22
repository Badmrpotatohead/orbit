import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  buildProjectWorktreeScaffold,
  reconcileProjectWorktreeScaffold,
} from '../src/project-worktree-scaffolding.js';

const scratchRoot = resolve('.orbit/tmp');
mkdirSync(scratchRoot, { recursive: true });
const root = mkdtempSync(join(scratchRoot, 'orbit-worktree-scaffold-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

test('source-only projects receive required isolation without an invented install', () => {
  const projectPath = join(root, 'source-only');
  mkdirSync(projectPath, { recursive: true });

  assert.deepEqual(buildProjectWorktreeScaffold(projectPath), {
    isolation: 'required',
    dependencyMode: 'none',
    nativeRuntime: 'node',
    nativeModules: [],
    provision: null,
    prepare: null,
    managedByOrbit: true,
    scaffoldVersion: 1,
  });
});

test('Orbit receives its explicit Electron native-module profile', () => {
  const projectPath = join(root, 'orbit');
  mkdirSync(projectPath, { recursive: true });
  writeFileSync(join(projectPath, 'package.json'), JSON.stringify({ name: 'orbit' }), 'utf8');
  writeFileSync(join(projectPath, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }), 'utf8');

  const worktree = buildProjectWorktreeScaffold(projectPath, null, { slug: 'orbit' });
  assert.equal(worktree.nativeRuntime, 'electron');
  assert.deepEqual(worktree.nativeModules, [
    { name: 'better-sqlite3', verifier: 'better-sqlite3' },
    { name: 'node-pty', verifier: 'node-pty' },
    { name: 'keytar', verifier: 'keytar' },
  ]);
});

test('an npm lockfile upgrades an Orbit-managed project to the dependency pool', () => {
  const projectPath = join(root, 'npm-project');
  mkdirSync(projectPath, { recursive: true });
  const project = {
    path: projectPath,
    settings: { worktree: buildProjectWorktreeScaffold(projectPath) },
  };

  writeFileSync(join(projectPath, 'package.json'), JSON.stringify({ name: 'npm-project' }), 'utf8');
  writeFileSync(join(projectPath, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }), 'utf8');

  const lines = [];
  assert.equal(reconcileProjectWorktreeScaffold(project, { log: line => lines.push(line) }), true);
  assert.equal(project.settings.worktree.dependencyMode, 'pool');
  assert.deepEqual(project.settings.worktree.provision, {
    command: 'npm',
    args: ['ci'],
    timeoutMs: 900_000,
  });
  assert.match(lines[0], /dependencyMode none -> pool; reason=a deterministic npm lockfile became available/);
  assert.equal(project.settings.worktreeReconciliation.reason, 'a deterministic npm lockfile became available');
});

test('a managed fixture explicitly set to link survives provisioning reconciliation', () => {
  const projectPath = join(root, 'managed-link');
  mkdirSync(projectPath, { recursive: true });
  writeFileSync(join(projectPath, 'package.json'), JSON.stringify({ name: 'managed-link' }), 'utf8');
  writeFileSync(join(projectPath, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }), 'utf8');
  const project = {
    path: projectPath,
    settings: {
      worktree: {
        ...buildProjectWorktreeScaffold(projectPath),
        dependencyMode: 'link',
      },
    },
  };
  const lines = [];

  assert.equal(reconcileProjectWorktreeScaffold(project, { log: line => lines.push(line) }), false);
  assert.equal(project.settings.worktree.dependencyMode, 'link');
  assert.deepEqual(lines, []);
  assert.equal(project.settings.worktreeReconciliation, undefined);
});

test('#6460 managed reconciliation preserves arbitrary canonical and workspace branches', () => {
  const projectPath = join(root, 'workspace-branches');
  mkdirSync(projectPath, { recursive: true });
  const project = {
    path: projectPath,
    settings: { worktree: {
      ...buildProjectWorktreeScaffold(projectPath),
      canonicalBranch: 'published/scaffold-v3',
      workspaceBranch: 'developer/scaffold-v3',
    } },
  };
  reconcileProjectWorktreeScaffold(project, { scaffoldWhenMissing: true });
  assert.equal(project.settings.worktree.canonicalBranch, 'published/scaffold-v3');
  assert.equal(project.settings.worktree.workspaceBranch, 'developer/scaffold-v3');
});

test('a dependencyMode reversion logs and stamps the project with its reason', () => {
  const projectPath = join(root, 'invalid-managed-mode');
  mkdirSync(projectPath, { recursive: true });
  const project = {
    path: projectPath,
    settings: {
      worktree: {
        ...buildProjectWorktreeScaffold(projectPath),
        dependencyMode: 'not-declared',
      },
    },
  };
  const lines = [];

  assert.equal(reconcileProjectWorktreeScaffold(project, { slug: 'fixture', log: line => lines.push(line) }), true);
  assert.equal(project.settings.worktree.dependencyMode, 'none');
  assert.match(lines[0], /fixture: dependencyMode not-declared -> none; reason=dependencyMode 'not-declared' is not declared/);
  assert.deepEqual(project.settings.worktreeReconciliation, {
    status: 'dependency-mode-changed',
    previousDependencyMode: 'not-declared',
    nextDependencyMode: 'none',
    reason: "dependencyMode 'not-declared' is not declared, so Orbit replaced it with the project default",
  });
});

test('explicit operator worktree settings are never overwritten', () => {
  const project = {
    path: join(root, 'explicit'),
    settings: {
      worktree: {
        isolation: 'disabled',
        dependencyMode: 'none',
        canonicalBranch: 'main',
      },
    },
  };
  const before = structuredClone(project.settings.worktree);

  assert.equal(reconcileProjectWorktreeScaffold(project, { scaffoldWhenMissing: true }), false);
  assert.deepEqual(project.settings.worktree, before);
});

test('the missing-value migration scaffolds only when explicitly requested', () => {
  const projectPath = join(root, 'legacy');
  mkdirSync(projectPath, { recursive: true });
  const project = { path: projectPath };

  assert.equal(reconcileProjectWorktreeScaffold(project), false);
  assert.equal(project.settings, undefined);
  assert.equal(reconcileProjectWorktreeScaffold(project, { scaffoldWhenMissing: true }), true);
  assert.equal(project.settings.worktree.isolation, 'required');
  assert.equal(project.settings.worktree.managedByOrbit, true);
});
