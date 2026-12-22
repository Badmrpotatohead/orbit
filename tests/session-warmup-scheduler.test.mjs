import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { computeNextRunAt } from '../src/session-warmup-config.js';
import { createSessionWarmupScheduler } from '../src/session-warmup-scheduler.js';

function localTime(year, month, day, hours, minutes) {
  return new Date(year, month - 1, day, hours, minutes, 0, 0);
}

function makeAlarm(id, overrides = {}) {
  const base = {
    id,
    label: '',
    enabled: true,
    providers: ['claude'],
    days: ['mon'],
    time: '07:00',
    recurring: true,
    createdAt: '2026-07-01T00:00:00.000Z',
    nextRunAt: '2026-07-13T11:00:00.000Z',
    revision: 1,
  };
  return { ...base, ...overrides };
}

function makeChild() {
  const child = new EventEmitter();
  child.unref = () => {};
  return child;
}

function createHarness({
  alarms = [makeAlarm('alarm-a')],
  date = localTime(2026, 7, 13, 7, 5),
  spawnProvider = null,
  writeStatus = null,
  modelState = {},
} = {}) {
  let currentDate = date;
  let settings = { sessionWarmupAlarms: alarms, modelState };
  let status = { alarms: {} };
  const attempts = [];
  const logs = [];
  const patchCalls = [];
  const scheduler = createSessionWarmupScheduler({
    getSettings: () => settings,
    readStatus: () => status,
    writeStatus: async (next) => {
      if (writeStatus) await writeStatus(next);
      status = next;
    },
    now: () => currentDate,
    ensureScratchDir: () => {},
    appendLog: (line) => logs.push(line),
    logger: (line) => logs.push(line),
    spawnProvider: (provider, scratchDir, alarm, options) => {
      const child = spawnProvider
        ? spawnProvider(provider, scratchDir, alarm, options)
        : makeChild();
      attempts.push({ provider, scratchDir, alarm, options, child });
      return child;
    },
    patchAlarm: async (id, patch, options) => {
      const current = settings.sessionWarmupAlarms.find((candidate) => candidate.id === id);
      if (!current || current.revision !== options.expectedRevision) return null;
      const next = {
        ...current,
        ...patch,
        nextRunAt: options.advanceNextRunAt
          ? computeNextRunAt(current, options.now)
          : current.nextRunAt,
      };
      settings = {
        ...settings,
        sessionWarmupAlarms: settings.sessionWarmupAlarms.map((candidate) => candidate.id === id ? next : candidate),
      };
      patchCalls.push({ id, patch, options });
      return next;
    },
  });
  return {
    scheduler,
    attempts,
    logs,
    patchCalls,
    getStatus: () => status,
    getAlarm: (id) => settings.sessionWarmupAlarms.find((alarm) => alarm.id === id),
    setAlarms: (next) => { settings = { ...settings, sessionWarmupAlarms: next }; },
    setModelState: (next) => { settings = { ...settings, modelState: next }; },
    setDate: (next) => { currentDate = next; },
  };
}

async function settleChild(harness, child, event, ...args) {
  child.emit(event, ...args);
  await Promise.resolve();
  await harness.scheduler.whenIdle();
}

test('server wires the scheduler to the mtime-cached live config loader', () => {
  const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(serverSource, /getSettings:\s*\(\) => loadConfig\(\)\.settings \|\| \{\}/);
  assert.doesNotMatch(serverSource, /const config = loadConfig\(\);[\s\S]{0,300}startSessionWarmupScheduler/);
  // #8632: each provider warm-up is a terminal plan carrying the selected model.
  for (const provider of ['claude', 'codex', 'gemini']) {
    const call = serverSource.slice(serverSource.indexOf(`buildWarmupPtyPlan('${provider}', {`));
    assert.match(call.slice(0, 160), /message: _warmupMessage, model \}\)/, provider);
  }
});

