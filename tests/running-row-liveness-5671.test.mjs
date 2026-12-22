import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { createRunningRowLivenessProbe } from '../src/running-row-liveness.js';

function harness({
  processRow = { id: 1, queue_row_id: 42, pid: 321, os_start_identity: '321:start' },
  identity = { verdict: 'unknown', reason: 'probe-unavailable' },
  stats = [
    { size: 10, mtimeMs: 100, dev: 1, ino: 2, birthtimeMs: 50 },
    { size: 10, mtimeMs: 100, dev: 1, ino: 2, birthtimeMs: 50 },
  ],
  promptLogPath = 'prompt.log',
} = {}) {
  let clock = 1_000;
  let processReads = 0;
  let identityReads = 0;
  let pathReads = 0;
  let statReads = 0;
  const lines = [];
  const probe = createRunningRowLivenessProbe({
    getActiveProcessRow: async () => {
      processReads++;
      return processRow;
    },
    compareIdentity: async () => {
      identityReads++;
      return identity;
    },
    resolvePromptLogPath: async () => {
      pathReads++;
      return promptLogPath;
    },
    statFile: async () => stats[Math.min(statReads++, stats.length - 1)],
    sleep: async (ms) => { clock += ms; },
    now: () => clock,
    log: (line) => lines.push(line),
  });
  return {
    probe,
    lines,
    counts: () => ({ processReads, identityReads, pathReads, statReads }),
  };
}

test('alive-by-pid has the exact verdict shape and skips the file probe', async () => {
  const h = harness({ identity: { verdict: 'alive', signal: 'pid-identity' } });
  assert.deepEqual(await h.probe.probe({ id: 42 }), {
    verdict: 'alive', signal: 'pid-identity', observedAtMs: 1_000,
  });
  assert.deepEqual(h.counts(), { processReads: 1, identityReads: 1, pathReads: 0, statReads: 0 });
  assert.deepEqual(h.lines, [
    '[running-row-liveness] queue_row_id=42 verdict=alive signal=pid-identity elapsed_ms=0',
  ]);
});

test('alive-by-log-growth follows an unknown PID identity result', async () => {
  const h = harness({
    stats: [
      { size: 10, mtimeMs: 100, dev: 1, ino: 2, birthtimeMs: 50 },
      { size: 12, mtimeMs: 101, dev: 1, ino: 2, birthtimeMs: 50 },
    ],
  });
  assert.deepEqual(await h.probe.probe({ id: 42 }), {
    verdict: 'alive', signal: 'prompt-log-growth', observedAtMs: 3_000,
  });
  assert.deepEqual(h.counts(), { processReads: 1, identityReads: 1, pathReads: 1, statReads: 2 });
});

test('identity mismatch without growth is unknown, never dead', async () => {
  const h = harness({ identity: { verdict: 'unknown', reason: 'identity-mismatch' } });
  assert.deepEqual(await h.probe.probe({ id: 42 }), {
    verdict: 'unknown', reason: 'prompt-log-no-growth', observedAtMs: 3_000,
  });
});

test('identity mismatch with growth is alive by the independent file signal', async () => {
  const h = harness({
    identity: { verdict: 'unknown', reason: 'identity-mismatch' },
    stats: [
      { size: 10, mtimeMs: 100, dev: 1, ino: 2, birthtimeMs: 50 },
      { size: 11, mtimeMs: 101, dev: 1, ino: 2, birthtimeMs: 50 },
    ],
  });
  assert.deepEqual(await h.probe.probe({ id: 42 }), {
    verdict: 'alive', signal: 'prompt-log-growth', observedAtMs: 3_000,
  });
});

test('no active process row, missing log, rotation, and replacement are unknown', async (t) => {
  await t.test('no active process row', async () => {
    const h = harness({ processRow: null });
    assert.deepEqual(await h.probe.probe({ id: 42 }), {
      verdict: 'unknown', reason: 'no-active-process-row', observedAtMs: 1_000,
    });
    assert.deepEqual(h.counts(), { processReads: 1, identityReads: 0, pathReads: 0, statReads: 0 });
  });

  await t.test('missing prompt log', async () => {
    const h = harness({ promptLogPath: null });
    assert.deepEqual(await h.probe.probe({ id: 42 }), {
      verdict: 'unknown', reason: 'prompt-log-missing', observedAtMs: 1_000,
    });
  });

  await t.test('rotated prompt log', async () => {
    const h = harness({
      stats: [
        { size: 10, mtimeMs: 100, dev: 1, ino: 2, birthtimeMs: 50 },
        { size: 2, mtimeMs: 110, dev: 1, ino: 2, birthtimeMs: 50 },
      ],
    });
    assert.deepEqual(await h.probe.probe({ id: 42 }), {
      verdict: 'unknown', reason: 'prompt-log-rotated', observedAtMs: 3_000,
    });
  });

  await t.test('replaced prompt log', async () => {
    const h = harness({
      stats: [
        { size: 10, mtimeMs: 100, dev: 1, ino: 2, birthtimeMs: 50 },
        { size: 20, mtimeMs: 110, dev: 1, ino: 3, birthtimeMs: 60 },
      ],
    });
    assert.deepEqual(await h.probe.probe({ id: 42 }), {
      verdict: 'unknown', reason: 'prompt-log-replaced', observedAtMs: 3_000,
    });
  });
});

