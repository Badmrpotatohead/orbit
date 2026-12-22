import { test, mock } from 'node:test';
import assert from 'node:assert/strict';

import { runExternalSyncPass, startExternalSyncPoller } from '../src/external-sync.js';

function closedGate() {
  const held = new Map();
  return {
    requests: 0,
    request(name, task) {
      this.requests += 1;
      if (!held.has(name)) held.set(name, task);
      return Promise.resolve(held.has(name) && this.requests > 1
        ? { skipped: true, coalesced: true }
        : { held: true });
    },
    async open() {
      for (const task of held.values()) await task();
      held.clear();
    },
  };
}

test('external sync does not enqueue maintenance during desktop startup', async () => {
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    const gate = closedGate();
    let calls = 0;
    startExternalSyncPoller(
      () => { calls += 1; return { projects: {} }; },
      300_000,
      { bootReadinessGate: gate },
    );
    assert.equal(calls, 0);
    assert.equal(gate.requests, 0);
    await gate.open();
    assert.equal(calls, 0, 'opening the readiness gate must not start external sync');
  } finally {
    mock.timers.reset();
  }
});

test('periodic external sync waits behind readiness and coalesces while closed', async () => {
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    const gate = closedGate();
    let calls = 0;
    startExternalSyncPoller(
      () => { calls += 1; return { projects: {} }; },
      300_000,
      { bootReadinessGate: gate },
    );
    mock.timers.tick(300_000);
    mock.timers.tick(300_000);
    assert.equal(calls, 0, 'periodic trigger bypassed the closed barrier');
    assert.equal(gate.requests, 2);
    await gate.open();
    assert.equal(calls, 1, 'held interval requests must coalesce');
  } finally {
    mock.timers.reset();
  }
});

test('poll passes rotate through a bounded number of projects', async () => {
  const projects = Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map(slug => [slug, { path: slug }]));
  const visited = [];
  const options = {
    maxProjectsPerPass: 2,
    maxGitCalls: 6,
    maxRuntimeMs: 30_000,
    syncProject: async slug => { visited.push(slug); return 0; },
  };
  await runExternalSyncPass(() => ({ projects }), options);
  await runExternalSyncPass(() => ({ projects }), options);
  assert.deepEqual(visited, ['a', 'b', 'c', 'd']);
});

test('poller submits abortable, time-bounded maintenance to the I/O governor', async () => {
  mock.timers.enable({ apis: ['setInterval'] });
  try {
    let governorOptions = null;
    const ioGovernor = {
      run(_label, task, options) {
        governorOptions = options;
        return task(new AbortController().signal);
      },
    };
    startExternalSyncPoller(
      () => ({ projects: {} }),
      300_000,
      { ioGovernor },
    );
    mock.timers.tick(300_000);
    await Promise.resolve();
    assert.equal(governorOptions?.abortable, true);
    assert.equal(governorOptions?.maxRuntimeMs, 30_000);
  } finally {
    mock.timers.reset();
  }
});
