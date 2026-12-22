// End to end against a local 127.0.0.1 stub of itsaplan's confirmed routes (see
// tests/helpers/itsaplan-stub-server.mjs). The stub is not a real itsaplan instance.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { startItsaplanStub } from './helpers/itsaplan-stub-server.mjs';
import { createOrbitHost, memoryStore } from './helpers/itsaplan-orbit-host.mjs';
const require = createRequire(import.meta.url);
const { createBridge } = require('../defaults/plugins/orbit-itsaplan/index.js');

const KEY = 'ak_live_fixture_9f8e7d6c5b4a';
const STATES = [
  { name: 'Backlog', stateType: 'backlog' }, { name: 'With Orbit', stateType: 'unstarted' }, { name: 'Building', stateType: 'started' },
  { name: 'In Review', stateType: 'started' }, { name: 'Changes requested', stateType: 'started' }, { name: 'Done', stateType: 'completed' },
  { name: 'Blocked', stateType: 'started' }, { name: 'Dropped', stateType: 'canceled' },
];

async function setup(t, { leaseMs = 300000 } = {}) {
  let clock = Date.parse('2026-11-03T12:00:00Z');
  const now = () => clock;
  const stub = await startItsaplanStub({ leaseMs, now });
  t.after(() => stub.close());
  const { project, columns } = stub.addProject({ key: 'MKT', name: 'Marketing site', states: STATES });
  const col = Object.fromEntries(columns.map(c => [c.name, c.id]));
  stub.addAgent({ key: KEY, members: [project.id] });
  const orbit = createOrbitHost();
  const store = memoryStore();
  const timers = [];
  const bridge = createBridge(orbit.api, { store, now, random: () => 0,
    setTimer: (fn, delay) => { const timer = { fn, delay, unref() {} }; timers.push(timer); return timer; }, clearTimer: () => {} });
  t.after(() => bridge.dispose());
  await bridge.ready;
  return { stub, project, col, orbit, store, bridge, timers, advance: ms => { clock += ms; }, now };
}

async function pairAndMap(env, { sentBack = true } = {}) {
  const paired = await env.bridge.pair({ baseUrl: env.stub.baseUrl, apiKey: KEY, label: 'Orbit builder' });
  assert.equal(paired.error, undefined, JSON.stringify(paired));
  const { col } = env;
  const mapped = await env.bridge.setMapping({ itsaplanProjectId: env.project.id, orbitProject: 'book', states: {
    awaiting_approval: col['With Orbit'], running: col.Building, completed: col['In Review'], partial: col.Blocked,
    failed: col.Blocked, cancelled: col.Dropped, sent_back: sentBack ? col['Changes requested'] : null } });
  assert.equal(mapped.error, undefined, JSON.stringify(mapped));
  return mapped;
}
const comments = (stub, issue) => stub.feed.get(issue.id).filter(item => item.actorName === 'orbit-bot').map(item => item.body);