test('model selection is refreshed immediately before every provider spawn', async () => {
  const firstState = {
    anthropic: [
      { id: 'claude-haiku-4-5', provider: 'anthropic', category: 'chat', curated: true, enabled: true, deprecated: false },
    ],
  };
  const secondState = {
    anthropic: [
      { id: 'claude-sonnet-4-6', provider: 'anthropic', category: 'chat', curated: true, enabled: true, deprecated: false },
    ],
  };
  let harness;
  harness = createHarness({
    alarms: [makeAlarm('alarm-a'), makeAlarm('alarm-b')],
    modelState: firstState,
    spawnProvider: () => {
      if (harness.attempts.length === 0) harness.setModelState(secondState);
      return makeChild();
    },
  });

  assert.equal(await harness.scheduler.tick(), true);
  assert.deepEqual(harness.attempts.map(({ options }) => options.model), [
    'claude-haiku-4-5',
    'claude-sonnet-4-6',
  ]);
  assert.ok(harness.logs.some((line) => line === '[session-warmup] provider=claude model=claude-haiku-4-5'));
});

test('empty model state falls back to the ambient CLI default with a short reason', async () => {
  const harness = createHarness();
  assert.equal(await harness.scheduler.tick(), true);
  assert.deepEqual(harness.attempts[0].options, {});
  assert.ok(harness.logs.includes('[session-warmup] provider=claude model=ambient-default reason=no priced curated candidates'));
});

test('settings changes take effect on the next tick without restarting the scheduler', async () => {
  const harness = createHarness({ alarms: [] });
  assert.equal(await harness.scheduler.tick(), false);
  harness.setAlarms([makeAlarm('live-alarm')]);
  assert.equal(await harness.scheduler.tick(), true);
  assert.deepEqual(harness.attempts.map(({ alarm }) => alarm.id), ['live-alarm']);
});

test('single-flight tick and in-flight occurrence guards prevent duplicate launches', async () => {
  let releaseWrite;
  const writeGate = new Promise((resolve) => { releaseWrite = resolve; });
  let stored = { alarms: {} };
  const harness = createHarness({
    writeStatus: async (next) => {
      await writeGate;
      stored = next;
    },
  });
  const firstTick = harness.scheduler.tick();
  await Promise.resolve();
  assert.equal(await harness.scheduler.tick(), false, 'overlapping tick must be skipped');
  releaseWrite();
  assert.equal(await firstTick, true);
  assert.equal(harness.attempts.length, 1);
  assert.equal(stored.alarms['alarm-a'].providers.claude.state, 'in_flight');
  assert.equal(await harness.scheduler.tick(), false, 'later tick must not relaunch in-flight occurrence');
  assert.equal(harness.attempts.length, 1);
});

test('missing CLI, spawn exception, nonzero exit, signal, and success record terminal outcomes', async (t) => {
  const cases = [
    {
      name: 'missing CLI',
      spawn: () => ({ skipped: true, reason: 'not installed' }),
      expectedState: 'failed',
      log: /error=missing-cli:not installed/,
    },
    {
      name: 'spawn exception',
      spawn: () => { throw new Error('spawn exploded'); },
      expectedState: 'failed',
      log: /error=spawn:spawn exploded/,
    },
    {
      name: 'nonzero exit',
      spawn: () => makeChild(),
      event: ['exit', 9, null],
      expectedState: 'failed',
      log: /error=exit:9/,
    },
    {
      name: 'signal termination',
      spawn: () => makeChild(),
      event: ['exit', null, 'SIGTERM'],
      expectedState: 'failed',
      log: /error=signal:SIGTERM/,
    },
    {
      name: 'success',
      spawn: () => makeChild(),
      event: ['exit', 0, null],
      expectedState: 'succeeded',
      log: /provider=claude success/,
    },
  ];

  for (const outcome of cases) {
    await t.test(outcome.name, async () => {
      const harness = createHarness({ spawnProvider: outcome.spawn });
      assert.equal(await harness.scheduler.tick(), true);
      if (outcome.event) {
        const [event, ...args] = outcome.event;
        await settleChild(harness, harness.attempts[0].child, event, ...args);
      } else {
        await harness.scheduler.whenIdle();
      }
      const record = harness.getStatus().alarms['alarm-a'].providers.claude;
      assert.equal(record.state, outcome.expectedState);
      assert.ok(record.attemptedAt);
      assert.ok(record.completedAt);
      assert.ok(harness.logs.some((line) => outcome.log.test(line)), harness.logs.join('\n'));
    });
  }
});

