import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from './helpers/sqlite.mjs';

import { listIsolationTelemetry, recordIsolationTelemetry } from '../src/worktree-run-isolation.js';

const root = join(tmpdir(), `orbit-worktree-phase5-${randomUUID()}`);
mkdirSync(root, { recursive: true });
process.env.ORBIT_CONFIG_DIR = root;
const configModule = await import(`../src/config.js?worktree-phase5=${randomUUID()}`);

process.on('exit', () => {
  try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ }
});

function writeConfig(project) {
  writeFileSync(join(root, 'config.json'), JSON.stringify({
    port: 4853,
    projects: { orbit: { path: root, ...project } },
  }, null, 2), 'utf8');
}

test('Orbit defaults to required managed isolation with its audited native profile', () => {
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'orbit' }), 'utf8');
  writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3 }), 'utf8');
  writeConfig({ settings: {} });
  const config = configModule.loadConfig();
  assert.deepEqual(config.projects.orbit.settings.worktree, {
    isolation: 'required',
    dependencyMode: 'pool',
    nativeRuntime: 'electron',
    nativeModules: [
      { name: 'better-sqlite3', verifier: 'better-sqlite3' },
      { name: 'node-pty', verifier: 'node-pty' },
      { name: 'keytar', verifier: 'keytar' },
    ],
    provision: { command: 'npm', args: ['ci'], timeoutMs: 900_000 },
    prepare: null,
    managedByOrbit: true,
    scaffoldVersion: 1,
  });
  const persisted = JSON.parse(readFileSync(join(root, 'config.json'), 'utf8'));
  assert.equal(persisted.projects.orbit.settings.worktree.isolation, 'required');
});

test('an explicit disabled escape hatch is preserved and never overwritten by rollout defaults', () => {
  writeConfig({
    display_name: 'Orbit escape hatch canary',
    settings: { worktree: { isolation: 'disabled', dependencyMode: 'none' } },
  });
  const config = configModule.loadConfig();
  assert.deepEqual(config.projects.orbit.settings.worktree, { isolation: 'disabled', dependencyMode: 'none' });
});

test('provisioning failures produce durable telemetry rows with structured evidence', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const emitted = recordIsolationTelemetry(db, {
      slug: 'orbit', queueRowId: 5517, eventType: 'provisioning-failure', severity: 'error',
      detail: 'induced provision failure', metadata: { stage: 'canary' },
    });
    assert.ok(emitted.id > 0);
    const rows = listIsolationTelemetry(db, { slug: 'orbit' });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].eventType, 'provisioning-failure');
    assert.equal(rows[0].metadata.stage, 'canary');
  } finally { db.close(); }
});

test('telemetry is exposed by API and rendered through the dashboard notification stream', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  // Literal .includes() checks only — a [\s\S]* regex over the multi-MB server
  // source backtracks catastrophically when the pattern is absent.
  assert.ok(server.includes('/api/worktree-isolation/telemetry'));
  // Provisioning failures release the row for a bounded automatic retry —
  // never a project pause, never an approval-gate bounce.
  assert.ok(server.includes('_isoRecordRowProvisioningFailure(row'));
  assert.ok(server.includes("restorePrePullPromptStatus(row, 'pending', _isoMsg)"));
  assert.ok(!server.includes("_isoMode === 'preferred'"));
  assert.ok(dashboard.includes("_sseRouter.on('worktree-isolation-telemetry'"));
});
