import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';

import { createFindingsToolCategory, readRecordedProjectDecisions } from '../src/mcp-tools/findings.js';
import { ensureProjectFindingsSchema } from '../src/project-findings.js';
import { createProjectFindingsNode } from '../src/project-findings-home.js';
import { checkPlanDeterministic, extractPlanPaths, runPlanCheck } from '../src/decision-plan-check.js';
import { AGENT_CORE_TOOL_NAMES } from '../src/mcp-agent-tool-profile.js';
import { MCP_READ_TOOL_NAMES, MCP_WRITE_TOOL_NAMES } from '../src/mcp-tool-effects.js';
import { CONTROL_PLANE_WRITE_TOOLS } from '../src/mcp-repo-effect-classifier.js';
import { AI_ACCESS_ALLOWED_CALL_TYPES, decideAiAccess } from '../src/ai-access-gate.js';

const PROJECT = 'scratch';
const SQLITE_DECISION = 'Store the run queue in SQLite with WAL mode.';
const POSTGRES_DECISION = 'Store the run queue in Postgres; never use SQLite for the queue.';
// Contradicts the Postgres decision (brings SQLite back).
const PLAN_AGAINST_ACTIVE = 'Move the run queue back to SQLite with WAL mode in src/queue.js.';
// Contradicts only the SQLite decision (removes SQLite, keeps Postgres).
const PLAN_AGAINST_SUPERSEDED_ONLY = 'Remove the SQLite WAL mode from the run queue and keep Postgres.';

function body(result) {
  return JSON.parse(result.content[0].text);
}

