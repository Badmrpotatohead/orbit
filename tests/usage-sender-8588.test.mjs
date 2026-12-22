// #8588 — Agent Scorecard 6: the opt-in anonymous usage sender.
//
// The FIRST checks are the privacy ones, made on the actual outbound request:
//   - off (the default): nothing is sent, read or queued on any path;
//   - on: one POST, to the Sivants API host, route /orbit-usage/events, with a
//     body whose every key is on the allowed list and with no account id,
//     email, project name, path, intent or argument value anywhere in it.
// Then: stable hashing per install, the daily cap, the offline queue, and that
// sending never touches a tool call.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';
import Database from 'better-sqlite3';

mkdirSync('.orbit/tmp', { recursive: true });
const root = mkdtempSync(join(process.cwd(), '.orbit/tmp/usage-sender-8588-'));

const { ensureAgentScorecardSchema, insertToolCalls, buildToolCallRecord } = await import('../src/agent-scorecard/record.js');
const {
  EVENT_FIELDS, SURFACE_EVENT_FIELDS, TOOL_EVENT_FIELDS, USAGE_BACKOFF_BASE_MS, USAGE_BATCH_MAX_EVENTS,
  USAGE_DAILY_EVENT_CAP, USAGE_EVENTS_ROUTE, buildToolEvent, createUsageSender, durationBucket, hashSession,
  recordSurfaceEvent, setActiveUsageSender,
} = await import('../src/agent-scorecard/usage-sender.js');
const { mountUsageSharingRoutes } = await import('../src/routes/usage-sharing.js');

const SECRETS = {
  account: 'acct_9f3c1d2e-account-id',
  email: 'person@example.com',
  project: 'secret-project-slug',
  path: 'C:\\Users\\person\\Sivants Projects\\secret',
  intent: 'fix the invoice export for client Zebra',
  arg: 'ARGVALUE-do-not-leak',
};

let dbCounter = 0;
function makeDb() {
  const db = new Database(':memory:');
  ensureAgentScorecardSchema(db);
  return db;
}
function addCalls(db, count, overrides = {}) {
  const rows = [];
  for (let i = 0; i < count; i++) {
    const startedAt = Date.now();
    rows.push(buildToolCallRecord({
      tool: 'orbit_status',
      args: { projectPath: SECRETS.path, note: SECRETS.arg, email: SECRETS.email },
      intent: SECRETS.intent,
      result: { content: [{ type: 'text', text: SECRETS.arg }] },
      project: SECRETS.project,
      sessionId: `session-${i % 3}`,
      clientName: 'claude-code',
      clientVersion: '2.1.0',
      transport: 'http',
      runId: 1,
      agentSessionId: SECRETS.account,
      logging: 'full',
      startedAt,
      finishedAt: startedAt + 40,
      durationMs: 40,
      ...overrides,
    }, { logging: 'full' }));
  }
  insertToolCalls(db, rows);
}

function harness({ db = makeDb(), clock = { t: Date.parse('2026-11-27T10:00:00Z') }, fetchImpl = null, name = `s${++dbCounter}`, statePath = null } = {}) {
  const requests = [];
  const fetchFn = async (url, init) => {
    requests.push({ url, init, body: init?.body ? JSON.parse(init.body) : null });
    return fetchImpl ? fetchImpl(url, init) : { ok: true, status: 200 };
  };
  const path = statePath || join(root, `${name}.json`);
  const make = () => createUsageSender({ getDb: () => db, statePath: path, orbitVersion: '1.2.3', fetchFn, now: () => clock.t });
  return { db, clock, requests, path, sender: make(), make };
}

const deepStrings = (value, out = []) => {
  if (typeof value === 'string') out.push(value);
  else if (value && typeof value === 'object') Object.values(value).forEach((v) => deepStrings(v, out));
  return out;
};

