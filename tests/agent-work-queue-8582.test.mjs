// #8582 — the agent work queue: Orbit records work for the connected agent
// instead of calling a model. Covers list, complete, validation failure,
// expiry, merging duplicates, the MCP tools, and zero model calls for every
// moved job.
import './helpers/ai-access-test-gate.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import Database from 'better-sqlite3';

import {
  AGENT_WORK_TTL_MS, buildAgentWorkPrompt, completeAgentWorkItem, ensureAgentWorkSchema, getAgentWorkItem,
  latestAgentWorkResult, listAgentWorkItems, recordAgentWorkItem,
} from '../src/agent-work-store.js';
import { AGENT_WORK_KIND_NAMES, AGENT_WORK_MOVED_CALL_TYPES, AGENT_WORK_ONLY } from '../src/agent-work-kinds.js';
import { configureAgentWorkService, createAgentWorkService, getAgentWorkService } from '../src/agent-work-service.js';
import { AGENT_WORK_TOOL_DEFINITIONS, AGENT_WORK_TOOL_NAMES, createAgentWorkToolCategory } from '../src/mcp-tools/agent-work.js';
import { AI_ACCESS_ALLOWED_CALL_TYPES } from '../src/ai-access-gate.js';
import {
  SIVANTS_AUTOMATIC_REVIEW_TRIAGE_CALL_TYPES, SIVANTS_DEEPSEEK_CALLTYPE_TIER, SIVANTS_HAIKU_HELPER_CALL_TYPES,
  SIVANTS_MODEL_DEFAULTS,
} from '../src/config.js';
import { AGENT_CORE_TOOL_NAMES, CHATGPT_CORE_TOOL_NAMES } from '../src/mcp-agent-tool-profile.js';
import { MCP_READ_TOOL_NAMES, MCP_WRITE_TOOL_NAMES } from '../src/mcp-tool-effects.js';
import { AGENT_WORK_SECTION, buildManagedBlock } from '../src/project-rule-file-contract.js';
import { mountDailySummaryRoutes } from '../src/routes/daily-summary.js';
import { mountDeployRoutes } from '../src/routes/deploy.js';
import { prepareSweepFixPromptWork } from '../src/sweep-fix-prompt.js';
import { QUEUE_RETENTION_POLICIES } from '../src/queue-retention-policy.js';
import { callSivants } from '../src/server.js';

const T0 = Date.parse('2026-11-26T12:00:00.000Z');

function db() {
  const database = new Database(':memory:');
  ensureAgentWorkSchema(database);
  return database;
}

function withService(database) {
  configureAgentWorkService(createAgentWorkService({ getDb: () => database }));
  return () => configureAgentWorkService(null);
}

// ── store ────────────────────────────────────────────────────────────────

test('list: open items for a project, needs-you first, each with kind, instruction, input and created time', () => {
  const database = db();
  recordAgentWorkItem(database, { project: 'orbit', kind: 'deploy_analysis', target: 'deployment:d1', input: { evidence: 'build failed' }, now: T0 });
  recordAgentWorkItem(database, { project: 'orbit', kind: 'apollo_evidence_triage', target: 'q7', input: { queueRowId: 7 }, now: T0 + 1000 });
  recordAgentWorkItem(database, { project: 'other', kind: 'qa_draft_fix', target: '12:presence_check', input: {}, now: T0 });

  const listed = listAgentWorkItems(database, { project: 'orbit', now: T0 + 2000 });
  assert.equal(listed.total, 2);
  assert.deepEqual(listed.items.map(item => item.kind), ['apollo_evidence_triage', 'deploy_analysis']);
  const [triage, deploy] = listed.items;
  assert.equal(triage.needsYou, true, 'evidence triage is a "needs you" item');
  assert.equal(deploy.needsYou, false);
  assert.match(deploy.instruction, /fix prompt/i);
  assert.deepEqual(deploy.input, { evidence: 'build failed' });
  assert.equal(deploy.createdAt, new Date(T0).toISOString());
  assert.ok(deploy.resultShape.includes('draftPrompt'));

  assert.equal(listAgentWorkItems(database, { project: 'orbit', needsYouOnly: true, now: T0 + 2000 }).total, 1);
  assert.equal(listAgentWorkItems(database, { now: T0 + 2000 }).total, 3, 'no project filter lists every project');
});

