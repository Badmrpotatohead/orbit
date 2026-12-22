import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

import {
  disarmServerRestartSupervisor,
  getServerRestartSupervisorDisarm,
  inspectSidecarDependencyTree,
  maintenanceDisarmWakeDelay,
  rearmServerRestartSupervisor,
  unexpectedRestartPreflight,
} from '../src/server-manager.js';

function fixture() {
  const scratchRoot = join(process.cwd(), '.orbit', 'tmp');
  mkdirSync(scratchRoot, { recursive: true });
  const root = mkdtempSync(join(scratchRoot, 'server-supervisor-'));
  const nodeModulesPath = join(root, 'node_modules');
  const packageJsonPath = join(root, 'package.json');
  mkdirSync(join(nodeModulesPath, 'express'), { recursive: true });
  writeFileSync(packageJsonPath, JSON.stringify({ dependencies: { express: '1.0.0' } }));
  writeFileSync(join(nodeModulesPath, 'express', 'package.json'), JSON.stringify({ name: 'express' }));
  return {
    root,
    disarmPath: join(root, 'server-restart-supervisor-disarm.json'),
    packageJsonPath,
    nodeModulesPath,
  };
}

test('maintenance disarm suppresses automatic sidecar recovery and re-arm restores it', (t) => {
  const paths = fixture();
  try {
    disarmServerRestartSupervisor({ disarmPath: paths.disarmPath, now: 10_000, durationMs: 60_000 });
    const suppressed = unexpectedRestartPreflight({ ...paths, now: 10_001 });
    assert.equal(suppressed.allowed, false);
    assert.match(suppressed.logLine, /suppressed respawn: maintenance disarm active/);
    t.diagnostic(suppressed.logLine);

    rearmServerRestartSupervisor({ disarmPath: paths.disarmPath });
    const rearmed = unexpectedRestartPreflight({ ...paths, now: 10_001 });
    assert.equal(rearmed.allowed, true);
    const source = readFileSync(new URL('../src/server-manager.js', import.meta.url), 'utf8');
    assert.match(source, /const preflight = recordedUnexpectedRestartPreflight\(\);/);
    assert.match(source, /const retryPreflight = recordedUnexpectedRestartPreflight\(\);/);
  } finally {
    rmSync(paths.root, { recursive: true, force: true });
  }
});

test('an expired maintenance disarm removes itself and re-arms recovery', (t) => {
  const paths = fixture();
  try {
    disarmServerRestartSupervisor({ disarmPath: paths.disarmPath, now: 10_000, durationMs: 1_000 });
    const expired = unexpectedRestartPreflight({ ...paths, now: 11_000 });
    assert.equal(expired.allowed, true);
    assert.equal(expired.disarm.expired, true);
    assert.match(expired.logLine, /maintenance disarm expired.*automatic recovery re-armed/);
    assert.equal(existsSync(paths.disarmPath), false);
    assert.equal(getServerRestartSupervisorDisarm({ disarmPath: paths.disarmPath }).active, false);
    t.diagnostic(expired.logLine);
  } finally {
    rmSync(paths.root, { recursive: true, force: true });
  }
});

test('a suppressed crash schedules a wake at lease expiry instead of staying down forever', () => {
  assert.equal(maintenanceDisarmWakeDelay({ active: true, remainingMs: 45_000 }), 45_000);
  assert.equal(maintenanceDisarmWakeDelay({ active: true, remainingMs: 0 }), 1);
  assert.equal(maintenanceDisarmWakeDelay({ active: false, remainingMs: 45_000 }), null);

  const source = readFileSync(new URL('../src/server-manager.js', import.meta.url), 'utf8');
  assert.match(source, /function scheduleMaintenanceDisarmWake\(reason, disarm\)/);
  assert.match(source, /scheduleUnexpectedRestart\(`maintenance disarm elapsed; \$\{reason\}`\)/);
  assert.match(source, /return scheduleMaintenanceDisarmWake\(reason, preflight\.disarm\)/);
  assert.match(source, /scheduleMaintenanceDisarmWake\(reason, retryPreflight\.disarm\)/);
});

test('re-arm reports filesystem failures instead of claiming a lease was removed', () => {
  const denied = new Error('access denied');
  denied.code = 'EPERM';
  assert.throws(
    () => rearmServerRestartSupervisor({
      disarmPath: 'unused',
      unlink: () => { throw denied; },
    }),
    /access denied/,
  );
});

test('automatic recovery refuses a partial dependency tree and records the missing package', (t) => {
  const paths = fixture();
  try {
    writeFileSync(paths.packageJsonPath, JSON.stringify({ dependencies: { express: '1.0.0', ws: '1.0.0' } }));
    const inspection = inspectSidecarDependencyTree(paths);
    assert.deepEqual(inspection, {
      usable: false,
      reason: 'direct runtime dependencies are missing: ws',
    });
    const refused = unexpectedRestartPreflight(paths);
    assert.equal(refused.allowed, false);
    assert.match(refused.logLine, /refused respawn: unusable dependency tree; evidence=direct runtime dependencies are missing: ws/);
    t.diagnostic(refused.logLine);
  } finally {
    rmSync(paths.root, { recursive: true, force: true });
  }
});

test('automatic recovery refuses a dependency install that is visibly mid-write', () => {
  const paths = fixture();
  try {
    mkdirSync(join(paths.nodeModulesPath, '.staging'));
    const inspection = inspectSidecarDependencyTree(paths);
    assert.equal(inspection.usable, false);
    assert.match(inspection.reason, /dependency install appears in progress/);
  } finally {
    rmSync(paths.root, { recursive: true, force: true });
  }
});
