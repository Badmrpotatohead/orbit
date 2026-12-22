import assert from 'node:assert/strict';
import test from 'node:test';

import {
  BACKGROUND_WORK_PRESSURE_STATES,
  createBackgroundWorkPressureGovernor,
} from '../src/background-work-pressure-governor.js';

function pressureSample(sampledAt, status, averageMs = 0, maxMs = 0) {
  return {
    sampledAt,
    responsiveness: {
      status,
      averageMs,
      maxMs,
      averageBudgetMs: 50,
      maxBudgetMs: 200,
    },
  };
}

test('background deferral enters on repeated unique breaches and recovers with hysteresis', () => {
  let clock = 1_000;
  let pressure = pressureSample('breach-1', 'breached', 60, 250);
  const governor = createBackgroundWorkPressureGovernor({
    getPressureSnapshot: () => pressure,
    now: () => clock,
    entrySamples: 2,
    recoverySamples: 3,
  });

  const firstNoise = governor.decide({ project: 'repo-a', workId: 'scan-a' });
  assert.equal(firstNoise.run, true, 'one noisy sample must not throttle background work');
  const duplicateNoise = governor.decide({ project: 'repo-b', workId: 'scan-b' });
  assert.equal(duplicateNoise.run, true, 're-reading one cached sample must not advance hysteresis');
  assert.equal(governor.snapshot().consecutiveBreaches, 1);

  pressure = pressureSample('breach-2', 'breached', 65, 260);
  const deferred = governor.decide({ project: 'repo-a', workId: 'scan-a' });
  assert.equal(deferred.run, false);
  assert.equal(deferred.retryAfterMs, 30_000);
  assert.equal(deferred.retryAtMs, 31_000);
  assert.equal(governor.snapshot().state, BACKGROUND_WORK_PRESSURE_STATES.DEFERRING);

  pressure = pressureSample('healthy-1', 'within-budget', 20, 80);
  assert.equal(governor.decide({ project: 'repo-a', workId: 'scan-a' }).run, false);
  assert.equal(governor.snapshot().state, BACKGROUND_WORK_PRESSURE_STATES.RECOVERING);
  governor.decide({ project: 'repo-b', workId: 'scan-b' });
  assert.equal(governor.snapshot().consecutiveHealthy, 1, 'cached healthy sample counts once');

  pressure = pressureSample('healthy-2', 'within-budget', 20, 80);
  assert.equal(governor.decide({ project: 'repo-a', workId: 'scan-a' }).run, false);
  pressure = pressureSample('healthy-3', 'within-budget', 20, 80);
  const recovered = governor.decide({ project: 'repo-a', workId: 'scan-a' });
  assert.equal(recovered.run, true);
  assert.equal(recovered.reason, 'responsive');
  assert.equal(governor.snapshot().state, BACKGROUND_WORK_PRESSURE_STATES.OPEN);
  assert.deepEqual(governor.snapshot().transitions.map(row => `${row.from}->${row.to}`), [
    'open->deferring',
    'deferring->recovering',
    'recovering->open',
  ]);
});

test('maximum elapsed deferral force-runs background work only while responsiveness remains degraded', () => {
  let clock = 10_000;
  const pressure = pressureSample('breached-1', 'breached', 70, 300);
  const logs = [];
  const governor = createBackgroundWorkPressureGovernor({
    getPressureSnapshot: () => pressure,
    now: () => clock,
    entrySamples: 1,
    maxDeferralMs: 1_000,
    maxDeferrals: 100,
    log: line => logs.push(line),
  });

  const first = governor.decide({ project: 'repo-a', kind: 'projection', workId: 'refresh-1' });
  assert.equal(first.run, false);
  assert.equal(first.deferralCount, 1);
  clock += 999;
  assert.equal(governor.decide({ project: 'repo-a', kind: 'projection', workId: 'refresh-1' }).run, false);
  clock += 1;
  const forced = governor.decide({ project: 'repo-a', kind: 'projection', workId: 'refresh-1' });
  assert.equal(forced.run, true);
  assert.equal(forced.forced, true);
  assert.equal(forced.reason, 'max-deferral-expired');
  assert.equal(forced.waitedMs, 1_000);
  assert.equal(governor.snapshot().pendingCount, 0);
  assert.equal(governor.snapshot().counters.forcedByTime, 1);
  assert.ok(logs.some(line => /force-run.*waited_ms=1000/.test(line)));
  const unchanged = governor.decide({ project: 'repo-a', kind: 'projection', workId: 'refresh-1' });
  assert.equal(unchanged.run, false, 'one cached pressure sample cannot force unchanged work twice');
  assert.equal(unchanged.waitForPressureSample, true);
  assert.equal(governor.snapshot().counters.forcedByTime, 1);
});

test('deferral-count escape counts unique pressure samples, not duplicate callers', () => {
  let pressure = pressureSample('breach-1', 'breached', 75, 300);
  const governor = createBackgroundWorkPressureGovernor({
    getPressureSnapshot: () => pressure,
    now: () => 1_000,
    entrySamples: 1,
    maxDeferralMs: 60_000,
    maxDeferrals: 2,
  });

  assert.equal(governor.decide({ project: 'repo-a', workId: 'work-a' }).deferralCount, 1);
  assert.equal(governor.decide({ project: 'repo-a', workId: 'work-a' }).deferralCount, 1);
  pressure = pressureSample('breach-2', 'breached', 75, 300);
  assert.equal(governor.decide({ project: 'repo-a', workId: 'work-a' }).deferralCount, 2);
  pressure = pressureSample('breach-3', 'breached', 75, 300);
  const forced = governor.decide({ project: 'repo-a', workId: 'work-a' });
  assert.equal(forced.run, true);
  assert.equal(forced.reason, 'max-deferral-count-reached');
  assert.equal(governor.snapshot().counters.forcedByCount, 1);
});