test('two overlapping probes for one row share exactly one observation', async () => {
  let releaseObservation;
  let processReads = 0;
  let statReads = 0;
  const lines = [];
  const probe = createRunningRowLivenessProbe({
    getActiveProcessRow: async () => {
      processReads++;
      return { pid: 321, os_start_identity: '321:start' };
    },
    compareIdentity: async () => ({ verdict: 'unknown', reason: 'identity-mismatch' }),
    resolvePromptLogPath: async () => 'prompt.log',
    statFile: async () => ({ size: statReads++ === 0 ? 10 : 11, mtimeMs: statReads, dev: 1, ino: 2, birthtimeMs: 50 }),
    sleep: () => new Promise((resolve) => { releaseObservation = resolve; }),
    now: () => 1_000,
    log: (line) => lines.push(line),
  });

  const first = probe.probe({ id: 42 });
  const second = probe.probe({ id: 42 });
  while (!releaseObservation) await Promise.resolve();
  releaseObservation();

  assert.deepEqual(await first, await second);
  assert.equal(processReads, 1);
  assert.equal(statReads, 2);
  assert.equal(lines.length, 1);
});

test('a whole-sweep deadline resolves a straggler to unknown', async () => {
  let releaseObservation;
  let fireDeadline;
  const lines = [];
  const timer = { unref() {} };
  const probe = createRunningRowLivenessProbe({
    getActiveProcessRow: async () => ({ pid: 321, os_start_identity: '321:start' }),
    compareIdentity: async () => ({ verdict: 'unknown', reason: 'identity-mismatch' }),
    resolvePromptLogPath: async () => 'prompt.log',
    statFile: async () => ({ size: 10, mtimeMs: 100, dev: 1, ino: 2, birthtimeMs: 50 }),
    sleep: () => new Promise((resolve) => { releaseObservation = resolve; }),
    now: () => 1_000,
    setTimer: (callback) => { fireDeadline = callback; return timer; },
    clearTimer: () => {},
    log: (line) => lines.push(line),
  });

  const resultPromise = probe.probe({ id: 42 }, { deadlineAtMs: 1_001 });
  while (!releaseObservation) await Promise.resolve();
  fireDeadline();
  assert.deepEqual(await resultPromise, {
    verdict: 'unknown', reason: 'sweep-deadline', observedAtMs: 1_000,
  });

  releaseObservation();
  while (lines.length === 0) await Promise.resolve();
  assert.equal(lines.length, 1);
});

test('server wiring loads every exact process candidate and awaits every boolean use', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const queryStart = source.indexOf(
    'SELECT id, queue_row_id, session_id, project, pid, os_start_identity,',
  );
  const queryEnd = source.indexOf('`).all(Number(row?.id) || -1)', queryStart);
  const query = source.slice(queryStart, queryEnd);
  assert.match(query, /WHERE queue_row_id = \?/);
  assert.match(query, /ORDER BY started_at_ms DESC, id DESC/);
  assert.doesNotMatch(query, /exited_at IS NULL/);
  assert.doesNotMatch(query, /reaped_at IS NULL/);
  assert.doesNotMatch(query, /LIMIT 1/);

  const ownershipStart = source.indexOf('function _readStalledRunDetectorOwnership');
  const ownershipEnd = source.indexOf('\n  const _durableRunningRowLivenessProbe', ownershipStart);
  const ownership = source.slice(ownershipStart, ownershipEnd);
  assert.match(ownership, /planStalledRunDetectorOwnership/);
  assert.match(ownership, /activeEntry:\s*entry \? activeCodeProcesses\.get\(sessionId\) : null/);
  assert.match(ownership, /processRows/);

  assert.doesNotMatch(source, /_runningRowHasLiveProcess/);
  assert.match(
    source,
    /const processLiveness = await _probeRunningRowLiveness\(row, processState\.entry, processState\.sessionId\)/,
  );
  assert.match(
    source,
    /const pending = _probeRunningRowLiveness\(row, processState\.entry, processState\.sessionId, \{[\s\S]*deadlineAtMs: livenessDeadlineAtMs/,
  );
  assert.match(source, /const recoveryLiveness = await livenessByRow\.get\(row\.id\)/);
  assert.match(source, /if \(recoveryLiveness\?\.verdict !== 'dead'\)/);
});