test('OFF by default: nothing is read, queued or sent on any path', async () => {
  const h = harness();
  addCalls(h.db, 10);
  assert.deepEqual(h.sender.getStatus(), { enabled: false, asked: false, sentToday: 0, queued: 0, capReached: false });
  assert.deepEqual(await h.sender.tick({ force: true }), { sent: false, collected: 0 });
  assert.equal(h.sender.recordSurfaceEvent('scorecard', 'shown'), false);
  setActiveUsageSender(h.sender);
  assert.equal(recordSurfaceEvent('scorecard', 'shown'), false);
  assert.equal(h.requests.length, 0);
  assert.equal(h.sender.getStatus().queued, 0);
  assert.equal(existsSync(h.path), false, 'no state file is written while off and never asked');
  // The timer path is the same guard.
  h.sender.start();
  h.sender.stop();
  assert.equal(h.requests.length, 0);
});

test('turning it off again sends nothing further and clears the queue', async () => {
  const h = harness();
  h.sender.setEnabled(true);
  addCalls(h.db, 5);
  await h.sender.tick({ force: false });
  assert.ok(h.sender.getStatus().queued > 0);
  h.sender.setEnabled(false);
  assert.equal(h.sender.getStatus().queued, 0);
  assert.equal(h.sender.recordSurfaceEvent('scorecard', 'shown'), false);
  await h.sender.tick({ force: true });
  assert.equal(h.requests.length, 0);
});

test('ON: the outbound request goes to the Sivants API route with only allowed fields', async () => {
  const h = harness();
  h.sender.setEnabled(true);
  addCalls(h.db, 6);
  assert.equal(h.sender.recordSurfaceEvent('agent-scorecard', 'shown'), true);
  const result = await h.sender.tick({ force: true });
  assert.equal(result.sent, true);
  assert.equal(h.requests.length, 1);
  const [request] = h.requests;
  const url = new URL(request.url);
  assert.equal(url.protocol, 'https:');
  assert.equal(url.host, 'api.sivants.com');
  assert.equal(url.pathname, USAGE_EVENTS_ROUTE);
  assert.equal(request.init.method, 'POST');
  assert.deepEqual(Object.keys(request.init.headers), ['Content-Type'], 'no Authorization header, no cookies');
  assert.equal(request.init.credentials, 'omit');
  assert.deepEqual(Object.keys(request.body), ['events']);
  assert.equal(request.body.events.length, 7);
  for (const event of request.body.events) {
    const allowed = event.kind === 'surface' ? SURFACE_EVENT_FIELDS : TOOL_EVENT_FIELDS;
    for (const key of Object.keys(event)) assert.ok(allowed.includes(key), `unexpected field ${key}`);
    assert.ok(EVENT_FIELDS.includes('kind'));
    assert.match(event.install_id, /^[0-9a-f-]{36}$/);
  }
  const toolEvent = request.body.events.find((e) => e.kind === 'tool_call');
  assert.deepEqual(Object.keys(toolEvent).sort(), [...TOOL_EVENT_FIELDS].sort());
  assert.equal(toolEvent.tool, 'orbit_status');
  assert.equal(toolEvent.result, 'ok');
  assert.equal(toolEvent.duration_bucket, 'lt_100ms');
  assert.equal(toolEvent.client_name, 'claude-code');
  assert.equal(toolEvent.orbit_version, '1.2.3');
});

