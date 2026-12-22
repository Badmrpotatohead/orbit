import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import {
  createVerdictIntegrityScheduler,
  DEFAULT_VERDICT_INTEGRITY_INTERVAL_MS,
} from '../src/verdict-integrity-scheduler.js';

function fixture({ status = {}, now = 0, intervalMs = DEFAULT_VERDICT_INTEGRITY_INTERVAL_MS, onScanComplete = () => {} } = {}) {
  let clock = now;
  let currentStatus = { ...status };
  let spawned = 0;
  const child = new EventEmitter();
  const scheduler = createVerdictIntegrityScheduler({
    now: () => clock,
    readStatus: () => ({ ...currentStatus }),
    writeStatus: (next) => { currentStatus = { ...next }; },
    spawnScan: () => { spawned += 1; return child; },
    intervalMs,
    onScanComplete,
    logger: () => {},
  });
  return {
    scheduler,
    advance: (ms) => { clock += ms; },
    setStatus: (next) => { currentStatus = { ...currentStatus, ...next }; },
    status: () => currentStatus,
    spawned: () => spawned,
    child,
  };
}

test('a due scan starts in a child even while queue/dashboard work may be active', () => {
  const f = fixture();
  assert.equal(f.scheduler.tick(), true);
  assert.equal(f.spawned(), 1);
  assert.equal(f.scheduler.tick(), false);
});

test('successful child completion sends persisted findings to proof reconciliation', async () => {
  const seen = [];
  const f = fixture({ onScanComplete: status => { seen.push(status); } });
  assert.equal(f.scheduler.tick(), true);
  f.setStatus({
    scannedAt: new Date(1).toISOString(),
    findings: { falseFails: [{ project: 'orbit' }] },
    needsYouFindings: [{ kind: 'false_fail_unproved', project: 'orbit' }],
  });
  f.child.emit('exit', 0, null);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].findings.falseFails[0].project, 'orbit');
  assert.equal(seen[0].needsYouFindings[0].kind, 'false_fail_unproved');
});

test('an interrupted attempt remains ineligible for the configured hourly cadence', () => {
  const f = fixture();
  assert.equal(f.scheduler.tick(), true);
  const startedAt = f.status().lastAttemptStartedAt;
  assert.ok(startedAt);
  f.child.emit('exit', null, 'SIGTERM');
  f.advance(DEFAULT_VERDICT_INTEGRITY_INTERVAL_MS - 1);
  assert.equal(f.scheduler.isDue(), false);
  f.advance(1);
  assert.equal(f.scheduler.isDue(), true);
});

test('the hourly integrity scheduler is the only automatic historical verdict healer', () => {
  const source = readFileSync(new URL('../src/verdict-integrity-scheduler.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /startGitTruthReconcilerScheduler/);
  assert.doesNotMatch(source, /stopGitTruthReconcilerScheduler/);
});
