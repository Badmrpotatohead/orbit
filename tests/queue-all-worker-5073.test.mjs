import assert from 'node:assert/strict';
import test from 'node:test';
import { buildQueueAllPayload } from '../src/queue-all-builder.js';
import { serializeActiveProcessForQueueAll, snapshotActiveProcessesForQueueAll } from '../src/queue-all-active-process-snapshot.js';
import { canonicalQueueAllRequestKey } from '../src/queue-all-build-worker-client.js';

const NOW = Date.parse('2026-07-12T12:00:00.000Z');
const rows = [
  {
    id: 10, project: 'orbit', prompt_number: 5073,
    content: '[Orbit] Prompt #5073 — Unicode 🚀 queue\ncomplexity: high',
    status: 'running', created_at: '2026-07-12 11:00:00', started_at: '2026-07-12 11:59:00',
  },
  {
    id: 9, project: 'orbit', prompt_number: 5072,
    content: `[Orbit] Prompt #5072 — ${'é'.repeat(300)}\ncomplexity: low`,
    status: 'failed', created_at: '2026-07-12 11:00:00', completed_at: '2026-07-12 11:30:00', error: 'boom',
  },
  {
    id: 8, project: 'orbit', prompt_number: 5071,
    content: '[Orbit] Prompt #5071 — equal timestamp\ncomplexity: medium',
    status: 'failed', created_at: '2026-07-12 11:00:00', completed_at: '2026-07-12 11:30:00', error: 'older number',
  },
];

function reader() {
  return { readSnapshot: () => ({ rows: structuredClone(rows), total: rows.length }) };
}

test('active-process snapshot is an explicit primitive allowlist', () => {
  const child = { kill() {} };
  const entry = { queueRowId: 10, pid: 123, exitCode: null, slug: 'orbit', runner: 'codex', resolvedModel: 'gpt-5.6-terra', error: new Error('x'.repeat(1000)), startTime: NOW - 12_000, _child: child, socket: {} };
  const result = serializeActiveProcessForQueueAll(entry, 's1', NOW);
  assert.deepEqual(Object.keys(result), ['sessionId', 'queueRowId', 'pid', 'exitCode', 'slug', 'runner', 'resolvedModel', 'error', 'startedAt', 'elapsed']);
  assert.equal(result.runner, 'codex');
  assert.equal(result.resolvedModel, 'gpt-5.6-terra');
  assert.equal(result.elapsed, 12);
  assert.equal(result.error.length, 512);
  assert.doesNotMatch(JSON.stringify(result), /_child|socket/);
  assert.doesNotThrow(() => structuredClone(snapshotActiveProcessesForQueueAll(new Map([['s1', entry]]), NOW)));
});

test('#5425 running fallback cards prefer live or durable resolved routing over the failed original model', () => {
  const fallbackRow = {
    id: 9520,
    project: 'orbit',
    prompt_number: 5416,
    content: '[Orbit] Prompt #5416 — fallback display fixture',
    status: 'running',
    model: 'gemini-3.1-flash-lite',
    is_fallback: 1,
    fallback_from: 9510,
    metadata: JSON.stringify({ resolvedModel: 'claude-sonnet-5', resolvedRunner: 'claude' }),
    created_at: '2026-07-17 20:53:34',
  };
  const dbReader = { readSnapshot: () => ({ rows: [fallbackRow], total: 1 }) };

  const live = JSON.parse(buildQueueAllPayload({
    dbReader,
    nowMs: NOW,
    params: { activeOnly: false, showAll: true, days: 0, tab: null, limit: 10 },
    config: { projects: { orbit: { display_name: 'Orbit' } } },
    activeProcesses: [{
      sessionId: 'orbit--q9520', queueRowId: 9520, pid: 45180, exitCode: null,
      slug: 'orbit', runner: 'codex', resolvedModel: 'gpt-5.6-terra',
      startedAt: '2026-07-17T20:54:11.390Z', elapsed: 60,
    }],
  }).body).items[0];
  assert.equal(live.model, 'gpt-5.6-terra');
  assert.equal(live.runner, 'codex');

  const durable = JSON.parse(buildQueueAllPayload({
    dbReader,
    nowMs: NOW,
    params: { activeOnly: false, showAll: true, days: 0, tab: null, limit: 10 },
    config: { projects: { orbit: { display_name: 'Orbit' } } },
  }).body).items[0];
  assert.equal(durable.model, 'claude-sonnet-5');
  assert.equal(durable.runner, 'claude');
});

test('awaiting_input keeps the exact owner live in the canonical worker payload', () => {
  const awaitingRow = {
    id: 11,
    project: 'orbit',
    prompt_number: 5865,
    content: '[Orbit] Prompt #5865 — live input fixture',
    status: 'awaiting_input',
    needs_input_question: 'Which channel?',
    created_at: '2026-07-12 11:00:00',
    started_at: '2026-07-12 11:59:00',
  };
  const payload = JSON.parse(buildQueueAllPayload({
    dbReader: { readSnapshot: () => ({ rows: [awaitingRow], total: 1 }) },
    nowMs: NOW,
    params: { activeOnly: false, showAll: true, days: 0, tab: null, limit: 10 },
    config: { projects: { orbit: { display_name: 'Orbit' } } },
    activeProcesses: [{
      sessionId: 'orbit--q11',
      queueRowId: 11,
      pid: 5865,
      exitCode: null,
      slug: 'orbit',
      startedAt: '2026-07-12T11:59:48.000Z',
      elapsed: 12,
    }],
  }).body);
  assert.deepEqual({
    status: payload.items[0].status,
    question: payload.items[0].needsInputQuestion,
    sessionId: payload.items[0].sessionId,
    liveSession: payload.items[0].liveSession,
    liveProcess: payload.items[0].liveProcess,
  }, {
    status: 'awaiting_input',
    question: 'Which channel?',
    sessionId: 'orbit--q11',
    liveSession: true,
    liveProcess: { alive: true, pid: 5865 },
  });
});

