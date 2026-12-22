import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  assertPoolWorkerRuntimeCompatibility,
  auditIsolationPrerequisites,
  poolWorkerRuntimeReadiness,
} from '../src/worktree-isolation-prerequisites.js';

const root = mkdtempSync(join(tmpdir(), 'orbit-isolation-prerequisites-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

test('rejects a configured native runtime whose ABI host differs from the pool worker', () => {
  assert.throws(() => assertPoolWorkerRuntimeCompatibility(
    { dependencyMode: 'pool', nativeRuntime: 'node', nativeModules: ['better-sqlite3'] },
    { workerRuntime: { type: 'electron', abi: '130' } },
  ), /configured 'node'.*'electron'.*ABI 130/);
});

test('reports a configured native runtime mismatch as readiness data', () => {
  assert.deepEqual(poolWorkerRuntimeReadiness(
    { dependencyMode: 'pool', nativeRuntime: 'node', nativeModules: ['better-sqlite3'] },
    { workerRuntime: { type: 'electron', abi: '130' } },
  ), {
    provisionable: false,
    reason: "dependency-pool native runtime mismatch: configured 'node' but pool worker executes under 'electron' (ABI 130)",
  });
});

test('audits present, missing, and unprovisionable dependency pools without provisioning', () => {
  const poolCounts = new Map([['present', 1]]);
  const db = { prepare: () => ({ get: (slug) => ({ count: poolCounts.get(slug) || 0 }) }) };
  const present = join(root, 'present');
  const missing = join(root, 'missing');
  const noPackage = join(root, 'no-package');
  for (const path of [present, missing, noPackage]) mkdirSync(path, { recursive: true });
  writeFileSync(join(present, 'package.json'), '{}');
  writeFileSync(join(missing, 'package.json'), '{}');
  const config = { settings: { worktree: { isolation: 'required', dependencyMode: 'pool', nativeRuntime: 'node', nativeModules: ['better-sqlite3'] } } };
  const rows = auditIsolationPrerequisites({
    db,
    workerRuntime: { type: 'node', abi: '137' },
    projects: { present: { ...config, path: present }, missing: { ...config, path: missing }, noPackage: { ...config, path: noPackage } },
  });
  assert.equal(rows.find(row => row.slug === 'present').reason, null);
  assert.match(rows.find(row => row.slug === 'missing').reason, /explicit operator provisioning/);
  const absent = rows.find(row => row.slug === 'noPackage');
  assert.match(absent.reason, /no package.json/);
  assert.equal(absent.provisionable, false);
  assert.equal(poolCounts.size, 1);
});
