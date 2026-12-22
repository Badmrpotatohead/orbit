import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  createMobileOutputBroadcaster,
  MOBILE_OUTPUT_MAX_BYTES,
} from '../src/mobile-output-broadcast.js';
import { mountAgentRoutes } from '../src/routes/agent.js';

function fakeClock() {
  let now = 0;
  let nextId = 1;
  const timers = new Map();
  return {
    setTimeoutFn(fn, delay) {
      const id = nextId++;
      timers.set(id, { fn, at: now + delay });
      return id;
    },
    clearTimeoutFn(id) { timers.delete(id); },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const next = [...timers.entries()]
          .map(([id, timer]) => ({ id, ...timer }))
          .filter(timer => timer.at <= target)
          .sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        timers.delete(next.id);
        now = next.at;
        next.fn();
      }
      now = target;
    },
  };
}

test('PTY output is ANSI-free, capped, tagged, and throttled per Claude/Codex session', () => {
  const clock = fakeClock();
  const events = [];
  const broadcaster = createMobileOutputBroadcaster({
    broadcastDeployEvent: event => events.push(event),
    setTimeoutFn: clock.setTimeoutFn,
    clearTimeoutFn: clock.clearTimeoutFn,
  });

  broadcaster.watch('orbit--q7248a');
  for (let index = 0; index < 100; index += 1) {
    broadcaster.publish({
      project: 'orbit',
      sessionId: 'orbit--q7248a',
      runner: index % 2 === 0 ? 'claude' : 'codex',
      queueRowId: 7248,
      promptNumber: '7248a',
      data: `\u001b[31m${'x'.repeat(200)}${index}\u001b[0m`,
    });
    clock.advance(10);
  }
  clock.advance(250);

  assert.ok(events.length <= 4, `expected at most four events, got ${events.length}`);
  assert.ok(events.length > 0);
  for (const event of events) {
    assert.equal(event.type, 'output');
    assert.equal(event.project, 'orbit');
    assert.equal(event.sessionId, 'orbit--q7248a');
    assert.equal(event.queueRowId, 7248);
    assert.equal(event.promptNumber, '7248a');
    assert.ok(!event.data.includes('\u001b['));
    assert.ok(Buffer.byteLength(event.data, 'utf8') <= MOBILE_OUTPUT_MAX_BYTES);
  }
  assert.match(events.at(-1).data, /99$/);
});

test('mobile output keeps the desktop publication path separate and PWA output uses row matching', () => {
  const pipeline = readFileSync(join(process.cwd(), 'orbit-mobile', 'src', 'components', 'Pipeline.tsx'), 'utf8');
  assert.match(pipeline, /if \(detail\.type === 'output'\) \{\s*if \(!isSameEntryEvent\(entryRef\.current, detail, sessionId\)\)/);
  assert.match(pipeline, /queueRowId/);
  assert.match(pipeline, /promptNumber/);
});

test('publishToCliStream wires Claude PTY output to the shared mobile event bus', async () => {
  const routes = new Map();
  const app = {
    get(path, ...handlers) { routes.set(`GET ${path}`, handlers.at(-1)); },
    post(path, ...handlers) { routes.set(`POST ${path}`, handlers.at(-1)); },
    delete(path, ...handlers) { routes.set(`DELETE ${path}`, handlers.at(-1)); },
  };
  const events = [];
  const activeCodeProcesses = new Map([
    ['session-1', { slug: 'orbit', runner: 'claude', queueRowId: 7248 }],
  ]);
  const mounted = mountAgentRoutes({
    app,
    config: { projects: { orbit: { path: process.cwd() } } },
    activeCodeProcesses,
    _pipelineDismissedIds: new Set(),
    broadcastDeployEvent: event => events.push(event),
  });

  await routes.get('POST /agent/sessions/:slug/:sessionId/mobile-watch')(
    { params: { slug: 'orbit', sessionId: 'session-1' }, query: {} },
    fakeRes(),
  );
  for (let index = 0; index < 100; index += 1) {
    mounted.publishToCliStream('orbit', 'session-1', {
      type: 'cli-raw',
      agent: 'claude',
      queueRowId: 7248,
      promptNumber: '7248a',
      data: `\u001b[32mchunk-${index}\u001b[0m`,
    });
  }
  await new Promise(resolve => setTimeout(resolve, 300));

  assert.ok(events.length <= 2, `expected throttled mobile events, got ${events.length}`);
  assert.equal(events[0]?.type, 'output');
  assert.equal(events[0]?.sessionId, 'session-1');
  assert.equal(events[0]?.queueRowId, 7248);
  assert.equal(events[0]?.promptNumber, '7248a');
  assert.ok(!events[0]?.data.includes('\u001b['));
});

test('publishToCliStream resolves the prompt number once per session row, not per PTY chunk (#7458)', async () => {
  const routes = new Map();
  const app = {
    get() {},
    post(path, ...handlers) { routes.set(`POST ${path}`, handlers.at(-1)); },
    delete() {},
  };
  const events = [];
  // Seed the per-session cache with a value no queue row could produce. If a
  // chunk re-read the queue row, the broadcast would carry a different number.
  const entry = {
    slug: 'orbit',
    runner: 'claude',
    queueRowId: 7458,
    _cliPromptNumberRowId: 7458,
    _cliPromptNumber: 'cached-7458',
  };
  const mounted = mountAgentRoutes({
    app,
    config: { projects: { orbit: { path: process.cwd() } } },
    activeCodeProcesses: new Map([['session-7458', entry]]),
    _pipelineDismissedIds: new Set(),
    broadcastDeployEvent: event => events.push(event),
  });

  await routes.get('POST /agent/sessions/:slug/:sessionId/mobile-watch')(
    { params: { slug: 'orbit', sessionId: 'session-7458' }, query: {} },
    fakeRes(),
  );
  for (let index = 0; index < 50; index += 1) {
    mounted.publishToCliStream('orbit', 'session-7458', {
      type: 'cli-raw',
      agent: 'claude',
      data: `chunk-${index}`,
    });
  }
  await new Promise(resolve => setTimeout(resolve, 300));

  assert.ok(events.length > 0);
  for (const event of events) {
    assert.equal(event.queueRowId, 7458);
    assert.equal(event.promptNumber, 'cached-7458');
  }
  assert.equal(entry._cliPromptNumberRowId, 7458);
});

function fakeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
}