test('complete: a valid result is stored, applied, and the item leaves the open list', async () => {
  const database = db();
  const { item } = recordAgentWorkItem(database, { project: 'orbit', kind: 'handoff_summary', target: 'conv-1', input: { transcript: 'User: hi' }, now: T0 });
  const applied = [];
  const completed = await completeAgentWorkItem(database, {
    id: item.id,
    result: { title: 'Pipeline fixes', what_we_did: 'Fixed the queue.', decisions: ['keep it'], open_items: [], next_steps: 'Ship it' },
    completedBy: 'mcp:test',
    apply: async (stored, value) => { applied.push({ stored, value }); return { ok: true }; },
    now: T0 + 5000,
  });
  assert.equal(completed.ok, true);
  assert.equal(completed.item.status, 'completed');
  assert.equal(completed.item.result.title, 'Pipeline fixes');
  assert.equal(completed.item.completedBy, 'mcp:test');
  assert.equal(applied.length, 1);
  assert.equal(applied[0].value.title, 'Pipeline fixes');
  assert.equal(listAgentWorkItems(database, { project: 'orbit', now: T0 + 6000 }).total, 0);
  assert.equal(latestAgentWorkResult(database, { project: 'orbit', kind: 'handoff_summary', target: 'conv-1', now: T0 + 6000 }).result.title, 'Pipeline fixes');

  const again = await completeAgentWorkItem(database, { id: item.id, result: { title: 'x' }, now: T0 + 7000 });
  assert.equal(again.ok, false);
  assert.equal(again.error, 'item_completed', 'a completed item cannot be completed twice');
});

test('validation failure: an invalid result is refused with problems and the item stays open', async () => {
  const database = db();
  const { item } = recordAgentWorkItem(database, {
    project: 'orbit', kind: 'reference_delta', target: 'reference-curation',
    input: { candidates: [{ candidate_id: 'c1', title: 'Board view' }] }, now: T0,
  });
  let applied = 0;
  const apply = async () => { applied += 1; };
  const cases = [
    [{ nope: true }, /decisions must be an array/],
    [{ decisions: [{ candidate_id: 'invented', decision: 'reject', reason: 'internal_only' }] }, /not a candidate/],
    [{ decisions: [{ candidate_id: 'c1', decision: 'ship_it' }] }, /must be one of/],
    [{ decisions: [{ candidate_id: 'c1', decision: 'reject' }] }, /reason is required/],
    [{ decisions: [{ candidate_id: 'c1', decision: 'add_new_capability' }] }, /capability_title is required/],
  ];
  for (const [result, problem] of cases) {
    const refused = await completeAgentWorkItem(database, { id: item.id, result, apply, now: T0 + 1000 });
    assert.equal(refused.ok, false);
    assert.equal(refused.error, 'invalid_result');
    assert.ok(refused.problems.some(text => problem.test(text)), `${JSON.stringify(result)} -> ${refused.problems}`);
  }
  assert.equal(applied, 0, 'an invalid result is never applied');
  assert.equal(getAgentWorkItem(database, item.id).status, 'open');

  // An applier failure keeps the item open too.
  const failing = await completeAgentWorkItem(database, {
    id: item.id,
    result: { decisions: [{ candidate_id: 'c1', decision: 'defer', reason: 'insufficient_evidence' }] },
    apply: async () => { throw new Error('writer busy'); },
    now: T0 + 2000,
  });
  assert.equal(failing.error, 'apply_failed');
  assert.equal(getAgentWorkItem(database, item.id).status, 'open');

  for (const [kind, result] of [
    ['apollo_evidence_triage', { answer: 'maybe', reason: 'x' }],
    ['handoff_summary', { what_we_did: 'no title' }],
    ['daily_summary', { highlights: [] }],
    ['deploy_analysis', { draftPrompt: '  ' }],
    ['sweep_fix_prompt', {}],
    ['qa_draft_fix', { draftPrompt: '' }],
  ]) {
    const { item: other } = recordAgentWorkItem(database, { project: 'orbit', kind, target: `t-${kind}`, input: { mode: 'narrative', runs: [{ runId: 1 }] }, now: T0 });
    const refused = await completeAgentWorkItem(database, { id: other.id, result, now: T0 + 1000 });
    assert.equal(refused.error, 'invalid_result', kind);
  }
});