function fixture({ approval = 'approve', model = null } = {}) {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT NOT NULL, claimed_by TEXT, cwd_override TEXT, metadata TEXT, run_commit_hash TEXT);
    INSERT INTO prompts (id, project, claimed_by, metadata) VALUES (21, '${PROJECT}', '1:queue', '{"agentPromptComposition":{"runner":"claude"}}');
  `);
  const cards = [];
  const requestOperatorApprovalFn = async (request) => {
    cards.push(request);
    if (approval === 'pending') return { pending: true, status: 'pending_approval', requestId: 'req-1', operation: request.operation, requestedAt: 'now', message: 'waiting' };
    if (approval === 'reject') return { approved: false, reason: 'rejected' };
    const result = await request.onApproved();
    return { approved: true, executed: true, result };
  };
  const category = createFindingsToolCategory({
    getDb: () => db,
    readRunHead: () => 'b'.repeat(40),
    getProject: slug => (slug === PROJECT ? { slug, id: 'scratch-id' } : null),
    requestOperatorApprovalFn: approval === 'none' ? null : requestOperatorApprovalFn,
    planCheckModel: model ? () => model : null,
  });
  const context = {
    sessionProjectSlug: PROJECT,
    mcpSessionId: 'session-scratch',
    options: { authenticatedTokenId: 'token-scratch', authorization: { authority: 'project-agent', requestedProject: PROJECT } },
  };
  return { db, category, context, cards };
}

const decision = (assertion, overrides = {}) => ({
  assertion,
  kind: 'constraint',
  scope: 'project',
  evidence: [{ path: 'src/queue.js', commit: 'c'.repeat(40) }],
  decision: true,
  ...overrides,
});

async function recordTwoDecisions({ category, context }) {
  const added = body(await category.execute('orbit_findings_add', {
    run_id: 21,
    findings: [decision(SQLITE_DECISION), decision(POSTGRES_DECISION, { distinct: true })],
  }, context));
  assert.equal(added.findings.length, 2);
  for (const item of added.findings) assert.equal(item.decision_status, 'active', JSON.stringify(item));
  return { sqliteId: added.findings[0].id, postgresId: added.findings[1].id };
}

function noAccessModel() {
  const calls = [];
  return {
    calls,
    decide: async () => decideAiAccess({ callType: 'plan_check', project: PROJECT, aiAccess: { plan: 'none' } }),
    call: async (requestBody) => { calls.push(requestBody); throw new Error('must not be called'); },
  };
}

test('#8614 verification: two decisions, one superseded; reads mark it, plan check cites only the active one', async () => {
  const model = noAccessModel();
  const { db, category, context, cards } = fixture({ model });
  const { sqliteId, postgresId } = await recordTwoDecisions({ category, context });

  // Before supersession the SQLite decision is active, so removing SQLite conflicts with it.
  const before = body(await category.execute('orbit_plan_check', { plan: PLAN_AGAINST_SUPERSEDED_ONLY }, context));
  assert.deepEqual(before.conflicts.map(c => c.id), [sqliteId]);

  const superseded = await category.execute('orbit_decision_supersede', {
    id: sqliteId, replaced_by: postgresId, reason: 'The queue moved to Postgres for multi-node writes.',
  }, context);
  assert.equal(superseded.isError, undefined, JSON.stringify(body(superseded)));
  const supersededBody = body(superseded);
  assert.equal(supersededBody.decision_status, 'superseded');
  assert.equal(supersededBody.superseded_by, postgresId);
  assert.match(supersededBody.superseded_at, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(cards.length, 1, 'one confirmation card raised');
  assert.equal(cards[0].operation, 'decision_supersede');
  assert.match(cards[0].description, /SQLite with WAL mode.*replaced by.*Postgres/);
  assert.equal(cards[0].details.reason, 'The queue moved to Postgres for multi-node writes.');

  // The findings read marks the superseded decision with its replacement and is never current.
  const search = body(await category.execute('orbit_findings_search', { query: 'run queue sqlite postgres', paths: ['src/queue.js'] }, context));
  const old = search.findings.find(f => f.id === sqliteId);
  const current = search.findings.find(f => f.id === postgresId);
  assert.equal(old.decision_status, 'superseded');
  assert.equal(old.current, false);
  assert.equal(old.superseded_by, postgresId);
  assert.equal(old.superseded_reason, 'The queue moved to Postgres for multi-node writes.');
  assert.match(old.notice, /^SUPERSEDED on \d{4}-\d{2}-\d{2} by /);
  assert.equal(current.decision_status, 'active');
  assert.equal(current.current, true);

  // The recall view lists the current decision first and names the replacement's text.
  const recall = await readRecordedProjectDecisions({ project: PROJECT, query: 'run queue storage', getDb: () => db, getProject: slug => (slug === PROJECT ? { id: 'scratch-id' } : null) });
  assert.equal(recall.status, 'ok');
  assert.deepEqual(recall.decisions.map(d => d.id), [postgresId, sqliteId]);
  assert.equal(recall.decisions[1].replacement.assertion, POSTGRES_DECISION);

  // A plan contradicting the active decision cites it, with source and date.
  const against = body(await category.execute('orbit_plan_check', { plan: PLAN_AGAINST_ACTIVE }, context));
  assert.equal(against.method, 'deterministic');
  assert.equal(against.model.used, false);
  assert.equal(against.model.reason, 'no_access');
  assert.deepEqual(against.conflicts.map(c => c.id), [postgresId]);
  assert.equal(against.conflicts[0].assertion, POSTGRES_DECISION);
  assert.match(against.conflicts[0].date, /^\d{4}-\d{2}-\d{2}/);
  assert.equal(against.conflicts[0].source.store, 'findings');
  assert.equal(against.conflicts[0].source.origin_run, 21);
  assert.deepEqual(against.conflicts[0].source.evidence, [{ path: 'src/queue.js', commit: 'c'.repeat(40) }]);
  assert.match(against.conflicts[0].why, /adds "sqlite"/);
  assert.deepEqual(against.plan_paths, ['src/queue.js']);

  // A plan contradicting only the superseded decision returns no conflict.
  const onlyOld = body(await category.execute('orbit_plan_check', { plan: PLAN_AGAINST_SUPERSEDED_ONLY }, context));
  assert.deepEqual(onlyOld.conflicts, []);
  assert.match(onlyOld.summary, /^No active decision conflicts/);

  // No AI access: the model was never called.
  assert.equal(model.calls.length, 0);
  db.close();
});

test('#8614 supersede needs a reason, a confirmation card, and approval', async () => {
  const noReason = fixture();
  const ids = await recordTwoDecisions(noReason);
  const missing = await noReason.category.execute('orbit_decision_supersede', { id: ids.sqliteId, replaced_by: ids.postgresId, reason: '  ' }, noReason.context);
  assert.equal(missing.isError, true);
  assert.equal(body(missing).code, 'reason_required');
  assert.equal(noReason.cards.length, 0, 'no card for a refused request');

  for (const approval of ['reject', 'pending', 'none']) {
    const f = fixture({ approval });
    const { sqliteId, postgresId } = await recordTwoDecisions(f);
    const result = await f.category.execute('orbit_decision_supersede', { id: sqliteId, replaced_by: postgresId, reason: 'changed' }, f.context);
    if (approval === 'pending') assert.equal(body(result).status, 'pending_approval');
    else assert.equal(result.isError, true, approval);
    assert.equal(f.db.prepare('SELECT decision_status FROM project_findings WHERE id = ?').get(sqliteId).decision_status, 'active', approval);
    f.db.close();
  }

  // Refused before any card: not a decision, self-replacement, already superseded.
  const f = fixture();
  const { sqliteId, postgresId } = await recordTwoDecisions(f);
  const plain = Object.assign({}, decision('Run queue backups happen nightly.'), { decision: undefined });
  const plainId = body(await f.category.execute('orbit_findings_add', { run_id: 21, findings: [plain] }, f.context)).findings[0].id;
  for (const [args, code] of [
    [{ id: plainId, replaced_by: postgresId }, 'not_a_decision'],
    [{ id: sqliteId, replaced_by: sqliteId }, 'self_supersede'],
    [{ id: sqliteId, replaced_by: 'missing' }, 'replacement_not_found'],
  ]) {
    const result = await f.category.execute('orbit_decision_supersede', { ...args, reason: 'r' }, f.context);
    assert.equal(body(result).code, code);
  }
  assert.equal(f.cards.length, 0);
  await f.category.execute('orbit_decision_supersede', { id: sqliteId, replaced_by: postgresId, reason: 'r' }, f.context);
  const again = await f.category.execute('orbit_decision_supersede', { id: sqliteId, replaced_by: postgresId, reason: 'r' }, f.context);
  assert.equal(body(again).code, 'decision_not_active');
  f.db.close();
});

test('#8614 plan check uses a model only with AI access and says which path was used', async () => {
  const calls = [];
  const model = {
    decide: async () => decideAiAccess({ callType: 'plan_check', project: PROJECT, aiAccess: { plan: 'subscribed' } }),
    call: async (requestBody) => {
      calls.push(requestBody);
      const ids = [...requestBody.contents[0].parts[0].text.matchAll(/- id: (\S+)/g)].map(m => m[1]);
      return { candidates: [{ content: { parts: [{ text: JSON.stringify({ conflicts: [
        { id: ids[0], why: 'The plan keeps a second queue store.' },
        { id: 'not-shown', why: 'ignored' },
      ] }) }] } }] };
    },
  };
  const f = fixture({ model });
  const { sqliteId, postgresId } = await recordTwoDecisions(f);
  await f.category.execute('orbit_decision_supersede', { id: sqliteId, replaced_by: postgresId, reason: 'moved' }, f.context);
  const result = body(await f.category.execute('orbit_plan_check', { plan: 'Add a Redis cache in front of the run queue.' }, f.context));
  assert.equal(result.method, 'deterministic+model');
  assert.equal(result.model.used, true);
  assert.equal(result.model.route, 'sivants');
  assert.deepEqual(result.conflicts.map(c => [c.id, c.found_by]), [[postgresId, 'model']]);
  assert.equal(calls.length, 1);
  // Only active decisions are shown to the model.
  assert.ok(!calls[0].contents[0].parts[0].text.includes(sqliteId));

  const off = body(await f.category.execute('orbit_plan_check', { plan: 'Add a Redis cache in front of the run queue.', use_model: false }, f.context));
  assert.equal(off.method, 'deterministic');
  assert.equal(off.model.reason, 'not_requested');
  assert.equal(calls.length, 1);
  f.db.close();
});

test('#8614 the plan_check call type is refused by the gate without access and allowed with it', () => {
  assert.ok(AI_ACCESS_ALLOWED_CALL_TYPES.includes('plan_check'));
  assert.equal(decideAiAccess({ callType: 'plan_check', aiAccess: { plan: 'none' } }).allowed, false);
  assert.equal(decideAiAccess({ callType: 'plan_check', aiAccess: { plan: 'subscribed' } }).allowed, true);
});

test('#8614 deterministic polarity: topic overlap alone is related, not a conflict', () => {
  const decisions = [
    { id: 'd1', assertion: 'Use Postgres instead of SQLite for the run queue.', decision_status: 'active', created_at: '2026-11-01T00:00:00Z', evidence: [] },
    { id: 'd2', assertion: 'Never call a model from the queue dispatcher.', decision_status: 'active', created_at: '2026-11-02T00:00:00Z', evidence: [{ path: 'src/queue.js' }] },
    { id: 'd3', assertion: 'Old rule about SQLite.', decision_status: 'superseded', created_at: '2026-10-01T00:00:00Z', evidence: [] },
  ];
  const removesRequired = checkPlanDeterministic({ plan: 'Stop using Postgres for the run queue.', decisions });
  assert.deepEqual(removesRequired.conflicts.map(c => c.id), ['d1']);
  const addsForbidden = checkPlanDeterministic({ plan: 'Have the queue dispatcher call a model to rank prompts.', decisions });
  assert.deepEqual(addsForbidden.conflicts.map(c => c.id), ['d2']);
  const agrees = checkPlanDeterministic({ plan: 'Tune Postgres connection pooling for the run queue in src/queue.js.', decisions });
  assert.deepEqual(agrees.conflicts, []);
  assert.deepEqual(agrees.related.map(r => r.id).sort(), ['d1', 'd2']);
  assert.deepEqual(extractPlanPaths('Edit src\\queue.js and README.md, then lib/a/b.ts.'), ['src/queue.js', 'README.md', 'lib/a/b.ts']);
});

test('#8614 runPlanCheck never asks the model when the gate refuses', async () => {
  let called = false;
  const result = await runPlanCheck({
    plan: 'Anything at all',
    decisions: [{ id: 'x', assertion: 'A rule.', decision_status: 'active', evidence: [] }],
    model: { decide: async () => ({ allowed: false, reason: 'paid_verification_off' }), call: async () => { called = true; } },
  });
  assert.equal(called, false);
  assert.equal(result.method, 'deterministic');
  assert.equal(result.model.reason, 'paid_verification_off');
});

test('#8614 schema change is additive: existing findings survive and are not decisions', () => {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE project_findings (
    id TEXT PRIMARY KEY, project_id TEXT, project TEXT NOT NULL, assertion TEXT NOT NULL, detail TEXT,
    kind TEXT NOT NULL CHECK (kind IN ('behavior', 'procedure', 'constraint', 'failed_approach', 'issue')),
    scope TEXT NOT NULL, evidence TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('lead', 'confirmed', 'stale', 'retired')) DEFAULT 'lead',
    status_reason TEXT, origin_run INTEGER, origin_runner TEXT, observed_commit TEXT, fingerprint TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT 'x', updated_at TEXT NOT NULL DEFAULT 'x',
    brief_count INTEGER NOT NULL DEFAULT 0, cite_count INTEGER NOT NULL DEFAULT 0, last_cited_run INTEGER, checked_commit TEXT,
    UNIQUE(project_id, fingerprint));
    INSERT INTO project_findings (id, project, assertion, kind, scope, evidence, fingerprint) VALUES ('old', 'scratch', 'An old finding.', 'behavior', 'project', '[]', 'fp');`);
  ensureProjectFindingsSchema(db);
  const columns = db.prepare('PRAGMA table_info(project_findings)').all().map(c => c.name);
  for (const column of ['decision_status', 'superseded_by', 'superseded_at', 'superseded_reason', 'superseded_actor']) assert.ok(columns.includes(column), column);
  const row = db.prepare('SELECT assertion, decision_status FROM project_findings WHERE id = ?').get('old');
  assert.deepEqual({ ...row }, { assertion: 'An old finding.', decision_status: null });
  db.close();
});