test('canonical key separates every request-shape and visibility dimension', () => {
  const base = { activeOnly: false, days: 7, showAll: false, tab: null, limit: 200 };
  const key = canonicalQueueAllRequestKey(base, 'local');
  for (const changed of [
    { ...base, activeOnly: true }, { ...base, days: 30 }, { ...base, showAll: true },
    { ...base, tab: 'active' }, { ...base, limit: 100 },
  ]) assert.notEqual(canonicalQueueAllRequestKey(changed, 'local'), key);
  assert.notEqual(canonicalQueueAllRequestKey(base, 'token:a'), key);
});

test('golden bytes: frozen now, all rows, Unicode sanitization and ordering ties', () => {
  const result = buildQueueAllPayload({
    dbReader: reader(), nowMs: NOW,
    params: { activeOnly: false, showAll: false, days: 7, tab: null, limit: 2 },
    config: { projects: { orbit: { display_name: 'Orbit' } } },
    activeProcesses: [{ sessionId: 's1', queueRowId: 10, pid: 123, exitCode: null, slug: 'orbit', error: null, startedAt: '2026-07-12T11:59:48.000Z', elapsed: 12 }],
  });
  const parsed = JSON.parse(result.body);
  assert.equal(parsed.capped, true);
  assert.equal(parsed.total, 3);
  assert.deepEqual(parsed.items.map(item => item.promptNumber), [5073, 5072]);
  assert.equal(parsed.items[0].elapsed, 12);
  assert.equal(parsed.items[0].description, 'Unicode 🚀 queue');
  assert.equal(parsed.items[1].description.length, 80);
  assert.equal(parsed.items.every(item => item.content === '' && item.contentOmitted === true), true);
  assert.equal(Buffer.from(result.body).equals(Buffer.from(JSON.stringify(parsed))), true);
});

test('golden bytes: activeOnly and tab filters are exact and dynamic snapshots are reapplied', () => {
  const args = {
    dbReader: reader(), nowMs: NOW,
    config: { projects: { orbit: { display_name: 'Orbit' } } },
    params: { activeOnly: true, showAll: false, days: 1, tab: 'active', limit: 100 },
    activeProcesses: [{ sessionId: 's1', queueRowId: 10, pid: 123, exitCode: null, slug: 'orbit', error: null, startedAt: '2026-07-12T11:59:48.000Z', elapsed: 12 }],
  };
  const first = JSON.parse(buildQueueAllPayload(args).body);
  const second = JSON.parse(buildQueueAllPayload({ ...args, nowMs: NOW + 5_000, activeProcesses: [{ ...args.activeProcesses[0], elapsed: 17 }] }).body);
  assert.deepEqual(first.items.map(item => item.promptNumber), [5073]);
  assert.equal(first.items[0].elapsed, 12);
  assert.equal(second.items[0].elapsed, 17);
  assert.notEqual(JSON.stringify(first), JSON.stringify(second));
});

test('worker modules statically enforce readonly open, query_only, transfer and no loaded driver handoff', async () => {
  const { readFile } = await import('node:fs/promises');
  const dbSource = await readFile(new URL('../src/queue-all-worker-db.js', import.meta.url), 'utf8');
  const workerSource = await readFile(new URL('../src/queue-all-build-worker.js', import.meta.url), 'utf8');
  const clientSource = await readFile(new URL('../src/queue-all-build-worker-client.js', import.meta.url), 'utf8');
  assert.match(dbSource, /readonly:\s*true/);
  assert.match(dbSource, /fileMustExist:\s*true/);
  assert.match(dbSource, /query_only\s*=\s*ON/);
  assert.match(workerSource, /\[buffer\]/);
  assert.match(clientSource, /workerData:\s*\{\s*dbPath:\s*queueDb,\s*qaDbPath:\s*qaResultsDb,\s*orbitDir\s*\}/);
  assert.match(clientSource, /job\.deadline\s*<=\s*Date\.now\(\)/);
  assert.doesNotMatch(clientSource, /bodyBuffer[\s\S]{0,120}toString\(['"]utf8['"]\)/);
});

test('routed warm cache is checked before any worker round-trip', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/routes/queue.js', import.meta.url), 'utf8');
  const handler = source.slice(source.indexOf('const _queueAllWorkerHandler'), source.indexOf('// #5209/#7414 — the worker owns'));
  assert.ok(handler.indexOf('if (revisionCached.hit)') < handler.indexOf('queueAllBuild(input'));
  assert.ok(handler.indexOf('if (cached.hit)') < handler.indexOf('queueAllBuild(input'));
  assert.match(handler, /const requestKey = canonicalQueueAllRequestKey/);
  assert.match(handler, /_queueAllLastGood\.get\(requestKey\)/);
  assert.match(handler, /res\.status\(503\)/);
  assert.doesNotMatch(handler, /_legacyQueueAllHandler\(/);
  assert.match(source, /requireLocalhostOrToken,\s*_queueAllWorkerHandler/);
  assert.doesNotMatch(source, /ORBIT_QUEUE_ALL_WORKER_V2/);
  assert.match(handler, /res\.end\(bodyBuffer\)/);
  assert.doesNotMatch(handler, /\.send\(result\.body\)|syncProjectsFromDisk\(\)/);
});