test('per-project work clocks are independent and foreground lanes never defer', () => {
  let clock = 5_000;
  const pressure = pressureSample('breach', 'breached', 75, 300);
  const governor = createBackgroundWorkPressureGovernor({
    getPressureSnapshot: () => pressure,
    now: () => clock,
    entrySamples: 1,
    maxDeferralMs: 100,
    maxDeferrals: 100,
  });

  assert.equal(governor.decide({ project: 'repo-a', workId: 'a' }).run, false);
  assert.equal(governor.decide({ project: 'repo-b', workId: 'b' }).run, false);
  clock += 50;
  governor.decide({ project: 'repo-a', workId: 'a' });
  governor.decide({ project: 'repo-a', workId: 'a-noisy-neighbor' });
  clock += 50;
  const repoB = governor.decide({ project: 'repo-b', workId: 'b' });
  assert.equal(repoB.run, true, 'repo-a activity must not reset repo-b wait');
  assert.equal(repoB.reason, 'max-deferral-expired');

  const interaction = governor.decide({ lane: 'interactive', project: 'repo-a', workId: 'click' });
  assert.equal(interaction.run, true);
  assert.equal(interaction.reason, 'interactive-never-deferred');
  const acceptedLaunch = governor.decide({ lane: 'queued-launch', project: 'repo-c', workId: 'q42' });
  assert.equal(acceptedLaunch.run, true);
  assert.equal(acceptedLaunch.reason, 'queued-launch-never-deferred');
  assert.equal(governor.snapshot().fairnessScope, 'project-work-item');
});

test('one project cannot consume another project pending capacity', () => {
  const pressure = pressureSample('breach', 'critical', 150, 900);
  const governor = createBackgroundWorkPressureGovernor({
    getPressureSnapshot: () => pressure,
    entrySamples: 1,
    maxPendingPerProject: 2,
  });

  assert.equal(governor.decide({ project: 'repo-a', workId: 'a-1' }).run, false);
  assert.equal(governor.decide({ project: 'repo-a', workId: 'a-2' }).run, false);
  const repoAOverflow = governor.decide({ project: 'repo-a', workId: 'a-3' });
  assert.equal(repoAOverflow.run, true);
  assert.equal(repoAOverflow.reason, 'project-pending-cap-escape');

  const repoB = governor.decide({ project: 'repo-b', workId: 'b-1' });
  assert.equal(repoB.run, false, 'repo-b retains its own bounded deferral budget');
  assert.deepEqual(governor.snapshot().pendingByProject, { 'repo-a': 2, 'repo-b': 1 });
});

test('critical responsiveness still releases work at its bounded age ceiling', () => {
  let clock = 1_000;
  const pressure = pressureSample('critical', 'critical', 200, 1_500);
  const governor = createBackgroundWorkPressureGovernor({
    getPressureSnapshot: () => pressure,
    now: () => clock,
    entrySamples: 1,
    maxDeferralMs: 100,
    maxDeferrals: 2,
    maxPendingPerProject: 1,
  });

  assert.equal(governor.decide({ project: 'repo-a', workId: 'held' }).run, false);
  clock += 1_000;
  const held = governor.decide({ project: 'repo-a', workId: 'held' });
  assert.equal(held.run, true);
  assert.equal(held.reason, 'max-deferral-expired');
  const overflow = governor.decide({ project: 'repo-a', workId: 'overflow' });
  assert.equal(overflow.run, false);
  assert.equal(overflow.reason, 'responsiveness-pressure');
  const snapshot = governor.snapshot();
  assert.equal(snapshot.counters.forcedByTime, 1);
  assert.equal(snapshot.counters.forcedByCount, 0);
  assert.equal(snapshot.counters.forcedByProjectCap, 0);
  assert.equal(snapshot.counters.criticalEscapesSuppressed, 0);
  assert.equal(snapshot.counters.criticalOverflowSuppressed, 0);
});

test('run wrapper never executes a deferred task and supports an explicit escape hatch', async () => {
  const pressure = pressureSample('breach', 'breached', 70, 280);
  const governor = createBackgroundWorkPressureGovernor({
    getPressureSnapshot: () => pressure,
    entrySamples: 1,
  });
  let executions = 0;
  const deferred = await governor.run(() => { executions += 1; }, {
    project: 'repo-a',
    workId: 'maintenance',
  });
  assert.equal(deferred.executed, false);
  assert.equal(executions, 0);

  const forced = await governor.run(() => { executions += 1; return 'done'; }, {
    project: 'repo-a',
    workId: 'maintenance',
    escapeHatch: true,
  });
  assert.equal(forced.executed, true);
  assert.equal(forced.decision.reason, 'explicit-escape-hatch');
  assert.equal(forced.value, 'done');
  assert.equal(executions, 1);
});
