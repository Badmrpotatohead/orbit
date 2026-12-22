import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import { _agyRetryResponseFromQuota, _buildAntigravitySlot } from '../src/routes/devtools.js';

test('AGY quota slot prefers fresh exhausted status-line telemetry over stale usage panel', () => {
  const now = Date.parse('2026-07-05T19:24:00.000Z');
  const staleUsage = {
    source: 'usage-cli',
    lastUpdated: now - 90 * 60 * 1000,
    account: 'user@example.com',
    groups: {
      gemini: {
        label: 'Gemini Models',
        fiveHour: { usedPct: 0, remainingPct: 100, resetsAt: null, resetsInText: null },
        weekly: { usedPct: 0, remainingPct: 100, resetsAt: null, resetsInText: null },
      },
    },
  };
  const statusLine = {
    source: 'agy-statusline',
    lastUpdated: now,
    meters: {
      'gemini-5h': {
        meter: 'gemini-5h',
        firstRemainingFraction: 0.2,
        lastRemainingFraction: 0,
        resetTime: '2026-07-05T23:00:00.000Z',
        resetInSeconds: 12960,
        timestampMs: now,
        conversationId: 'conv-exhausted',
        modelId: 'gemini-2.5-pro',
        source: 'agy-statusline',
      },
    },
  };

  const slot = _buildAntigravitySlot({ status: 'ok', models: [] }, staleUsage, now, 10 * 60 * 1000, statusLine);

  assert.equal(slot.status, 'degraded');
  assert.equal(slot.source, 'agy-statusline');
  assert.equal(slot.freshnessSource, 'status-line');
  assert.equal(slot.staleReason, 'usage panel stale; using status-line quota telemetry');
  assert.equal(slot.groups.gemini.fiveHour.usedPct, 100);
  assert.equal(slot.groups.gemini.fiveHour.remainingPct, 0);
  assert.equal(slot.groups.gemini.fiveHour.conversationId, 'conv-exhausted');
  assert.equal(slot.usagePanel.stale, true);
});

test('AGY quota slot keeps fresh usage panel as primary source', () => {
  const now = Date.parse('2026-07-05T19:24:00.000Z');
  const freshUsage = {
    source: 'usage-cli',
    lastUpdated: now - 60_000,
    groups: {
      gemini: {
        label: 'Gemini Models',
        fiveHour: { usedPct: 12, remainingPct: 88, resetsAt: null, resetsInText: null },
      },
    },
  };
  const slot = _buildAntigravitySlot({ status: 'ok', models: [] }, freshUsage, now, 10 * 60 * 1000, {
    lastUpdated: now,
    meters: {
      'gemini-5h': { meter: 'gemini-5h', lastRemainingFraction: 0, timestampMs: now },
    },
  });

  assert.equal(slot.source, 'usage-cli');
  assert.equal(slot.groups.gemini.fiveHour.usedPct, 12);
  assert.equal(slot.stale, false);
});

test('quota drawer renderer includes AGY source and stale usage labels', () => {
  const source = fs.readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(source, /status line/);
  assert.match(source, /usage panel stale/);
  assert.match(source, /as of .*_quotaClockLabel/);
});

test('retry-agy response marks stale snapshots as degraded with a reason', () => {
  const response = _agyRetryResponseFromQuota({
    status: 'ok',
    source: 'usage-cli',
    stale: true,
    staleReason: 'usage panel stale',
    groups: { gemini: { fiveHour: { usedPct: 0 } } },
  });

  assert.equal(response.ok, true);
  assert.equal(response.degraded, true);
  assert.equal(response.stale, true);
  assert.equal(response.reason, 'usage panel stale');
});