test('#8614 a cache node routes supersede and decision reads to the home node; snapshots carry status', async () => {
  const nodes = {};
  const transport = {
    async request(target, frame) {
      return nodes[target].receiveFrame(frame, { resolveAuthority: () => ({ authority: 'project-agent', project: PROJECT }) });
    },
  };
  const homeDb = new Database(':memory:');
  const cacheDb = new Database(':memory:');
  nodes.home = createProjectFindingsNode({ db: homeDb, nodeId: 'home', project: PROJECT, projectId: 'scratch-id', getHomeNode: () => 'home', transport });
  nodes.cache = createProjectFindingsNode({ db: cacheDb, nodeId: 'cache', project: PROJECT, projectId: 'scratch-id', getHomeNode: () => 'home', transport });
  const run = { id: 21 };
  const a = await nodes.home.directAdd({ finding: { ...decision(SQLITE_DECISION), distinct: false }, runId: run.id });
  const b = await nodes.home.directAdd({ finding: { ...decision(POSTGRES_DECISION), distinct: true }, runId: run.id });
  const changed = await nodes.cache.supersedeDecision({ id: a.id, replacedBy: b.id, reason: 'moved', actor: 'test' });
  assert.equal(changed.decision_status, 'superseded');
  assert.equal(homeDb.prepare('SELECT decision_status FROM project_findings WHERE id = ?').get(a.id).decision_status, 'superseded');
  const read = await nodes.cache.decisions({ decision: 'active' });
  assert.equal(read.degraded, null);
  assert.deepEqual(read.decisions.map(d => d.id), [b.id]);
  const snapshot = nodes.home.exportSnapshot().find(row => row.id === a.id);
  assert.equal(snapshot.decision_status, 'superseded');
  assert.equal(snapshot.superseded_by, b.id);
  homeDb.close();
  cacheDb.close();
});

test('#8614 tool registration: plan check is a core read; supersede is a control-plane write', () => {
  assert.ok(AGENT_CORE_TOOL_NAMES.includes('orbit_plan_check'));
  assert.ok(!AGENT_CORE_TOOL_NAMES.includes('orbit_decision_supersede'));
  assert.ok(MCP_READ_TOOL_NAMES.has('orbit_plan_check'));
  assert.ok(MCP_WRITE_TOOL_NAMES.has('orbit_decision_supersede'));
  assert.ok(CONTROL_PLANE_WRITE_TOOLS.has('orbit_decision_supersede'));
});