test('e2e: assigned card → approval-held prompt → result inside the lease → lifecycle write-back → send-back requeues exactly once', async t => {
  const env = await setup(t);
  const { stub, col, orbit, bridge } = env;
  const status = await pairAndMap(env);
  assert.deepEqual(status.itsaplanProjects[0].columns.map(c => c.name), STATES.map(s => s.name));

  // 1. A reviewer assigns a card to the agent.
  const issue = stub.addIssue({ project: env.project, title: 'Fix the pricing table', description: 'Columns overflow on mobile.', columnId: col.Backlog, sequence: 42 });
  const run = stub.assign(KEY, issue);
  await bridge.sync();

  // 2. Exactly one Orbit prompt, awaiting human approval.
  assert.equal(orbit.rows.size, 1);
  const row = [...orbit.rows.values()][0];
  assert.equal(row.status, 'pending_approval');
  assert.equal(JSON.parse(row.metadata).requiresHumanReceipt, true);
  assert.match(row.content, /MKT-42/);
  assert.match(row.content, /> Columns overflow on mobile\./);

  // 3. The run was resulted immediately, well inside its lease.
  assert.equal(run.status, 'done');
  assert.equal(run.result.status, 'success');
  assert.equal(run.result.output, `Accepted into Orbit as #${row.prompt_number}. It waits for human approval in Orbit.`);
  assert.equal(run.result.attempt, 1);
  assert.ok(run.resultAt - run.claims[0] < 300000);

  // Awaiting approval reached the card: comment + mapped state.
  assert.equal(issue.columnId, col['With Orbit']);
  assert.match(comments(stub, issue)[0], new RegExp(`^\\*\\*Orbit #${row.prompt_number} · Awaiting approval\\*\\*`));

  // 4. The operator approves in Orbit (simulated): running, then completed.
  orbit.setRow(row.id, { status: 'running', started_at: '2026-11-03 12:05:00' });
  env.advance(16000); await bridge.tick();
  assert.equal(issue.columnId, col.Building);
  assert.match(comments(stub, issue).at(-1), /· Running\*\*/);
  orbit.setRow(row.id, { status: 'completed', verdict: 'shipped', commit_verified_hash: 'abcdef1234567890',
    report_summary: 'Fixed the overflow in D:\\private\\book-repo\\src\\table.css and pinged @reviewer.' });
  env.advance(16000); await bridge.tick();

  // 5. Card moved and commented with the prompt number and verdict summary.
  assert.equal(issue.columnId, col['In Review']);
  const done = comments(stub, issue).at(-1);
  assert.match(done, new RegExp(`Orbit #${row.prompt_number} · Completed`));
  assert.match(done, /verdict: shipped/);
  assert.match(done, /Fixed the overflow/);
  assert.ok(!done.includes('D:\\private'), 'local paths are redacted');
  assert.ok(!done.includes('@reviewer'), 'mentions cannot trigger itsaplan agents');
  assert.equal(comments(stub, issue).length, 3);

  // 6. Reviewer sends it back with a comment.
  stub.addComment(issue.id, 'The header row still wraps at 320px.');
  issue.columnId = col['Changes requested'];
  env.advance(61000); await bridge.tick();
  assert.equal(orbit.rows.size, 2, 'exactly one new linked prompt');
  const requeued = [...orbit.rows.values()][1];
  assert.equal(requeued.status, 'pending_approval');
  assert.match(requeued.content, new RegExp(`continues Orbit prompt #${row.prompt_number}`));
  assert.match(requeued.content, /> The header row still wraps at 320px\./);
  assert.match(comments(stub, issue).at(-1), new RegExp(`Orbit #${requeued.prompt_number} · Awaiting approval`));
  assert.match(comments(stub, issue).at(-1), new RegExp(`send-back of Orbit #${row.prompt_number}`));

  // Further polls while the card stays, or is moved back, never add another prompt.
  issue.columnId = col['Changes requested'];
  for (let i = 0; i < 3; i++) { env.advance(61000); await bridge.tick(); }
  await bridge.sync();
  assert.equal(orbit.rows.size, 2);
  // A second, separate send-back after it left the state is a new transition.
  issue.columnId = col['In Review']; env.advance(61000); await bridge.tick();
  issue.columnId = col['Changes requested']; env.advance(61000); await bridge.tick();
  assert.equal(orbit.rows.size, 3);
  const agentView = await bridge.agentStatus({ project: 'book' });
  assert.equal(agentView.linked.length, 3);
  assert.equal(agentView.writeBack.pending, 0);
  assert.ok(!JSON.stringify(agentView).includes(KEY));
});

test('e2e: partial, failed and cancelled each reach the card; unmapped lifecycle is comment only', async t => {
  const env = await setup(t);
  const { stub, col, orbit, bridge } = env;
  await env.bridge.pair({ baseUrl: stub.baseUrl, apiKey: KEY });
  await bridge.setMapping({ itsaplanProjectId: env.project.id, orbitProject: 'book', states: { failed: col.Blocked } });
  for (const [title, fields, expected, column] of [
    ['Partial one', { status: 'partial', verdict: 'partial', report_summary: 'Half done.' }, 'Partial', col.Backlog],
    ['Failed one', { status: 'failed', verdict: 'failed', report_summary: 'Tests failed.' }, 'Failed', col.Blocked],
    ['Cancelled one', { status: 'cancelled', verdict: 'cancelled' }, 'Cancelled', col.Backlog],
  ]) {
    const issue = stub.addIssue({ project: env.project, title, columnId: col.Backlog, sequence: orbit.rows.size + 1 });
    stub.assign(KEY, issue);
    env.advance(61000); await bridge.tick();
    const row = [...orbit.rows.values()].at(-1);
    orbit.setRow(row.id, fields);
    env.advance(16000); await bridge.tick();
    assert.match(comments(stub, issue).at(-1), new RegExp(`Orbit #${row.prompt_number} · ${expected}`));
    assert.equal(issue.columnId, column, `${expected} moves only when mapped`);
  }
});

test('e2e: a prompt that ran and finished between two reads still reports Running, then Completed', async t => {
  const env = await setup(t);
  const { stub, col, orbit, bridge } = env;
  await pairAndMap(env, { sentBack: false });
  const issue = stub.addIssue({ project: env.project, title: 'Quick one', columnId: col.Backlog, sequence: 5 });
  stub.assign(KEY, issue);
  await bridge.sync();
  const row = [...orbit.rows.values()][0];
  orbit.setRow(row.id, { status: 'completed', verdict: 'shipped', started_at: '2026-11-03 12:01:00', completed_at: '2026-11-03 12:01:09' });
  env.advance(16000); await bridge.tick();
  const posted = comments(stub, issue);
  assert.deepEqual(posted.map(body => body.split('\n')[0]), [`**Orbit #${row.prompt_number} · Awaiting approval**`,
    `**Orbit #${row.prompt_number} · Running**`, `**Orbit #${row.prompt_number} · Completed**`]);
  assert.equal(issue.columnId, col['In Review']);
});