function mountForWatch({ sessionId, entry }) {
  const routes = new Map();
  const app = {
    get() {},
    post(path, ...handlers) { routes.set(`POST ${path}`, handlers.at(-1)); },
    delete(path, ...handlers) { routes.set(`DELETE ${path}`, handlers.at(-1)); },
  };
  const events = [];
  const mounted = mountAgentRoutes({
    app,
    config: { projects: { orbit: { path: process.cwd() } } },
    activeCodeProcesses: new Map([[sessionId, entry]]),
    _pipelineDismissedIds: new Set(),
    broadcastDeployEvent: event => events.push(event),
  });
  const call = (method, query = {}) => {
    const res = fakeRes();
    return Promise.resolve(routes.get(`${method} /agent/sessions/:slug/:sessionId/mobile-watch`)(
      { params: { slug: 'orbit', sessionId }, query },
      res,
    )).then(() => res);
  };
  return { mounted, events, call };
}

test('unwatched sessions broadcast nothing to the phone and skip the prompt-number lookup (#7459)', async () => {
  const entry = { slug: 'orbit', runner: 'claude', queueRowId: 7459 };
  const { mounted, events } = mountForWatch({ sessionId: 'session-7459', entry });
  for (let index = 0; index < 20; index += 1) {
    mounted.publishToCliStream('orbit', 'session-7459', { type: 'cli-raw', agent: 'claude', data: `chunk-${index}` });
  }
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(events.length, 0);
  assert.equal(entry._cliPromptNumberRowId, undefined);
});

test('opening a phone CLI window returns an ANSI-free catch-up tail; closing it stops the stream (#7459)', async () => {
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'orbit-7459-'));
  try {
    const logPath = join(dir, 'run.log');
    const esc = String.fromCharCode(27);
    writeFileSync(`${logPath}.pty.raw`, `${'y'.repeat(20000)}${esc}[31mlatest line${esc}[0m`);
    const entry = { slug: 'orbit', runner: 'claude', queueRowId: 7459, logPath, _cliPromptNumberRowId: 7459, _cliPromptNumber: '7459' };
    const { mounted, events, call } = mountForWatch({ sessionId: 'session-tail', entry });

    const opened = await call('POST', { tail: '1' });
    assert.equal(opened.body.ok, true);
    assert.ok(opened.body.expiresAt > Date.now());
    assert.match(opened.body.tail, /latest line$/);
    assert.ok(!opened.body.tail.includes(esc));
    assert.ok(opened.body.tail.length <= 8 * 1024);

    mounted.publishToCliStream('orbit', 'session-tail', { type: 'cli-raw', agent: 'claude', data: 'live' });
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(events.length, 1);
    assert.equal(events[0].data, 'live');

    await call('DELETE');
    mounted.publishToCliStream('orbit', 'session-tail', { type: 'cli-raw', agent: 'claude', data: 'after-close' });
    await new Promise(resolve => setTimeout(resolve, 300));
    assert.equal(events.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('watch leases expire when the phone stops renewing (#7459)', () => {
  let now = 1_000;
  const events = [];
  const broadcaster = createMobileOutputBroadcaster({
    broadcastDeployEvent: event => events.push(event),
    watchTtlMs: 45_000,
    now: () => now,
  });
  broadcaster.watch('s');
  assert.equal(broadcaster.isWatched('s'), true);
  now += 44_999;
  assert.equal(broadcaster.isWatched('s'), true);
  now += 2;
  assert.equal(broadcaster.isWatched('s'), false);
  assert.equal(broadcaster.publish({ sessionId: 's', runner: 'claude', data: 'x' }), false);
});