test('expiry: items expire 14 days after they were created and drop out of the list', async () => {
  const database = db();
  const { item } = recordAgentWorkItem(database, { project: 'orbit', kind: 'deploy_analysis', target: 'deployment:d1', input: {}, now: T0 });
  assert.equal(item.expiresAt, new Date(T0 + AGENT_WORK_TTL_MS).toISOString());
  assert.equal(listAgentWorkItems(database, { project: 'orbit', now: T0 + AGENT_WORK_TTL_MS - 1 }).total, 1);
  assert.equal(listAgentWorkItems(database, { project: 'orbit', now: T0 + AGENT_WORK_TTL_MS }).total, 0);
  assert.equal(getAgentWorkItem(database, item.id).status, 'expired');
  const late = await completeAgentWorkItem(database, { id: item.id, result: { draftPrompt: '[Orbit] fix' }, now: T0 + AGENT_WORK_TTL_MS + 1 });
  assert.equal(late.error, 'item_expired');

  // A new request after expiry opens a new item rather than reviving the old one.
  const fresh = recordAgentWorkItem(database, { project: 'orbit', kind: 'deploy_analysis', target: 'deployment:d1', input: {}, now: T0 + AGENT_WORK_TTL_MS + 2 });
  assert.equal(fresh.merged, false);
  assert.notEqual(fresh.item.id, item.id);
});

test('merging duplicates: same kind and target merge; batched kinds collect pending changes', () => {
  const database = db();
  const first = recordAgentWorkItem(database, {
    project: 'orbit', kind: 'reference_delta', target: 'reference-curation',
    input: { candidates: [{ candidate_id: 'c1', title: 'A' }, { candidate_id: 'c2', title: 'B' }] }, now: T0,
  });
  const second = recordAgentWorkItem(database, {
    project: 'orbit', kind: 'reference_delta', target: 'reference-curation',
    input: { candidates: [{ candidate_id: 'c2', title: 'B (updated)' }, { candidate_id: 'c3', title: 'C' }] }, now: T0 + 1000,
  });
  assert.equal(second.merged, true);
  assert.equal(second.item.id, first.item.id, 'one open reference_delta item per project');
  assert.deepEqual(second.item.input.candidates.map(c => c.candidate_id), ['c1', 'c2', 'c3']);
  assert.equal(second.item.input.candidates[1].title, 'B (updated)');
  assert.equal(second.item.mergeCount, 1);
  assert.equal(second.item.createdAt, first.item.createdAt, 'merging does not extend the 14-day expiry');

  assert.throws(() => recordAgentWorkItem(database, { project: 'orbit', kind: 'wiki_curator', target: 'wiki-curator' }),
    { code: 'AGENT_WORK_UNKNOWN_KIND' });
  const otherTarget = recordAgentWorkItem(database, { project: 'orbit', kind: 'qa_draft_fix', target: '12:presence_check', input: {}, now: T0 });
  const otherProject = recordAgentWorkItem(database, { project: 'cadenze', kind: 'reference_delta', target: 'reference-curation', input: { candidates: [] }, now: T0 });
  assert.equal(otherTarget.merged, false);
  assert.equal(otherProject.merged, false);
  assert.equal(listAgentWorkItems(database, { now: T0 + 1 }).total, 3);
});

