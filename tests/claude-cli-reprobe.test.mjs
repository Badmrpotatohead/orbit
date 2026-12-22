import test from 'node:test';
import assert from 'node:assert/strict';

import { startClaudeCliReprobe } from '../src/claude-cli-reprobe.js';

function fakeTimers() {
  const state = { fn: null, cleared: false };
  return {
    state,
    setIntervalFn: (fn) => { state.fn = fn; return { unref() {} }; },
    clearIntervalFn: () => { state.cleared = true; },
  };
}

test('Claude Code installed after startup is picked up and polling stops', async () => {
  const timers = fakeTimers();
  let found = false;
  let installed = false;
  const seen = [];
  const { tick } = startClaudeCliReprobe({
    resolve: async () => (installed ? '/home/u/.local/bin/claude' : null),
    isFound: () => found,
    onFound: async (path) => { found = true; seen.push(path); },
    ...timers,
  });
  await tick();
  assert.deepEqual(seen, []);
  assert.equal(timers.state.cleared, false);
  installed = true;
  await tick();
  assert.deepEqual(seen, ['/home/u/.local/bin/claude']);
  assert.equal(timers.state.cleared, true);
  await tick();
  assert.equal(seen.length, 1);
});

test('stops without probing once something else found the CLI', async () => {
  const timers = fakeTimers();
  let probes = 0;
  const { tick } = startClaudeCliReprobe({
    resolve: async () => { probes += 1; return null; },
    isFound: () => true,
    onFound: async () => assert.fail('must not report'),
    ...timers,
  });
  await tick();
  assert.equal(probes, 0);
  assert.equal(timers.state.cleared, true);
});

test('never runs two probes at once and survives a failing probe', async () => {
  const timers = fakeTimers();
  let release;
  let probes = 0;
  const logs = [];
  const { tick } = startClaudeCliReprobe({
    resolve: () => { probes += 1; return new Promise((r, reject) => { release = () => reject(new Error('boom')); }); },
    isFound: () => false,
    onFound: async () => {},
    log: (m) => logs.push(m),
    ...timers,
  });
  const first = tick();
  await tick();
  assert.equal(probes, 1);
  release();
  await first;
  assert.match(logs.join('\n'), /re-probe failed: boom/);
  assert.equal(timers.state.cleared, false);
});
