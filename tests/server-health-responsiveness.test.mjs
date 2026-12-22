import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  createDashboardPollMonitor,
  deriveServerHealthStatus,
} from '../src/health-liveness-cache.js';

function healthFor({
  averageMs = 0,
  maxMs = 0,
  blockCount = 0,
  blocksOver250Ms = 0,
  activeAgents = 0,
  p95Ms = 0,
  missedCount = 0,
  probeFailures = 0,
  queueRunner = { alive: true },
  nowMs = 1_000_000,
} = {}) {
  return deriveServerHealthStatus({
    pressure: {
      responsiveness: {
        status: averageMs > 50 || maxMs > 200 ? 'critical' : 'within-budget',
        averageMs,
        maxMs,
        averageBudgetMs: 50,
        maxBudgetMs: 200,
      },
      components: {
        activeAgents,
        eventLoop: { averageMs, maxMs, blockCount, blocksOver250Ms },
      },
    },
    dashboardPolls: { p95Ms, missedCount },
    healthChecks: { consecutiveFailures: probeFailures },
    queueRunner,
    now: () => nowMs,
  });
}

test('quiet idle profile is ok while retaining raw responsiveness diagnostics', () => {
  const health = healthFor({ averageMs: 12, maxMs: 48 });
  assert.equal(health.status, 'ok');
  assert.equal(health.liveness, 'alive');
  assert.equal(health.responsiveness.averageMs, 12);
  assert.equal(health.responsiveness.maxMs, 48);
  assert.equal(health.operatorImpact.p95DashboardPollMs, 0);
  assert.deepEqual(health.degradedReasons, []);
});

test('overnight active-agent profile is working, not degraded, despite a 195ms average', () => {
  const health = healthFor({
    averageMs: 195,
    maxMs: 964,
    blockCount: 52,
    blocksOver250Ms: 52,
    activeAgents: 5,
    p95Ms: 340,
  });
  assert.equal(health.status, 'working');
  assert.equal(health.responsiveness.averageMs, 195, 'raw loop average stays in /health');
  assert.equal(health.operatorImpact.blocksOver250MsPerMinute, 52);
  assert.deepEqual(health.degradedReasons, []);
});

test('the 35–57s freeze profile is critical with an operator-readable stall reason', () => {
  const health = healthFor({
    averageMs: 195,
    maxMs: 57_000,
    blockCount: 4,
    blocksOver250Ms: 4,
    activeAgents: 5,
  });
  assert.equal(health.status, 'critical');
  assert.ok(health.degradedReasons.includes('stall-burst-57s'));
});

test('the MCP-outage profile is critical when dashboard polls miss and the queue runner is hung', () => {
  const health = healthFor({
    p95Ms: 5_800,
    missedCount: 2,
    probeFailures: 2,
    queueRunner: { alive: true, lastPollAt: 800_000, pollDeadlineMs: 90_000 },
  });
  assert.equal(health.status, 'critical');
  assert.ok(health.degradedReasons.includes('p95-response-5800ms'));
  assert.ok(health.degradedReasons.includes('health-probe-missed'));
  assert.ok(health.degradedReasons.includes('queue-runner-hung-200s'));
});

test('event-loop and memory pressure are exposed without declaring the process dead', () => {
  const health = deriveServerHealthStatus({
    eventLoop: { status: 'degraded' },
    pressure: { responsiveness: { status: 'within-budget' } },
    memoryGuard: { level: 'critical' },
  });

  assert.equal(health.liveness, 'alive');
  assert.equal(health.status, 'degraded');
  assert.deepEqual(health.degradedReasons, ['memory-critical']);
});

test('dashboard poll monitor keeps a bounded rolling p95 for the dashboard poll routes only', () => {
  let nowMs = 0;
  const monitor = createDashboardPollMonitor({ now: () => nowMs });
  monitor.record({ path: '/health', durationMs: 100 });
  monitor.record({ path: '/status', durationMs: 1_900 });
  monitor.record({ path: '/projects', durationMs: 9_999 });
  assert.deepEqual(monitor.snapshot(), {
    windowMs: 60_000,
    sampleCount: 2,
    p95Ms: 1_900,
    lateCount: 0,
    missedCount: 0,
    statusP95Ms: 1_900,
    statusMissedCount: 0,
  });
  nowMs = 60_001;
  assert.equal(monitor.snapshot().sampleCount, 0, 'expired samples leave the verdict window');
});

test('the production health payload records polling evidence and exposes the operator verdict', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(source, /createDashboardPollMonitor\(\)/);
  assert.match(source, /dashboardPolls: _dashboardPollMonitor\.snapshot\(\)/);
  assert.match(source, /operatorImpact: healthState\.operatorImpact/);
  assert.match(dashboard, /working: 'Server online'/);
  assert.match(dashboard, /degraded: 'Server online'/);
  assert.match(dashboard, /slow: 'Server slow'/);
  assert.match(dashboard, /critical: 'Server critical'/);
});
