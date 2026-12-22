import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from './helpers/sqlite.mjs';

import {
  auditIsolationPrerequisites,
  POOL_WORKER_RUNTIME_SAFETY_REFUSAL_CODE,
  poolWorkerRuntimeReadiness,
} from '../src/worktree-isolation-prerequisites.js';
import { provisionDependencyPool } from '../src/worktree-run-isolation.js';

const root = mkdtempSync(join(tmpdir(), 'orbit-runtime-compatibility-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

test('an Electron pool worker can provision a Node-targeted project with no native modules', () => {
  const readiness = poolWorkerRuntimeReadiness(
    { dependencyMode: 'pool', nativeRuntime: 'node', nativeModules: [] },
    { workerRuntime: { type: 'electron', abi: '130' } },
  );

  assert.deepEqual(readiness, { provisionable: true, reason: null });
});

test('a native-module runtime mismatch remains a reported provisioning prerequisite', () => {
  const readiness = poolWorkerRuntimeReadiness(
    { dependencyMode: 'pool', nativeRuntime: 'node', nativeModules: ['better-sqlite3'] },
    { workerRuntime: { type: 'electron', abi: '130' } },
  );

  assert.equal(readiness.provisionable, false);
  assert.match(readiness.reason, /configured 'node'.*'electron'.*ABI 130/);
});

test('the dependency-pool provisioning path resolves and invokes the runtime assertion', () => {
  const db = new DatabaseSync(':memory:');
  try {
    assert.throws(() => provisionDependencyPool({
      db,
      slug: 'runtime-assertion',
      projectRoot: root,
      baselineCommit: 'a'.repeat(40),
      worktreeConfig: {
        dependencyMode: 'pool',
        nativeRuntime: 'electron',
        nativeModules: ['better-sqlite3'],
        provision: { command: 'npm', args: ['ci'] },
      },
    }), error => error?.code === POOL_WORKER_RUNTIME_SAFETY_REFUSAL_CODE);
  } finally {
    db.close();
  }
});

test('the prerequisite audit keeps reporting native-module runtime mismatches', () => {
  const projectPath = join(root, 'native-project');
  mkdirSync(projectPath, { recursive: true });
  writeFileSync(join(projectPath, 'package.json'), '{}');

  const [row] = auditIsolationPrerequisites({
    projects: {
      native: {
        path: projectPath,
        settings: { worktree: {
          isolation: 'required', dependencyMode: 'pool', nativeRuntime: 'node', nativeModules: ['better-sqlite3'],
        } },
      },
    },
    workerRuntime: { type: 'electron', abi: '130' },
  });

  assert.equal(row.provisionable, false);
  assert.match(row.reason, /dependency-pool native runtime mismatch/);
});