test('no account id, email, project name, path, intent or argument value in any body', async () => {
  const h = harness();
  h.sender.setEnabled(true);
  addCalls(h.db, 12);
  addCalls(h.db, 2, { clientName: SECRETS.path, clientVersion: SECRETS.email, tool: 'orbit_status' });
  addCalls(h.db, 2, { tool: `orbit_${SECRETS.arg}` });
  await h.sender.tick({ force: true });
  assert.ok(h.requests.length >= 1);
  const raw = h.requests.map((r) => r.init.body).join('\n');
  for (const [label, secret] of Object.entries(SECRETS)) {
    assert.ok(!raw.includes(secret), `${label} leaked into the request body`);
  }
  for (const needle of ['secret', 'Zebra', 'person', 'Sivants Projects', 'acct_']) {
    assert.ok(!raw.includes(needle), `"${needle}" leaked into the request body`);
  }
  const strings = h.requests.flatMap((r) => deepStrings(r.body));
  assert.ok(!strings.some((s) => s.includes('\\') || s.includes('@')), 'no path separator or @ in any value');
  // An unsafe client name is dropped, not sent.
  const odd = h.requests.flatMap((r) => r.body.events).filter((e) => e.client_name === null);
  assert.equal(odd.length, 2);
  // A tool name that is not a plain identifier never becomes an event.
  assert.equal(h.requests.flatMap((r) => r.body.events).length, 14);
});

test('tools: Orbit tools only', () => {
  const ctx = { installId: 'i', salt: 'a'.repeat(32), orbitVersion: '1' };
  assert.ok(buildToolEvent({ server: 'orbit', tool: 'orbit_status', result: 'ok', duration_ms: 5 }, ctx));
  assert.equal(buildToolEvent({ server: 'github', tool: 'create_issue', result: 'ok' }, ctx), null);
  assert.equal(buildToolEvent({ server: 'orbit', tool: 'orbit_status', result: 'ok' }, { ...ctx, isKnownTool: () => false }), null);
});

test('calls recorded before opting in are never sent', async () => {
  const h = harness();
  addCalls(h.db, 8);
  h.sender.setEnabled(true);
  await h.sender.tick({ force: true });
  assert.equal(h.requests.length, 0, 'nothing from before opt-in');
  addCalls(h.db, 2);
  await h.sender.tick({ force: true });
  assert.equal(h.requests[0].body.events.length, 2);
});

test('hashing is stable per install and differs between installs', async () => {
  const a = harness({ name: 'install-a' });
  const b = harness({ name: 'install-b' });
  a.sender.setEnabled(true);
  b.sender.setEnabled(true);
  addCalls(a.db, 6);
  addCalls(b.db, 6);
  await a.sender.tick({ force: true });
  await b.sender.tick({ force: true });
  const hashes = (h) => h.requests.flatMap((r) => r.body.events).map((e) => e.session_hash);
  const ha = hashes(a);
  assert.equal(new Set(ha).size, 3, 'three distinct sessions');
  assert.equal(ha[0], ha[3], 'same session, same hash');
  assert.ok(ha.every((x) => /^[0-9a-f]{24}$/.test(x)));
  assert.ok(!ha.some((x) => x.includes('session')));
  assert.notEqual(ha[0], hashes(b)[0], 'different install, different salt');
  // Stable across a restart: install id and salt come from local state.
  const idBefore = a.requests[0].body.events[0].install_id;
  const reopened = a.make();
  reopened.setEnabled(true);
  addCalls(a.db, 3);
  await reopened.tick({ force: true });
  const after = a.requests.at(-1).body.events;
  assert.equal(after[0].install_id, idBefore);
  assert.equal(after[0].session_hash, ha[0]);
  assert.equal(hashSession('s', 'x'), hashSession('s', 'x'));
  assert.notEqual(hashSession('s', 'x'), hashSession('t', 'x'));
});

test('the install id is random, made once and is not the account id', () => {
  const a = harness({ name: 'id-a' });
  const b = harness({ name: 'id-b' });
  a.sender.setEnabled(true);
  b.sender.setEnabled(true);
  const stateA = JSON.parse(readFileSync(a.path, 'utf8'));
  const stateB = JSON.parse(readFileSync(b.path, 'utf8'));
  assert.notEqual(stateA.installId, stateB.installId);
  a.sender.setEnabled(false);
  a.sender.setEnabled(true);
  assert.equal(JSON.parse(readFileSync(a.path, 'utf8')).installId, stateA.installId);
});