test('e2e: write-back failures retry with backoff, are visible, and are never dropped', async t => {
  const env = await setup(t);
  const { stub, col, orbit, bridge } = env;
  await pairAndMap(env, { sentBack: false });
  const issue = stub.addIssue({ project: env.project, title: 'Retry me', columnId: col.Backlog, sequence: 7 });
  stub.assign(KEY, issue);
  // The card's project loses the agent's membership after intake: writes now fail.
  await bridge.sync();
  const row = [...orbit.rows.values()][0];
  stub.agents.get(KEY).members.clear();
  orbit.setRow(row.id, { status: 'running' });
  env.advance(16000); await bridge.tick();
  const failedAt = env.now();
  let view = await bridge.status();
  assert.equal(view.writeBack.pending, 1);
  assert.equal(view.writeBack.failing[0].lifecycle, 'running');
  assert.match(view.writeBack.failing[0].lastError, /HTTP 404/);
  assert.equal(view.writeBack.last.ok, false);
  const firstRetry = view.writeBack.failing[0].nextAttempt;
  assert.equal(firstRetry - failedAt, 30000);
  env.advance(16000); await bridge.tick();
  assert.equal((await bridge.status()).writeBack.failing[0].attempts, 1, 'backoff holds the retry');
  env.advance(firstRetry - env.now() + 1); await bridge.tick();
  view = await bridge.status();
  assert.equal(view.writeBack.failing[0].attempts, 2);
  assert.equal(view.writeBack.failing[0].nextAttempt - env.now(), 60000, 'backoff grows');
  stub.agents.get(KEY).members.add(env.project.id);
  env.advance(31 * 60 * 1000); await bridge.tick();
  view = await bridge.status();
  assert.equal(view.writeBack.pending, 0);
  assert.equal(issue.columnId, col.Building);
  assert.match(comments(stub, issue).at(-1), /· Running/);
});

test('e2e: a redelivered run id never creates a second prompt, and an unmapped card is resulted failed', async t => {
  const env = await setup(t, { leaseMs: 1000 });
  const { stub, col, orbit, bridge } = env;
  await pairAndMap(env);
  const issue = stub.addIssue({ project: env.project, title: 'Once only', columnId: col.Backlog, sequence: 9 });
  const run = stub.assign(KEY, issue);
  // The result post is lost: the lease expires and itsaplan hands the same run out again.
  const realFetch = globalThis.fetch;
  let dropResult = true;
  const bridgeFetch = async (url, init) => {
    if (dropResult && String(url).endsWith('/result')) throw new Error('connection reset');
    return realFetch(url, init);
  };
  bridge.dispose();
  const again = createBridge(orbit.api, { store: env.store, fetchImpl: bridgeFetch, now: env.now, random: () => 0, setTimer: () => ({}), clearTimer: () => {} });
  t.after(() => again.dispose());
  await again.ready;
  await again.sync();
  assert.equal(orbit.rows.size, 1);
  assert.equal(run.status, 'leased');
  env.advance(2000); stub.expireLeases();
  assert.equal(run.status, 'pending');
  dropResult = false;
  env.advance(61000); await again.tick();
  assert.equal(run.attempts, 2);
  assert.equal(run.status, 'done');
  assert.equal(run.result.attempt, 2);
  assert.equal(orbit.rows.size, 1, 'the redelivered run id is idempotent');
  // Even with local state lost, Orbit's externalRef lookup prevents a duplicate.
  Object.assign(run, { status: 'pending', nextAttemptAt: 0 });
  again.dispose();
  const fresh = createBridge(orbit.api, { store: { load: async () => ({ ...structuredClone(env.store.data()), runs: {} }), save: async () => {} },
    now: env.now, random: () => 0, setTimer: () => ({}), clearTimer: () => {} });
  t.after(() => fresh.dispose());
  await fresh.ready; await fresh.sync();
  assert.equal(run.attempts, 3);
  assert.equal(orbit.rows.size, 1);
  assert.equal(run.status, 'done');
  assert.match(run.result.output, /Accepted into Orbit as #9100/);

  // A card in a project that is not mapped to Orbit is answered failed, not left leased.
  const other = stub.addProject({ key: 'OPS', name: 'Ops', states: STATES });
  stub.agents.get(KEY).members.add(other.project.id);
  const stray = stub.addIssue({ project: other.project, title: 'Unmapped', columnId: other.columns[0].id, sequence: 1 });
  const strayRun = stub.assign(KEY, stray);
  env.advance(61000); await fresh.sync();
  assert.equal(strayRun.status, 'failed');
  assert.match(strayRun.result.error, /not mapped to an Orbit project/);
  assert.equal(orbit.rows.size, 1);
});

test('e2e: an agent with an endpoint URL (409) is shown, not polled in a loop', async t => {
  const env = await setup(t);
  env.stub.agents.get(KEY).endpointUrl = 'https://lambda.example/fn';
  await pairAndMap(env);
  await env.bridge.sync();
  const view = await env.bridge.status();
  assert.equal(view.agents[0].connection, 'endpoint_configured');
  assert.match(view.agents[0].message, /endpoint URL/);
  const claims = env.stub.requests.filter(r => r.path === '/agent-runs/claim').length;
  env.advance(61000); await env.bridge.tick();
  assert.equal(env.stub.requests.filter(r => r.path === '/agent-runs/claim').length, claims);
});