test('one-time alarm stays enabled after partial failure and retries at its next occurrence', async () => {
  const alarm = makeAlarm('one-time', { providers: ['claude', 'codex'], recurring: false });
  const harness = createHarness({ alarms: [alarm] });
  assert.equal(await harness.scheduler.tick(), true);
  await settleChild(harness, harness.attempts[0].child, 'exit', 0, null);
  await settleChild(harness, harness.attempts[1].child, 'exit', 7, null);

  assert.equal(harness.getAlarm('one-time').enabled, true);
  assert.equal(harness.patchCalls.some((call) => call.patch.enabled === false), false);
  assert.equal(harness.patchCalls.at(-1).options.advanceNextRunAt, true);

  harness.setDate(localTime(2026, 7, 20, 7, 5));
  assert.equal(await harness.scheduler.tick(), true);
  assert.equal(harness.attempts.length, 4);
  const records = harness.getStatus().alarms['one-time'].providers;
  assert.match(records.claude.occurrenceKey, /2026-07-20T07:00$/);
  assert.match(records.codex.occurrenceKey, /2026-07-20T07:00$/);
});

test('one-time alarm disables only after every provider succeeds for the same occurrence', async () => {
  const alarm = makeAlarm('one-time', { providers: ['claude', 'codex'], recurring: false });
  const harness = createHarness({ alarms: [alarm] });
  await harness.scheduler.tick();

  await settleChild(harness, harness.attempts[0].child, 'exit', 0, null);
  assert.equal(harness.getAlarm('one-time').enabled, true);
  await settleChild(harness, harness.attempts[1].child, 'exit', 0, null);
  assert.equal(harness.getAlarm('one-time').enabled, false);
  assert.deepEqual(harness.patchCalls.at(-1).patch, { enabled: false });
  assert.equal(harness.patchCalls.at(-1).options.expectedRevision, 1);
});

test('near-simultaneous provider completions serialize without losing status', async () => {
  const alarm = makeAlarm('concurrent', { providers: ['claude', 'codex'] });
  const harness = createHarness({ alarms: [alarm] });
  await harness.scheduler.tick();
  harness.attempts[0].child.emit('exit', 0, null);
  harness.attempts[1].child.emit('exit', 0, null);
  await Promise.resolve();
  await harness.scheduler.whenIdle();

  const providers = harness.getStatus().alarms.concurrent.providers;
  assert.equal(providers.claude.state, 'succeeded');
  assert.equal(providers.codex.state, 'succeeded');
  assert.equal(harness.patchCalls.length, 1, 'occurrence advancement runs once after both completions');
});

test('editing or deleting an alarm while a child runs makes its callback harmless', async (t) => {
  await t.test('edited revision', async () => {
    const harness = createHarness();
    await harness.scheduler.tick();
    harness.setAlarms([makeAlarm('alarm-a', { revision: 2, time: '08:00' })]);
    await settleChild(harness, harness.attempts[0].child, 'exit', 0, null);
    assert.equal(harness.getStatus().alarms['alarm-a'].providers.claude.state, 'in_flight');
    assert.ok(harness.logs.some((line) => /discarded stale callback/.test(line)));
  });

  await t.test('deleted alarm', async () => {
    const harness = createHarness();
    await harness.scheduler.tick();
    harness.setAlarms([]);
    await settleChild(harness, harness.attempts[0].child, 'exit', 0, null);
    assert.equal(harness.getStatus().alarms['alarm-a'].providers.claude.state, 'in_flight');
    assert.ok(harness.logs.some((line) => /discarded stale callback/.test(line)));
  });
});

test('two alarms sharing a provider keep independent occurrence state', async () => {
  const harness = createHarness({ alarms: [makeAlarm('alarm-a'), makeAlarm('alarm-b')] });
  assert.equal(await harness.scheduler.tick(), true);
  assert.equal(harness.attempts.length, 2);
  const status = harness.getStatus();
  assert.equal(status.alarms['alarm-a'].providers.claude.state, 'in_flight');
  assert.equal(status.alarms['alarm-b'].providers.claude.state, 'in_flight');
  assert.notEqual(
    status.alarms['alarm-a'].providers.claude.occurrenceKey,
    status.alarms['alarm-b'].providers.claude.occurrenceKey,
  );
});