test('daily cap: stops at 2,000 events for the day, resumes the next day', async () => {
  const h = harness();
  h.sender.setEnabled(true);
  const total = USAGE_DAILY_EVENT_CAP + 300;
  addCalls(h.db, total);
  for (let i = 0; i < 8; i++) await h.sender.tick({ force: true });
  const sent = h.requests.flatMap((r) => r.body.events).length;
  assert.equal(sent, USAGE_DAILY_EVENT_CAP);
  assert.equal(h.sender.getStatus().capReached, true);
  assert.equal(h.sender.recordSurfaceEvent('scorecard', 'shown'), false, 'surface events stop too');
  h.clock.t += 24 * 3600_000;
  assert.equal(h.sender.getStatus().capReached, false);
  addCalls(h.db, 4);
  await h.sender.tick({ force: true });
  assert.equal(h.requests.flatMap((r) => r.body.events).length, USAGE_DAILY_EVENT_CAP + 4, 'skipped rows are not carried to tomorrow');
  for (const r of h.requests) assert.ok(r.body.events.length <= USAGE_BATCH_MAX_EVENTS);
});

test('offline queue: kept on failure, retried with backoff, persisted across restart, then sent', async () => {
  let online = false;
  const h = harness({ fetchImpl: () => { if (!online) throw new Error('offline'); return { ok: true, status: 200 }; } });
  h.sender.setEnabled(true);
  addCalls(h.db, 5);
  await h.sender.tick({ force: true });
  assert.equal(h.requests.length, 1);
  assert.equal(h.sender.getStatus().queued, 5, 'nothing lost while offline');
  // Inside the backoff window no new request is made.
  await h.sender.tick({ force: true });
  assert.equal(h.requests.length, 1);
  // A restart keeps the queue.
  const restarted = h.make();
  assert.equal(restarted.getStatus().queued, 5);
  assert.equal(restarted.getStatus().enabled, true);
  // Backoff doubles on the next failure.
  h.clock.t += USAGE_BACKOFF_BASE_MS + 1;
  await h.sender.tick({ force: true });
  assert.equal(h.requests.length, 2);
  h.clock.t += USAGE_BACKOFF_BASE_MS + 1;
  await h.sender.tick({ force: true });
  assert.equal(h.requests.length, 2, 'second failure waits longer than the first');
  online = true;
  h.clock.t += 2 * USAGE_BACKOFF_BASE_MS + 1;
  await h.sender.tick({ force: true });
  assert.equal(h.requests.length, 3);
  assert.equal(h.sender.getStatus().queued, 0);
  assert.equal(h.requests[2].body.events.length, 5);
});

test('a non-2xx answer is a failure that keeps the queue', async () => {
  const h = harness({ fetchImpl: () => ({ ok: false, status: 503 }) });
  h.sender.setEnabled(true);
  addCalls(h.db, 2);
  await h.sender.tick({ force: true });
  assert.equal(h.sender.getStatus().queued, 2);
});

test('batches wait for 5 minutes unless 500 events are ready', async () => {
  const h = harness();
  h.sender.setEnabled(true);
  addCalls(h.db, 3);
  await h.sender.tick();
  assert.equal(h.requests.length, 0, 'a few events wait for the 5-minute batch');
  h.clock.t += 5 * 60_000 + 1;
  await h.sender.tick();
  assert.equal(h.requests.length, 1);
  addCalls(h.db, USAGE_BATCH_MAX_EVENTS);
  await h.sender.tick();
  assert.equal(h.requests.length, 2, '500 events send at once');
});

test('sending never fails a call: a throwing fetch, a broken db and a bad state path stay inside the sender', async () => {
  const h = harness({ fetchImpl: () => { throw new Error('boom'); } });
  h.sender.setEnabled(true);
  addCalls(h.db, 2);
  await assert.doesNotReject(() => h.sender.tick({ force: true }));
  const broken = createUsageSender({ getDb: () => { throw new Error('db gone'); }, statePath: join(root, 'x', 'y.json'), fetchFn: async () => ({ ok: true }) });
  broken.setEnabled(true);
  await assert.doesNotReject(() => broken.tick({ force: true }));
  assert.equal(recordSurfaceEvent('x', 'bogus'), false);
});