test('the store migration is additive: existing tables and rows are untouched', () => {
  const database = new Database(':memory:');
  database.exec("CREATE TABLE prompts (id INTEGER PRIMARY KEY, content TEXT); INSERT INTO prompts (content) VALUES ('keep me');");
  ensureAgentWorkSchema(database);
  ensureAgentWorkSchema(database);
  assert.deepEqual(database.prepare('SELECT content FROM prompts').all(), [{ content: 'keep me' }]);
  recordAgentWorkItem(database, { project: 'orbit', kind: 'deploy_analysis', target: 'x', input: {}, now: T0 });
  ensureAgentWorkSchema(database);
  assert.equal(database.prepare('SELECT COUNT(*) AS n FROM agent_work_items').get().n, 1, 're-running the schema keeps items');
  assert.equal(QUEUE_RETENTION_POLICIES.agent_work_items.kind, 'keep-forever', 'queue maintenance never deletes items');
});

test('ready-made prompt carries instruction, input and result shape; it exists even with no store', () => {
  const database = db();
  const { item } = recordAgentWorkItem(database, { project: 'orbit', kind: 'qa_draft_fix', target: '9:semantic_diff', input: { failure: 'Missing: banner' }, now: T0 });
  const prompt = buildAgentWorkPrompt(item);
  assert.match(prompt, /Orbit work item #\d+/);
  assert.match(prompt, /Missing: banner/);
  assert.match(prompt, /draftPrompt/);
  assert.match(prompt, /orbit_agent_work_complete/);

  configureAgentWorkService(null);
  const unsaved = getAgentWorkService().record({ project: 'orbit', kind: 'deploy_analysis', target: 'd', input: { evidence: 'boom' } });
  assert.equal(unsaved.stored, false);
  assert.match(unsaved.prompt, /boom/);
  assert.doesNotMatch(unsaved.prompt, /orbit_agent_work_complete/);

  // A store failure still returns the prompt.
  configureAgentWorkService(createAgentWorkService({ getDb: () => { throw new Error('db locked'); } }));
  const failed = getAgentWorkService().record({ project: 'orbit', kind: 'qa_draft_fix', target: 't', input: { failure: 'x' } });
  assert.equal(failed.stored, false);
  assert.ok(failed.prompt.length > 0);
  configureAgentWorkService(null);
});

// ── MCP tools ────────────────────────────────────────────────────────────

test('MCP: both tools are defined, classified, and in the direct tool lists connected agents see', () => {
  assert.deepEqual(AGENT_WORK_TOOL_DEFINITIONS.map(tool => tool.name), ['orbit_agent_work_list', 'orbit_agent_work_complete']);
  assert.deepEqual([...AGENT_WORK_TOOL_NAMES], ['orbit_agent_work_list', 'orbit_agent_work_complete']);
  for (const name of AGENT_WORK_TOOL_NAMES) {
    assert.ok(AGENT_CORE_TOOL_NAMES.includes(name), `${name} is direct for project agents`);
    assert.ok(CHATGPT_CORE_TOOL_NAMES.includes(name), `${name} is direct for ChatGPT/Codex`);
  }
  assert.ok(MCP_READ_TOOL_NAMES.has('orbit_agent_work_list'));
  assert.ok(MCP_WRITE_TOOL_NAMES.has('orbit_agent_work_complete'));
  const mcpSource = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
  assert.match(mcpSource, /\.\.\.AGENT_WORK_TOOL_DEFINITIONS,/, 'the definitions are in the full tools/list');
  assert.match(mcpSource, /createAgentWorkToolCategory\(\{ sources: agentWorkSources \}\)/, 'the tools dispatch');
});

test('MCP: list and complete through the tool category, scoped to the session project', async () => {
  const database = db();
  const { item } = recordAgentWorkItem(database, { project: 'orbit', kind: 'deploy_analysis', target: 'd1', input: { evidence: 'x' } });
  recordAgentWorkItem(database, { project: 'cadenze', kind: 'deploy_analysis', target: 'd2', input: {} });
  const tools = createAgentWorkToolCategory({ sources: {
    list: (opts) => listAgentWorkItems(database, opts),
    complete: (opts) => completeAgentWorkItem(database, opts),
    getItem: (id) => getAgentWorkItem(database, id),
  } });
  const scoped = { sessionProjectSlug: 'orbit', options: { authorization: { authority: 'project-agent' } } };
  const parse = (reply) => JSON.parse(reply.content[0].text);

  const listed = parse(await tools.execute('orbit_agent_work_list', {}, scoped));
  assert.equal(listed.ok, true);
  assert.deepEqual(listed.items.map(entry => entry.project), ['orbit']);
  assert.equal((await tools.execute('orbit_agent_work_list', { project: 'cadenze' }, scoped)).isError, true);

  const invalid = await tools.execute('orbit_agent_work_complete', { id: item.id, result: { draftPrompt: '' } }, scoped);
  assert.equal(invalid.isError, true);
  assert.match(parse(invalid).error, /draftPrompt is required/);

  const foreign = listAgentWorkItems(database, { project: 'cadenze' }).items[0];
  const crossProject = await tools.execute('orbit_agent_work_complete', { id: foreign.id, result: { draftPrompt: '[Cadenze] x' } }, scoped);
  assert.equal(parse(crossProject).code, 'project_scope_mismatch');

  const done = parse(await tools.execute('orbit_agent_work_complete', { id: item.id, result: JSON.stringify({ draftPrompt: '[Orbit] Prompt #NEXT — Fix: deploy' }) }, scoped));
  assert.equal(done.ok, true);
  assert.equal(done.item.status, 'completed');
});

test('generated agent files mention the new tool in one line', () => {
  assert.equal(AGENT_WORK_SECTION.split('\n').length, 2, 'a heading and one line');
  assert.match(AGENT_WORK_SECTION, /orbit_agent_work_list/);
  assert.match(buildManagedBlock(), /orbit_agent_work_list/);
  const generator = readFileSync(new URL('../src/project-rule-files.js', import.meta.url), 'utf8');
  assert.match(generator, /sections\.push\(AGENT_WORK_SECTION\)/);
});

// ── zero model calls for every moved job ─────────────────────────────────

test('dispatch tables and the AI access gate no longer list any moved call type', () => {
  assert.deepEqual([...AGENT_WORK_KIND_NAMES].sort(), [
    'apollo_evidence_triage', 'daily_summary', 'deploy_analysis', 'handoff_summary',
    'qa_draft_fix', 'reference_delta', 'sweep_fix_prompt',
  ]);
  for (const callType of AGENT_WORK_MOVED_CALL_TYPES) {
    assert.ok(!AI_ACCESS_ALLOWED_CALL_TYPES.includes(callType), `${callType} not allowed by the gate`);
    assert.ok(!Object.hasOwn(SIVANTS_MODEL_DEFAULTS, callType), `${callType} has no model default`);
    assert.ok(!Object.hasOwn(SIVANTS_DEEPSEEK_CALLTYPE_TIER, callType), `${callType} has no tier`);
    assert.ok(!SIVANTS_HAIKU_HELPER_CALL_TYPES.includes(callType), `${callType} not a helper route`);
    assert.ok(!SIVANTS_AUTOMATIC_REVIEW_TRIAGE_CALL_TYPES.includes(callType), `${callType} not a review route`);
  }
});

test('zero model calls: the dispatcher refuses every moved call type before any request leaves Orbit', async () => {
  const realFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = async () => { fetches += 1; throw new Error('no network in this test'); };
  try {
    for (const callType of AGENT_WORK_MOVED_CALL_TYPES) {
      await assert.rejects(callSivants(callType, { contents: [] }, {}), err => err.code === AGENT_WORK_ONLY, callType);
      // Smuggling a moved job under another dispatch type is refused too.
      await assert.rejects(callSivants('apollo_review', { contents: [] }, { callType }), err => err.code === AGENT_WORK_ONLY, callType);
    }
    // The QA draft used the qa_check call type, which other code still reads.
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(fetches, 0);
});

function sourceFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(m?js)$/.test(name)) out.push(path);
  }
  return out;
}

