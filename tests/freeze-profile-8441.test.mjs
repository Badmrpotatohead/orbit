import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

import { createFreezeProfiler, retainFreezeProfiles } from '../src/freeze-profile.js';
import { summarizeProfile } from '../scripts/summarize-freeze-profile.mjs';

function harness(options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-freeze-profile-'));
  const calls = [];
  const logs = [];
  const sessions = [];
  const state = { clock: 1_000_000 };
  const connect = async () => {
    const session = {
      closed: false,
      async send(method) {
        calls.push(method);
        if (method === 'Profiler.stop') return { profile: { nodes: [], samples: [], timeDeltas: [] } };
      },
      close() { this.closed = true; },
    };
    sessions.push(session);
    return session;
  };
  const listTargets = async () => [{ webSocketDebuggerUrl: 'ws://fake' }];
  const profiler = createFreezeProfiler({
    directory, log: line => logs.push(line), now: () => state.clock, connect, listTargets, ...options,
  });
  const cleanup = () => rmSync(directory, { recursive: true, force: true });
  return { directory, calls, logs, sessions, state, profiler, cleanup };
}
const target = { port: 1, expectedWebSocketUrl: 'ws://fake', processGeneration: 'g1' };
const files = directory => readdirSync(directory).filter(name => name.endsWith('.cpuprofile'));

test('start then stop writes a profile with metadata', async () => {
  const h = harness();
  try {
    assert.equal(h.profiler.start(target), true);
    h.state.clock += 4000;
    await h.profiler.stop('recovered');
    assert.deepEqual(h.calls, ['Profiler.enable', 'Profiler.start', 'Profiler.stop']);
    const [name] = files(h.directory);
    const written = JSON.parse(readFileSync(join(h.directory, name), 'utf8'));
    assert.equal(written.orbitFreezeProfile.stopReason, 'recovered');
    assert.equal(written.orbitFreezeProfile.degradedDurationMs, 4000);
    assert.ok(written.orbitFreezeProfile.startedAt && written.orbitFreezeProfile.stoppedAt);
    assert.ok(h.sessions[0].closed);
    assert.equal(h.profiler.active, false);
  } finally { h.cleanup(); }
});

test('hard cap stops the profile on its own', async () => {
  const h = harness({ maxProfileMs: 30 });
  try {
    h.profiler.start(target);
    await delay(150);
    const [name] = files(h.directory);
    assert.equal(JSON.parse(readFileSync(join(h.directory, name), 'utf8')).orbitFreezeProfile.stopReason, 'cap');
    assert.equal(h.profiler.active, false);
  } finally { h.cleanup(); }
});

test('cooldown allows one profile per window and ignores a second start while running', async () => {
  const h = harness();
  try {
    assert.equal(h.profiler.start(target), true);
    assert.equal(h.profiler.start(target), false, 'already running');
    await h.profiler.stop('recovered');
    h.state.clock += 9 * 60 * 1000;
    assert.equal(h.profiler.start(target), false, 'inside cooldown');
    h.state.clock += 2 * 60 * 1000;
    assert.equal(h.profiler.start(target), true, 'after cooldown');
    await h.profiler.stop('recovered');
  } finally { h.cleanup(); }
});

test('abandon discards the profile and closes the session', async () => {
  const h = harness();
  try {
    h.profiler.start(target);
    await delay(20);
    h.profiler.abandon('server replaced');
    await delay(20);
    assert.equal(files(h.directory).length, 0);
    assert.ok(!h.calls.includes('Profiler.stop'));
    assert.ok(h.sessions[0].closed);
    assert.equal(h.profiler.active, false);
  } finally { h.cleanup(); }
});

test('abandon before the inspector connects still closes the late session', async () => {
  const h = harness();
  try {
    h.profiler.start(target);
    h.profiler.abandon('server exited');
    await delay(20);
    assert.equal(files(h.directory).length, 0);
    assert.ok(h.sessions.every(session => session.closed));
  } finally { h.cleanup(); }
});

test('inspector failure is logged and never throws', async () => {
  const h = harness({ listTargets: async () => null });
  try {
    assert.equal(h.profiler.start(target), true);
    await delay(20);
    assert.ok(h.logs.some(line => line.includes('could not start')));
    assert.equal(h.profiler.active, false);
  } finally { h.cleanup(); }
});

test('retention keeps the newest 20 of 25 profiles', () => {
  const directory = mkdtempSync(join(tmpdir(), 'orbit-freeze-profile-retention-'));
  try {
    for (let index = 0; index < 25; index++) {
      const file = join(directory, `${String(index).padStart(2, '0')}.cpuprofile`);
      writeFileSync(file, '{}');
      utimesSync(file, 1000 + index, 1000 + index);
    }
    retainFreezeProfiles(directory);
    const left = readdirSync(directory);
    assert.equal(left.length, 20);
    assert.ok(!left.includes('00.cpuprofile') && left.includes('24.cpuprofile'));
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('summarizer ranks self and total time by function and file', () => {
  const frame = (functionName, url, lineNumber) => ({ functionName, url, lineNumber });
  const profile = {
    nodes: [
      { id: 1, callFrame: frame('(root)', '', -1), children: [2] },
      { id: 2, callFrame: frame('outer', 'file:///a.js', 9), children: [3, 4] },
      { id: 3, callFrame: frame('hot', 'file:///b.js', 0), children: [] },
      { id: 4, callFrame: frame('outer', 'file:///a.js', 9), children: [] }, // recursion
    ],
    samples: [3, 3, 4],
    timeDeltas: [0, 4000, 1000],
  };
  const summary = summarizeProfile(profile, 25);
  assert.equal(summary.totalMs, 5);
  assert.equal(summary.fn.self[0].label, 'hot file:///b.js:1');
  assert.equal(summary.fn.self[0].ms, 5);
  const outer = summary.fn.total.find(entry => entry.label.startsWith('outer'));
  assert.equal(outer.ms, 5, 'recursive frame counted once per sample');
  assert.equal(summary.file.total.find(entry => entry.label === 'file:///a.js').ms, 5);
  assert.equal(summary.file.self.find(entry => entry.label === 'file:///b.js').ms, 5);
});