test('the surface hook sends shown / followed / dismissed and rejects anything else', async () => {
  const h = harness();
  h.sender.setEnabled(true);
  setActiveUsageSender(h.sender);
  for (const action of ['shown', 'followed', 'dismissed']) assert.equal(recordSurfaceEvent('agent-scorecard', action), true);
  assert.equal(recordSurfaceEvent('agent-scorecard', 'clicked'), false);
  assert.equal(recordSurfaceEvent('C:\\path', 'shown'), false);
  assert.equal(recordSurfaceEvent('has space', 'shown'), false);
  await h.sender.tick({ force: true });
  const events = h.requests[0].body.events;
  assert.deepEqual(events.map((e) => e.action), ['shown', 'followed', 'dismissed']);
  for (const e of events) assert.deepEqual(Object.keys(e).sort(), [...SURFACE_EVENT_FIELDS].sort());
  setActiveUsageSender(null);
});

test('duration buckets', () => {
  assert.equal(durationBucket(5), 'lt_100ms');
  assert.equal(durationBucket(500), 'lt_1s');
  assert.equal(durationBucket(4000), 'lt_5s');
  assert.equal(durationBucket(20_000), 'lt_30s');
  assert.equal(durationBucket(90_000), 'gte_30s');
});

test('the setting routes: default off, POST turns it on, bad body refused', async () => {
  const h = harness();
  const app = express();
  app.use(express.json());
  mountUsageSharingRoutes({ app, requireLocalhost: (req, res, next) => next(), sender: h.sender });
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    let body = await (await fetch(`${base}/api/usage-sharing`)).json();
    assert.equal(body.enabled, false);
    assert.equal(body.asked, false);
    const claim = async () => (await fetch(`${base}/api/usage-sharing/prompt`, { method: 'POST' })).json();
    assert.deepEqual(await claim(), { show: true });
    assert.deepEqual(await claim(), { show: false });
    assert.equal(h.sender.getStatus().enabled, false, 'showing the prompt leaves sharing off');
    const bad = await fetch(`${base}/api/usage-sharing`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: 'yes' }) });
    assert.equal(bad.status, 400);
    assert.equal((await (await fetch(`${base}/api/usage-sharing`)).json()).enabled, false);
    body = await (await fetch(`${base}/api/usage-sharing`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: true }) })).json();
    assert.equal(body.enabled, true);
    assert.equal(body.asked, true);
    body = await (await fetch(`${base}/api/usage-sharing`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled: false }) })).json();
    assert.equal(body.enabled, false);
    assert.equal(body.asked, true, 'asked once stays asked');
  } finally {
    server.close();
  }
});

test('the real server and setup panel wire the sender, the routes and the question', () => {
  const server = readFileSync('src/server.js', 'utf8');
  assert.match(server, /createUsageSender\(\{ getDb, statePath: usageSharingStatePath/);
  assert.match(server, /mountUsageSharingRoutes\(/);
  const panel = readFileSync('src/modules/first-run-setup.js', 'utf8');
  assert.match(panel, /data-frs-action="usage-yes"/);
  assert.match(panel, /data-frs-action="usage-no"/);
  const dash = readFileSync('src/dashboard.html', 'utf8');
  assert.match(dash, /Help improve Orbit: share anonymous tool usage/);
  const readme = readFileSync('README.md', 'utf8');
  assert.match(readme, /## Anonymous usage sharing/);
  assert.match(readme, /src\/agent-scorecard\/usage-sender\.js/);
  for (const field of EVENT_FIELDS) assert.ok(readme.includes(`\`${field}\``), `README lists ${field}`);
});