test('zero model calls: no source file sends a moved job to a model on any path', () => {
  const root = new URL('../src/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
  const moved = AGENT_WORK_MOVED_CALL_TYPES.join('|');
  const call = new RegExp(`callSivants\\(\\s*'(${moved})'|callType:\\s*'(${moved})'`);
  const offenders = sourceFiles(root).filter(path => call.test(readFileSync(path, 'utf8')));
  assert.deepEqual(offenders, []);
  // QA "draft a fix" no longer calls any model.
  const qa = readFileSync(join(root, 'routes', 'qa.js'), 'utf8');
  const draft = qa.slice(qa.indexOf("app.post('/qa/draft-fix/"), qa.indexOf("app.post('/qa/auto-fix-audit'"));
  assert.doesNotMatch(draft, /callSivants|chatOnce/);
  // The recap route has no model or provider-key fallback left.
  const queue = readFileSync(join(root, 'routes', 'queue.js'), 'utf8');
  const recap = queue.slice(queue.indexOf("app.post('/apollo/generate'"), queue.indexOf('// Timeline endpoints'));
  assert.doesNotMatch(recap, /callSivants|chatOnce|getSecret/);
});

function dailySummaryRoute(path, { callSivants: spy, disabled = false } = {}) {
  let handler;
  mountDailySummaryRoutes({
    app: { get() {}, post(route, ...args) { if (route === path) handler = args.at(-1); } },
    config: { projects: { orbit: { path: '/orbit' } }, settings: { dailySummaryAutoEnabled: !disabled } },
    resolveSivantsJwt: () => 'session',
    resolveGoogleApiKey: () => 'key',
    callSivants: spy,
    getCompletionProjectionEntries: async () => [],
    logFn: () => {},
  });
  return async (body) => {
    let json;
    await handler({ body }, { json(value) { json = value; return this; }, status() { return this; } });
    return json;
  };
}

test('zero model calls: daily summary story records an item, shows the prompt, then serves the agent result', async () => {
  const database = db();
  const restore = withService(database);
  let modelCalls = 0;
  const spy = async () => { modelCalls += 1; return {}; };
  try {
    const narrative = dailySummaryRoute('/api/daily-summary/narrative', { callSivants: spy });
    const data = {
      totals: { count: 3, fail: 0 },
      projects: [{ name: 'Orbit', count: 3, fail: 0, sparkline: [1, 2, 3] }],
      milestoneCandidates: [
        { id: 'a', project: 'Orbit', title: 'Add MCP agent work list', notable: true },
        { id: 'b', project: 'Orbit', title: 'Add the pipeline monitor', notable: true },
      ],
    };
    const waiting = await narrative({ data, force: false });
    assert.equal(waiting.error, 'awaiting_agent');
    assert.match(waiting.prompt, /Write the Daily Summary/);
    assert.ok(waiting.milestones.ships.length >= 2, 'milestone facts are built without a model');
    const item = listAgentWorkItems(database, { project: 'orbit', kind: 'daily_summary' }).items[0];
    assert.equal(item.input.mode, 'narrative');
    assert.equal(item.input.data.projects[0].sparkline, undefined, 'charts are not sent to the agent');

    await completeAgentWorkItem(database, { id: item.id, result: { paragraph: 'You shipped **3** prompts.', highlights: [], patterns: [] } });
    const served = await narrative({ data: { ...data, totals: { count: 4, fail: 0 } }, force: false });
    assert.equal(served.paragraph, 'You shipped **3** prompts.');
    assert.equal(served.source, 'agent');

    const disabled = await dailySummaryRoute('/api/daily-summary/narrative', { callSivants: spy, disabled: true })({ data, force: true });
    assert.equal(disabled.error, 'narrative_disabled');
  } finally {
    restore();
  }
  assert.equal(modelCalls, 0);
});

test('zero model calls: deploy "Draft a fix" returns a ready-made prompt and records the drafting job', async () => {
  const database = db();
  const restore = withService(database);
  let modelCalls = 0;
  let handler;
  mountDeployRoutes({
    app: { get() {}, put() {}, patch() {}, delete() {}, use() {}, post(route, ...args) { if (route === '/deploy/health/:slug/draft-fix') handler = args.at(-1); } },
    config: { projects: { orbit: { path: '/nonexistent-orbit', display_name: 'Orbit' } } },
    pkg: {},
    requireLocalhost: (_req, _res, next) => next?.(),
    callSivants: async () => { modelCalls += 1; return {}; },
    resolveSivantsJwt: () => null,
    resolveGoogleApiKey: () => null,
    saveDeployServiceConfigIfMissing: () => {},
    getHealth: async () => ({ provider: 'vercel', status: 'failed', latestDeploymentId: 'dpl_1', errorSnippet: 'Build failed: missing module' }),
  });
  try {
    let json;
    await handler({ params: { slug: 'orbit' }, body: {} }, { json(value) { json = value; return this; }, status() { return this; } });
    assert.match(json.draftPrompt, /\[Orbit\] Prompt #NEXT — Fix: deployment failure/);
    assert.match(json.draftPrompt, /missing module/);
    assert.equal(json.source, 'ready_made');
    assert.match(json.agentPrompt, /Draft a fix for a failed deployment/);
    const item = listAgentWorkItems(database, { project: 'orbit', kind: 'deploy_analysis' }).items[0];
    assert.equal(item.target, 'deployment:dpl_1');

    // Signed out and with no agent connected, the person still gets a prompt.
    configureAgentWorkService(null);
    await handler({ params: { slug: 'orbit' }, body: {} }, { json(value) { json = value; return this; }, status() { return this; } });
    assert.match(json.draftPrompt, /Fix: deployment failure/);
    assert.ok(json.agentPrompt);
  } finally {
    restore();
  }
  assert.equal(modelCalls, 0);
});

test('zero model calls: Sweep refinement is validated and shaped as agent work', () => {
  const image = { mimeType: 'image/png', data: Buffer.from('png').toString('base64') };
  const work = prepareSweepFixPromptWork({ brief: 'Fix the header spacing finding.', designImage: image, implementationImage: image });
  assert.equal(work.project, 'orbit');
  assert.match(work.target, /^brief:[0-9a-f]{24}$/);
  assert.equal(work.input.images.design.mimeType, 'image/png');
  assert.equal(work.input.images.design.data, undefined, 'image bytes are not stored');
  assert.throws(() => prepareSweepFixPromptWork({ brief: '', designImage: image, implementationImage: image }), /brief is required/);
  assert.throws(() => prepareSweepFixPromptWork({ brief: 'x', designImage: image, implementationImage: null }), /Implementation image/);
});

test('zero model calls: server wiring records reference curation, triage, handoff and Sweep as agent work', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  for (const kind of ['reference_delta', 'apollo_evidence_triage', 'handoff_summary', 'sweep_fix_prompt']) {
    assert.match(server, new RegExp(`kind: '${kind}'`), `${kind} is recorded as an agent work item`);
  }
  assert.ok(!AGENT_WORK_KIND_NAMES.includes('wiki_curator'));
  assert.ok(!AGENT_WORK_MOVED_CALL_TYPES.includes('wiki_curator'));
  assert.doesNotMatch(server, /kind: 'wiki_curator'/);
  assert.match(server, /needsYou: true/, 'evidence triage is a needs-you item');
  assert.doesNotMatch(server, /_referenceCurationReviewBatch|_apolloTriageModel/);
});
