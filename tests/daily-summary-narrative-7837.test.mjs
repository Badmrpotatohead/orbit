import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import Database from 'better-sqlite3';
import { mountDailySummaryRoutes } from '../src/routes/daily-summary.js';
import { configureAgentWorkService, createAgentWorkService } from '../src/agent-work-service.js';
import { completeAgentWorkItem, ensureAgentWorkSchema, listAgentWorkItems } from '../src/agent-work-store.js';

const summary = {
  totals: { count: 3, fail: 0 },
  projects: [{ name: 'Orbit', count: 3, fail: 0 }],
  milestoneCandidates: [],
};

// #8582 — the story is agent work. These tests keep #7837's distinct, logged
// failure reasons and add the agent path: no model is called on any of them.
function narrativeRoute({ disabled = false } = {}) {
  let handler;
  const calls = [];
  const logs = [];
  const db = new Database(':memory:');
  ensureAgentWorkSchema(db);
  configureAgentWorkService(createAgentWorkService({ getDb: () => db }));
  mountDailySummaryRoutes({
    app: {
      get() {},
      post(path, ...args) { if (path === '/api/daily-summary/narrative') handler = args.at(-1); },
    },
    config: { projects: { orbit: { path: '/orbit' } }, settings: { dailySummaryAutoEnabled: !disabled } },
    resolveSivantsJwt: () => 'test-session',
    resolveGoogleApiKey: () => null,
    callSivants: async (...args) => { calls.push(args); return {}; },
    getCompletionProjectionEntries: async () => [],
    logFn: (line) => logs.push(line),
  });
  return {
    db,
    calls,
    logs,
    async request(data = summary, { force = true } = {}) {
      let body;
      await handler({ body: { data, force } }, { json(value) { body = value; return this; }, status() { return this; } });
      return body;
    },
  };
}

test.afterEach(() => configureAgentWorkService(null));

test('narrative failures keep distinct reasons and messages, and are logged', async () => {
  const disabled = narrativeRoute({ disabled: true });
  const result = await disabled.request();
  assert.equal(result.error, 'narrative_disabled');
  assert.match(result.message, /turned off/);
  assert.ok(disabled.logs.some((line) => line.includes('[daily-summary] narrative failure reason=narrative_disabled')));
  assert.equal(disabled.calls.length, 0);
});

test('invalid narrative data reports and logs a specific failure', async () => {
  const route = narrativeRoute();
  const result = await route.request({ projects: [] });
  assert.equal(result.error, 'invalid_data');
  assert.match(result.message, /data is incomplete/);
  assert.ok(route.logs.some((line) => line.includes('[daily-summary] narrative failure reason=invalid_data')));
});

test('narrative is recorded for the connected agent with a ready-made prompt, then serves its story', async () => {
  const route = narrativeRoute();
  const waiting = await route.request();
  assert.equal(waiting.error, 'awaiting_agent');
  assert.match(waiting.message, /connected agent/);
  assert.match(waiting.prompt, /"count": 3/);
  assert.equal(route.calls.length, 0, 'no model call');

  const item = listAgentWorkItems(route.db, { project: 'orbit', kind: 'daily_summary' }).items[0];
  await completeAgentWorkItem(route.db, { id: item.id, result: { paragraph: 'You shipped **3** prompts.', highlights: [], patterns: [] } });
  const served = await route.request(summary, { force: false });
  assert.equal(served.paragraph, 'You shipped **3** prompts.');
  assert.equal(served.source, 'agent');
  assert.equal(route.calls.length, 0);
});

test('narrative processes a captured real daily-summary payload when supplied', async (t) => {
  const path = process.env.ORBIT_DAILY_SUMMARY_REAL_PAYLOAD;
  if (!path) return t.skip('set ORBIT_DAILY_SUMMARY_REAL_PAYLOAD to a captured GET /api/daily-summary response');
  const data = JSON.parse(readFileSync(path, 'utf8'));
  assert.ok(Buffer.byteLength(JSON.stringify(data)) > 6000);
  const route = narrativeRoute();
  const result = await route.request(data);
  assert.equal(result.error, 'awaiting_agent');
  assert.match(result.prompt, new RegExp(`"count": ${data.totals.count}`));
});
