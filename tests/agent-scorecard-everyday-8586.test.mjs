// #8586 — Agent Scorecard 2: the Everyday view in the Benchmark tab, and the
// orbit_agent_activity MCP tool.
//
// Covers: the FIRST fixture (ten Orbit-fault failures never move a model's
// failed %; external and unknown do not either); the 5-run floor; the
// unknown-share note; the stuck rules; the previous-period comparison; the gap
// grouping golden case; each view under a second at 100,000 calls; the tool is
// listed for connected agents, named by the generated rule files in one line,
// read only, and scoped to the caller's project; no model call anywhere.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import express from 'express';
import Database from 'better-sqlite3';

mkdirSync('.orbit/tmp', { recursive: true });
const root = mkdtempSync(join(process.cwd(), '.orbit/tmp/agent-scorecard-8586-'));
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
mkdirSync(process.env.ORBIT_CONFIG_DIR, { recursive: true });
writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify({ settings: {}, projects: {}, tokens: [], projectsRoot: join(root, 'projects') }));

const { ensureAgentScorecardSchema } = await import('../src/agent-scorecard/record.js');
const {
  GAP_JACCARD_MIN, INTENT_FIELD_HINT, SCORECARD_RUN_FLOOR, buildAgentActivity, computeGaps, computeScorecard,
  computeToolHealth, detectStuck, getActivitySession, groupGapIntents, intentTokens, jaccard, listActivitySessions,
  previousPeriod, resolveActivityFilters, summarizeRuns, toolRegression,
} = await import('../src/agent-scorecard/activity.js');
const { AGENT_ACTIVITY_TOOL_DEFINITIONS, AGENT_ACTIVITY_TOOL_NAMES, createAgentActivityToolCategory } = await import('../src/mcp-tools/agent-activity.js');
const { AGENT_CORE_TOOL_NAMES, CHATGPT_CORE_TOOL_NAMES, filterToolsForAgent } = await import('../src/mcp-agent-tool-profile.js');
const { MCP_READ_TOOL_NAMES, MCP_WRITE_TOOL_NAMES } = await import('../src/mcp-tool-effects.js');
const { AGENT_ACTIVITY_LINE, buildManagedBlock } = await import('../src/project-rule-file-contract.js');
const { mountAgentScorecardRoutes } = await import('../src/routes/agent-scorecard.js');

const NOW = Date.parse('2026-11-27T12:00:00.000Z');
const MIN = 60_000;
const DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();

function freshDb() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT, content TEXT, status TEXT, verdict TEXT, terminal_reason TEXT,
    metadata TEXT, model TEXT, created_at TEXT, started_at TEXT, completed_at TEXT, entry_type TEXT DEFAULT 'prompt')`);
  ensureAgentScorecardSchema(db, { now: NOW - 400 * DAY });
  return db;
}

let nextRunId = 1;
function addRun(db, { project = 'demo', provider = 'codex', model = 'gpt-6.1-sol', outcome, fault = null, category = 'feature',
  complexity = 'medium', at = NOW - DAY, durationMs = 20 * MIN, costUsd = null } = {}) {
  const id = nextRunId++;
  const status = outcome === 'shipped' ? 'done' : 'failed';
  const verdict = outcome;
  db.prepare(`INSERT INTO prompts (id, project, content, status, verdict, metadata, model, created_at, started_at, completed_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id, project, 'task', status, verdict,
    JSON.stringify(costUsd == null ? { resolvedProvider: provider } : { resolvedProvider: provider, costUsd }), model,
    iso(at - durationMs), iso(at - durationMs), iso(at));
  db.prepare(`INSERT INTO agent_run_scorecard (run_id, project, outcome, fault, fault_reason, task_category, complexity,
    provider, model, harness, recorded_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, project, outcome, outcome === 'shipped' ? null : fault, null, category, complexity, provider, model, null, iso(at), iso(at));
  return id;
}

let nextCallId = 1;
const insertCallSql = `INSERT INTO agent_tool_calls (id, started_at, finished_at, duration_ms, project, session_id, client_name,
  server, transport, provider, model, run_id, tool, result, arg_keys, intent, logging)
  VALUES (@id, @started_at, @finished_at, @duration_ms, @project, @session_id, @client_name, 'orbit', 'local', @provider, @model,
  @run_id, @tool, @result, @arg_keys, @intent, 'shape')`;
function addCall(db, { project = 'demo', session = 's1', runId = null, provider = 'codex', model = 'gpt-6.1-sol', tool = 'orbit_read_file',
  result = 'ok', argKeys = ['path'], intent = null, at = NOW - DAY, durationMs = 100, client = 'codex-cli' } = {}) {
  db.prepare(insertCallSql).run({
    id: nextCallId++, started_at: iso(at), finished_at: iso(at + durationMs), duration_ms: durationMs, project,
    session_id: session, client_name: client, provider, model, run_id: runId, tool, result,
    arg_keys: JSON.stringify(argKeys), intent,
  });
}

const rowFor = (scorecard, model) => scorecard.rows.find((row) => row.model === model);

// ── 1. FIRST: only agent-fault failures count ─────────────────────────────

test('FIRST: ten Orbit-fault failures do not move a model\'s failed %; external and unknown do not either', () => {
  const db = freshDb();
  for (let i = 0; i < 6; i++) addRun(db, { model: 'gpt-6.1-sol', outcome: 'shipped' });
  for (let i = 0; i < 2; i++) addRun(db, { model: 'gpt-6.1-sol', outcome: 'failed', fault: 'agent' });
  addRun(db, { model: 'gpt-6.1-sol', outcome: 'partial', fault: 'agent' });
  addRun(db, { model: 'gpt-6.1-sol', outcome: 'partial', fault: 'orbit' });

  const before = rowFor(computeScorecard(db, { project: 'demo', range: 'all' }, { now: NOW }), 'gpt-6.1-sol');
  assert.equal(before.attributed, 9, 'shipped plus agent-fault runs');
  assert.equal(before.failedAgent, 2);
  assert.equal(before.failedPct, 2 / 9);
  assert.equal(before.partialPct, 1 / 9);
  assert.equal(before.shippedPct, 6 / 9);
  assert.equal(before.notAgentFault, 1, 'the orbit-fault partial is not the agent\'s');

  for (let i = 0; i < 10; i++) addRun(db, { model: 'gpt-6.1-sol', outcome: 'failed', fault: 'orbit' });
  const afterOrbit = rowFor(computeScorecard(db, { project: 'demo', range: 'all' }, { now: NOW }), 'gpt-6.1-sol');
  assert.equal(afterOrbit.failedPct, before.failedPct, 'failed % unchanged by Orbit faults');
  assert.equal(afterOrbit.shippedPct, before.shippedPct, 'shipped % unchanged by Orbit faults');
  assert.equal(afterOrbit.partialPct, before.partialPct);
  assert.equal(afterOrbit.failedAgent, 2);
  assert.equal(afterOrbit.notAgentFault, 11, 'shown as a separate count');
  assert.equal(afterOrbit.runs, 20);

  for (let i = 0; i < 3; i++) addRun(db, { model: 'gpt-6.1-sol', outcome: 'failed', fault: 'external' });
  for (let i = 0; i < 4; i++) addRun(db, { model: 'gpt-6.1-sol', outcome: 'failed', fault: 'unknown' });
  const after = rowFor(computeScorecard(db, { project: 'demo', range: 'all' }, { now: NOW }), 'gpt-6.1-sol');
  assert.equal(after.failedPct, before.failedPct, 'external and unknown faults never move failed %');
  assert.equal(after.notAgentFault, 14);
  assert.equal(after.unknown, 4);
  assert.equal(after.unknownShare, 4 / 27, 'unknown is excluded and its share of all runs shown');

  // A failed run with no fault at all is unknown, never the agent's.
  assert.equal(summarizeRuns([{ outcome: 'failed', fault: null }]).failedAgent, 0);
  assert.equal(summarizeRuns([{ outcome: 'failed', fault: null }]).unknown, 1);
});

test('scorecard: one row per provider and model, counts beside percentages, median time to ship, tool errors, cost', () => {
  const db = freshDb();
  const a = addRun(db, { provider: 'codex', model: 'gpt-6.1-sol', outcome: 'shipped', durationMs: 10 * MIN, costUsd: 1 });
  addRun(db, { provider: 'codex', model: 'gpt-6.1-sol', outcome: 'shipped', durationMs: 30 * MIN, costUsd: 3 });
  addRun(db, { provider: 'claude-code', model: 'claude-opus-5-5', outcome: 'shipped' });
  addCall(db, { session: 'run:a', runId: a, result: 'error' });
  addCall(db, { session: 'run:a', runId: a, result: 'timeout' });
  addCall(db, { session: 'run:a', runId: a, result: 'ok' });
  const { rows } = computeScorecard(db, { project: 'demo', range: 'all' }, { now: NOW });
  assert.equal(rows.length, 2);
  const codex = rowFor({ rows }, 'gpt-6.1-sol');
  assert.equal(codex.label, 'Codex · gpt-6.1-sol');
  assert.equal(codex.medianTimeToShipMs, 20 * MIN);
  assert.equal(codex.toolErrors, 2);
  assert.equal(codex.toolErrorsPerRun, 1);
  assert.equal(codex.costPerShippedRunUsd, 2);
  assert.equal(rowFor({ rows }, 'claude-opus-5-5').costPerShippedRunUsd, null, 'no cost reported, none shown');
});

test('scorecard filters: project, task category, complexity and time range', () => {
  const db = freshDb();
  addRun(db, { project: 'demo', category: 'feature', complexity: 'high', outcome: 'shipped', at: NOW - 2 * DAY });
  addRun(db, { project: 'demo', category: 'bug-fix', complexity: 'low', outcome: 'shipped', at: NOW - 2 * DAY });
  addRun(db, { project: 'demo', category: 'feature', complexity: 'high', outcome: 'shipped', at: NOW - 40 * DAY });
  addRun(db, { project: 'other', category: 'feature', complexity: 'high', outcome: 'shipped', at: NOW - 2 * DAY });
  const runs = (filters) => computeScorecard(db, filters, { now: NOW }).rows.reduce((n, row) => n + row.runs, 0);
  assert.equal(runs({ project: 'demo', range: 'all' }), 3);
  assert.equal(runs({ project: 'demo', range: '30d' }), 2);
  assert.equal(runs({ project: 'demo', range: '30d', category: 'feature' }), 1);
  assert.equal(runs({ project: 'demo', range: 'all', complexity: 'high' }), 2);
  assert.equal(runs({ range: '7d' }), 3, 'no project: every project');
});

// ── 2. the 5-run floor, and the unknown-share note ────────────────────────

test('5-run floor: rows with fewer than 5 runs are marked "not enough runs yet"', () => {
  const db = freshDb();
  for (let i = 0; i < 4; i++) addRun(db, { model: 'four', outcome: 'shipped' });
  for (let i = 0; i < 5; i++) addRun(db, { model: 'five', outcome: 'shipped' });
  const card = computeScorecard(db, { range: 'all' }, { now: NOW });
  assert.equal(SCORECARD_RUN_FLOOR, 5);
  assert.equal(rowFor(card, 'four').enoughRuns, false);
  assert.equal(rowFor(card, 'four').notice, 'not enough runs yet');
  assert.equal(rowFor(card, 'five').enoughRuns, true);
  assert.equal(rowFor(card, 'five').notice, null);
  assert.equal(card.rows[0].model, 'five', 'rows with enough runs come first');
});

test('unknown-share note: shown only when over 20% of a row\'s runs have an unknown fault', () => {
  const db = freshDb();
  for (let i = 0; i < 4; i++) addRun(db, { model: 'at-20', outcome: 'shipped' });
  addRun(db, { model: 'at-20', outcome: 'failed', fault: 'unknown' });
  for (let i = 0; i < 4; i++) addRun(db, { model: 'over-20', outcome: 'shipped' });
  for (let i = 0; i < 2; i++) addRun(db, { model: 'over-20', outcome: 'failed', fault: 'unknown' });
  const card = computeScorecard(db, { range: 'all' }, { now: NOW });
  assert.equal(rowFor(card, 'at-20').unknownShare, 0.2);
  assert.equal(rowFor(card, 'at-20').unknownNote, null, 'exactly 20% is not over 20%');
  assert.match(rowFor(card, 'over-20').unknownNote, /fault attribution needs attention/i);
});

// ── 3. stuck rules ────────────────────────────────────────────────────────

const call = (tool, keys = 'path', result = 'ok', startedMs = 0) => ({ tool, argKeys: keys, result, startedMs });

test('stuck: one tool 4+ times in a row with the same argument names', () => {
  assert.equal(detectStuck([call('a'), call('a'), call('a')]).stuck, false, 'three is not enough');
  const four = detectStuck([call('b'), call('a'), call('a'), call('a'), call('a'), call('c')]);
  assert.equal(four.stuck, true);
  assert.deepEqual(four.stretches, [{ from: 1, to: 4, rule: 'repeat' }]);
  assert.equal(detectStuck([call('a', 'path'), call('a', 'path'), call('a', 'query'), call('a', 'path')]).stuck, false,
    'different argument names break the run');
  assert.equal(detectStuck([call('a'), call('a'), call('b'), call('a'), call('a')]).stuck, false, 'must be in a row');
});

test('stuck: three errors within two minutes', () => {
  const t = 1_000_000;
  const inside = detectStuck([call('a', 'x', 'error', t), call('b', 'y', 'ok', t + 10_000), call('c', 'z', 'timeout', t + 60_000), call('d', 'w', 'error', t + 120_000)]);
  assert.equal(inside.stuck, true);
  assert.deepEqual(inside.stretches, [{ from: 0, to: 3, rule: 'errors' }]);
  assert.equal(detectStuck([call('a', 'x', 'error', t), call('b', 'y', 'error', t + 60_000), call('c', 'z', 'error', t + 120_001)]).stuck, false,
    'just over two minutes is not stuck');
  assert.equal(detectStuck([call('a', 'x', 'refused', t), call('b', 'y', 'refused', t + 1), call('c', 'z', 'refused', t + 2)]).stuck, false,
    'refusals are Orbit saying no, not agent errors');
});

test('sessions view: newest first, calls, errors, duration, outcome, and "probably stuck"; a session opens as a timeline with stuck stretches', () => {
  const db = freshDb();
  const run = addRun(db, { outcome: 'failed', fault: 'agent', at: NOW - 2 * DAY });
  for (let i = 0; i < 5; i++) addCall(db, { session: 'old', runId: run, tool: 'orbit_read_file', at: NOW - 3 * DAY + i * 1000, intent: 'Read the config' });
  addCall(db, { session: 'old', runId: run, tool: 'orbit_git_status', argKeys: [], at: NOW - 3 * DAY + 9000 });
  addCall(db, { session: 'new', tool: 'orbit_status', argKeys: [], at: NOW - DAY });
  addCall(db, { session: 'new', tool: 'orbit_status', argKeys: [], result: 'error', at: NOW - DAY + 5000 });
  addCall(db, { session: 'elsewhere', project: 'other', at: NOW - DAY });

  const listed = listActivitySessions(db, { project: 'demo', range: '30d' }, { now: NOW });
  assert.deepEqual(listed.sessions.map((s) => s.sessionId), ['new', 'old'], 'newest first, project scoped');
  const [fresh, old] = listed.sessions;
  assert.equal(fresh.calls, 2);
  assert.equal(fresh.errors, 1);
  assert.equal(fresh.probablyStuck, false);
  assert.equal(fresh.outcome, 'abandoned', 'no run outcome and no call for 30 minutes');
  assert.equal(old.probablyStuck, true);
  assert.deepEqual(old.stuckRules, ['repeat']);
  assert.equal(old.outcome, 'failed');
  assert.equal(old.client, 'codex-cli');
  assert.equal(old.label, 'Codex · gpt-6.1-sol');
  assert.equal(old.durationMs, 9100);
  assert.equal(listed.stuckTotal, 1);

  const opened = getActivitySession(db, 'old', { project: 'demo', now: NOW });
  assert.equal(opened.timeline.length, 6);
  assert.deepEqual(opened.timeline.map((c) => c.stuck), ['repeat', 'repeat', 'repeat', 'repeat', 'repeat', null]);
  assert.equal(opened.timeline[0].intent, 'Read the config');
  assert.equal(opened.fault, 'agent');
  assert.equal(getActivitySession(db, 'elsewhere', { project: 'demo', now: NOW }), null, 'another project\'s session is not returned');
});

// ── 4. tool health and the period comparison ──────────────────────────────

test('period comparison: tools more than 20% worse than the previous equal period are marked', () => {
  const db = freshDb();
  const curStart = NOW - 7 * DAY;
  const prevStart = NOW - 14 * DAY;
  const many = (tool, start, count, errors, durationMs = 100) => {
    for (let i = 0; i < count; i++) addCall(db, { tool, session: `${tool}-${start}`, result: i < errors ? 'error' : 'ok', at: start + i * MIN, durationMs });
  };
  many('regressed', prevStart, 10, 1);
  many('regressed', curStart, 10, 3); // 10% -> 30%
  many('steady', prevStart, 10, 1);
  many('steady', curStart, 9, 1); // 10% -> 11.1%: under 20% worse
  many('slower', prevStart, 10, 0, 100);
  many('slower', curStart, 10, 0, 130); // p95 +30%
  many('new-tool', curStart, 5, 5); // nothing to compare with

  const health = computeToolHealth(db, { project: 'demo', range: '7d' }, { now: NOW });
  assert.deepEqual(health.previousPeriod, { since: iso(prevStart), until: iso(curStart) });
  const byTool = Object.fromEntries(health.tools.map((t) => [t.tool, t]));
  assert.equal(byTool.regressed.worse, true);
  assert.deepEqual(byTool.regressed.worseOn, ['error rate']);
  assert.equal(byTool.regressed.errorRate, 0.3);
  assert.equal(byTool.regressed.previous.errorRate, 0.1);
  assert.equal(byTool.steady.worse, false);
  assert.deepEqual(byTool.slower.worseOn, ['p95 duration']);
  assert.equal(byTool['new-tool'].worse, false);
  assert.equal(byTool['new-tool'].previous, null);
  assert.equal(health.tools[0].worse, true, 'regressions sort first');
  assert.deepEqual(toolRegression({ calls: 5, errorRate: 0.2, p95Ms: 10 }, { calls: 5, errorRate: 0, p95Ms: 10 }), ['error rate']);
  assert.equal(previousPeriod(resolveActivityFilters({ range: 'all' })), null, 'all time has no previous period');
});

test('tool health: per tool and server, p50/p95, split by provider and model, last call before an agent-fault failure', () => {
  const db = freshDb();
  const failed = addRun(db, { model: 'gpt-6.1-sol', outcome: 'failed', fault: 'agent' });
  const orbitFailed = addRun(db, { model: 'gpt-6.1-sol', outcome: 'failed', fault: 'orbit' });
  [10, 20, 30, 40, 1000].forEach((d, i) => addCall(db, { session: 'x', runId: failed, tool: 'orbit_read_file', durationMs: d, at: NOW - DAY + i }));
  addCall(db, { session: 'x', runId: failed, tool: 'orbit_write_file', at: NOW - DAY + 10 });
  addCall(db, { session: 'y', runId: orbitFailed, tool: 'orbit_read_file', at: NOW - DAY + 20 });
  addCall(db, { session: 'z', tool: 'orbit_read_file', provider: 'claude-code', model: 'claude-opus-5-5', durationMs: 50, at: NOW - DAY + 30 });
  const { tools } = computeToolHealth(db, { project: 'demo', range: '30d' }, { now: NOW });
  const read = tools.find((t) => t.tool === 'orbit_read_file');
  assert.equal(read.server, 'orbit');
  assert.equal(read.calls, 7);
  assert.equal(read.p50Ms, 40, 'nearest rank over 10, 20, 30, 40, 50, 100, 1000');
  assert.equal(read.p95Ms, 1000);
  assert.equal(read.lastBeforeAgentFailure, 0, 'an Orbit-fault failure does not count');
  assert.equal(tools.find((t) => t.tool === 'orbit_write_file').lastBeforeAgentFailure, 1);
  assert.deepEqual(read.byAgent.map((a) => [a.label, a.calls]), [['Codex · gpt-6.1-sol', 6], ['Claude Code · claude-opus-5-5', 1]]);
});

// ── 5. gaps ───────────────────────────────────────────────────────────────

test('gap grouping golden case: lowercase, stop words dropped, Jaccard 0.5 or more, largest first', () => {
  assert.equal(GAP_JACCARD_MIN, 0.5);
  assert.deepEqual([...intentTokens('Find the failing TEST for the parser!')].sort(), ['failing', 'find', 'parser', 'test']);
  assert.equal(jaccard(new Set(['a', 'b']), new Set(['a', 'c'])), 1 / 3);
  const groups = groupGapIntents([
    { intent: 'Find the failing test for the parser', tool: 'orbit_code_search' },
    { intent: 'find failing parser test', tool: 'orbit_read_file' },
    { intent: 'Find the failing test for the parser', tool: 'orbit_code_search' },
    { intent: 'Locate failing parser tests', tool: 'orbit_code_search' },
    { intent: 'Deploy the landing page to Vercel', tool: 'orbit_vercel_deploy' },
    { intent: 'deploy landing page', tool: 'orbit_vercel_status' },
    { intent: 'Restart the image studio', tool: 'orbit_image_studio_restart' },
    { intent: 'the and of', tool: 'orbit_status' }, // only stop words: not an intent
  ]);
  assert.deepEqual(groups, [
    {
      count: 3,
      words: ['failing', 'find', 'parser', 'test'],
      examples: ['Find the failing test for the parser', 'find failing parser test'],
      toolsTried: ['orbit_code_search', 'orbit_read_file'],
    },
    {
      count: 2,
      words: ['deploy', 'landing', 'page'],
      examples: ['Deploy the landing page to Vercel', 'deploy landing page'],
      toolsTried: ['orbit_vercel_deploy', 'orbit_vercel_status'],
    },
    { count: 1, words: ['failing', 'locate', 'parser', 'tests'], examples: ['Locate failing parser tests'], toolsTried: ['orbit_code_search'] },
    { count: 1, words: ['image', 'restart', 'studio'], examples: ['Restart the image studio'], toolsTried: ['orbit_image_studio_restart'] },
  ]);
});

test('gaps view: intents with no later successful call, or whose session failed (agent fault) or was abandoned', () => {
  const db = freshDb();
  const agentFailed = addRun(db, { outcome: 'failed', fault: 'agent' });
  const orbitFailed = addRun(db, { outcome: 'failed', fault: 'orbit' });
  const shipped = addRun(db, { outcome: 'shipped' });
  const recent = NOW - 5 * MIN;
  // A later ok call in a live session: no gap.
  addCall(db, { session: 'live', intent: 'Read the config', result: 'error', at: recent });
  addCall(db, { session: 'live', result: 'ok', at: recent + 1000 });
  // No later successful call: a gap.
  addCall(db, { session: 'live2', intent: 'Search the logs', result: 'ok', at: recent });
  addCall(db, { session: 'live2', intent: 'Search logs for errors', result: 'error', at: recent + 1000 });
  // Agent-fault failed session: every intent is a gap.
  addCall(db, { session: 'af', runId: agentFailed, intent: 'Fix the parser', result: 'ok', at: recent });
  // Orbit-fault failed session with a successful call: not a gap.
  addCall(db, { session: 'of', runId: orbitFailed, intent: 'Write the tests', result: 'ok', at: recent });
  // Shipped session: not a gap.
  addCall(db, { session: 'sh', runId: shipped, intent: 'Ship it', result: 'ok', at: recent });
  // Abandoned (no run, quiet for over 30 minutes): a gap.
  addCall(db, { session: 'ab', intent: 'Open the dashboard', result: 'ok', at: NOW - 2 * 60 * MIN });

  const gaps = computeGaps(db, { project: 'demo', range: '30d' }, { now: NOW, intentFieldOn: true });
  assert.equal(gaps.intents, 7);
  assert.equal(gaps.gapIntents, 3);
  const examples = gaps.groups.flatMap((g) => g.examples).sort();
  assert.deepEqual(examples, ['Fix the parser', 'Open the dashboard', 'Search logs for errors']);
  assert.equal(gaps.intentField.hint, null);

  const off = computeGaps(db, { project: 'demo', range: '30d' }, { now: NOW, intentFieldOn: false });
  assert.equal(off.intentField.hint, INTENT_FIELD_HINT);
  assert.equal(off.intentField.hint.split('\n').length, 1, 'one line on how to turn it on');
  assert.match(off.intentField.hint, /toolIntentField/);
});

// ── 6. load time at 100,000 calls ─────────────────────────────────────────

test('each view loads in under a second with 100,000 calls in range', (t) => {
  const db = freshDb();
  const runs = [];
  const outcomes = [['shipped', null], ['failed', 'agent'], ['failed', 'orbit'], ['partial', 'agent'], ['failed', 'unknown']];
  const models = ['gpt-6.1-sol', 'claude-opus-5-5', 'gemini-3.5-pro', 'grok-5'];
  db.transaction(() => {
    for (let i = 0; i < 2000; i++) {
      const [outcome, fault] = outcomes[i % outcomes.length];
      runs.push(addRun(db, { model: models[i % models.length], outcome, fault, category: i % 2 ? 'feature' : 'bug-fix',
        at: NOW - (i % 28) * DAY - 1000 }));
    }
  })();
  const tools = Array.from({ length: 40 }, (_, i) => `orbit_tool_${i}`);
  const intents = ['Find the failing test', 'Read the config file', 'Deploy the landing page', 'Search the logs for errors', 'Open the queue'];
  const statement = db.prepare(insertCallSql);
  db.transaction(() => {
    for (let i = 0; i < 100_000; i++) {
      const runIndex = Math.floor(i / 50);
      statement.run({
        id: nextCallId++, started_at: iso(NOW - 29 * DAY + i * 20_000), finished_at: iso(NOW - 29 * DAY + i * 20_000 + 150),
        duration_ms: 50 + (i % 300), project: 'demo', session_id: `sess-${runIndex}`, client_name: 'codex-cli',
        provider: 'codex', model: models[runIndex % models.length], run_id: runs[runIndex], tool: tools[(i * 7) % tools.length],
        result: i % 11 === 0 ? 'error' : 'ok', arg_keys: '["path","query"]', intent: i % 4 === 0 ? intents[i % intents.length] : null,
      });
    }
  })();
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM agent_tool_calls WHERE started_at >= ?").get(iso(NOW - 30 * DAY)).n, 100_000);

  const filters = { project: 'demo', range: '30d' };
  const timed = (name, fn) => {
    fn(); // warm the statement cache once, as a dashboard reload would
    const t0 = performance.now();
    const out = fn();
    const ms = performance.now() - t0;
    t.diagnostic(`${name}: ${ms.toFixed(0)} ms`);
    assert.ok(ms < 1000, `${name} took ${ms.toFixed(0)} ms`);
    return out;
  };
  const card = timed('scorecard', () => computeScorecard(db, filters, { now: NOW }));
  assert.equal(card.rows.length, 4);
  const sessions = timed('sessions', () => listActivitySessions(db, filters, { now: NOW }));
  assert.equal(sessions.total, 2000);
  const health = timed('tool health', () => computeToolHealth(db, filters, { now: NOW }));
  assert.equal(health.tools.reduce((n, t) => n + t.calls, 0), 100_000);
  const gaps = timed('gaps', () => computeGaps(db, filters, { now: NOW, intentFieldOn: true }));
  assert.ok(gaps.groups.length > 0);
  timed('one session', () => getActivitySession(db, 'sess-7', { project: 'demo', now: NOW }));
});

// ── 7. orbit_agent_activity ───────────────────────────────────────────────

test('orbit_agent_activity is read only, listed for connected agents, and named in one generated line', async () => {
  assert.deepEqual(AGENT_ACTIVITY_TOOL_NAMES, ['orbit_agent_activity']);
  assert.ok(MCP_READ_TOOL_NAMES.has('orbit_agent_activity'));
  assert.ok(!MCP_WRITE_TOOL_NAMES.has('orbit_agent_activity'));
  assert.ok(AGENT_CORE_TOOL_NAMES.includes('orbit_agent_activity'), 'direct for project agents');
  assert.ok(CHATGPT_CORE_TOOL_NAMES.includes('orbit_agent_activity'));
  assert.ok(filterToolsForAgent(AGENT_ACTIVITY_TOOL_DEFINITIONS).some((t) => t.name === 'orbit_agent_activity'));

  assert.equal(AGENT_ACTIVITY_LINE.split('\n').length, 1);
  assert.match(AGENT_ACTIVITY_LINE, /orbit_agent_activity/);
  assert.match(buildManagedBlock(), /orbit_agent_activity/);
  const generator = readFileSync(new URL('../src/project-rule-files.js', import.meta.url), 'utf8');
  assert.match(generator, /sections\.push\(AGENT_ACTIVITY_LINE\)/);
  const { _buildProjectRuleContent } = await import('../src/project-rule-files.js');
  const projectPath = join(root, 'proj');
  mkdirSync(projectPath, { recursive: true });
  const content = _buildProjectRuleContent({ path: projectPath, name: 'Demo' }, projectPath, 'demo');
  assert.equal(content.split('\n').filter((line) => line.includes('orbit_agent_activity')).length, 1, 'exactly one line names it');

  // The real MCP surface lists it.
  const { initQueue } = await import('../src/queue.js');
  await initQueue();
  const { mountMcpServer } = await import('../src/mcp-server.js');
  const app = express();
  mountMcpServer({
    app,
    config: { settings: {}, projects: {}, tokens: [] },
    _internalServerToken: `test-token-${process.pid}`,
    pkg: { version: 'test' },
    _qaRegistry: {},
    activeCodeProcesses: new Map(),
    isLocalhost: (req) => ['127.0.0.1', '::ffff:127.0.0.1', '::1'].includes(req.socket.remoteAddress),
    getRemoteMcpDevBypassStatus: () => ({ active: false }),
    getCachedOauthSecret: () => undefined,
    _getMcpDiscoveryUrls: () => ({}),
    getLocalNodeName: () => 'test',
    broadcastDeployEvent: () => {},
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/mcp-local`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Orbit-Project': 'demo' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    const listed = await response.json();
    const names = listed.result.tools.map((t) => t.name);
    assert.ok(names.includes('orbit_agent_activity'), 'tools/list carries orbit_agent_activity');
    assert.ok(filterToolsForAgent(listed.result.tools).some((t) => t.name === 'orbit_agent_activity'), 'the project-agent surface carries it');
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('orbit_agent_activity returns the scorecard and three views for the caller\'s own project only', async () => {
  const db = freshDb();
  const demoRun = addRun(db, { project: 'demo', outcome: 'shipped' });
  addRun(db, { project: 'other', model: 'secret-model', outcome: 'failed', fault: 'agent' });
  addCall(db, { project: 'demo', session: 'demo-s', runId: demoRun, intent: 'Read the config', at: NOW - DAY });
  addCall(db, { project: 'other', session: 'other-s', model: 'secret-model', tool: 'orbit_other_tool', intent: 'Other project secret', result: 'error', at: NOW - DAY });
  const category = createAgentActivityToolCategory({ getDb: () => db, projectSettings: () => ({ toolIntentField: true }), now: () => NOW });
  const projectAgent = { sessionProjectSlug: 'demo', options: { authorization: { authority: 'project-agent', requestedProject: 'demo' } } };
  const parse = (out) => JSON.parse(out.content[0].text);

  const all = parse(await category.execute('orbit_agent_activity', {}, projectAgent));
  assert.equal(all.ok, true);
  assert.equal(all.project, 'demo');
  assert.deepEqual(Object.keys(all).filter((k) => ['scorecard', 'sessions', 'toolHealth', 'gaps'].includes(k)).sort(), ['gaps', 'scorecard', 'sessions', 'toolHealth']);
  const text = JSON.stringify(all);
  assert.ok(!text.includes('secret-model') && !text.includes('orbit_other_tool') && !text.includes('Other project secret'), 'nothing from another project');
  assert.equal(all.sessions.sessions.length, 1);

  const mismatch = await category.execute('orbit_agent_activity', { project: 'other' }, projectAgent);
  assert.equal(mismatch.isError, true);
  assert.equal(parse(mismatch).code, 'project_scope_mismatch');
  const foreignSession = await category.execute('orbit_agent_activity', { session_id: 'other-s' }, projectAgent);
  assert.equal(foreignSession.isError, true, 'another project\'s session cannot be opened');
  const ownSession = parse(await category.execute('orbit_agent_activity', { session_id: 'demo-s' }, projectAgent));
  assert.equal(ownSession.session.timeline.length, 1);
  const unbound = await category.execute('orbit_agent_activity', {}, { options: { authorization: { authority: 'project-agent' } } });
  assert.equal(parse(unbound).code, 'project_scope_required');
  const operatorNoProject = await category.execute('orbit_agent_activity', {}, { options: { authorization: { authority: 'operator' } } });
  assert.equal(parse(operatorNoProject).code, 'project_required', 'always one project, never every project');
  const operator = parse(await category.execute('orbit_agent_activity', { project: 'other', view: 'scorecard' }, { options: { authorization: { authority: 'operator' } } }));
  assert.deepEqual(Object.keys(operator).filter((k) => ['scorecard', 'sessions', 'toolHealth', 'gaps'].includes(k)), ['scorecard']);
  assert.equal(operator.scorecard[0].model, 'secret-model');
  const filtered = parse(await category.execute('orbit_agent_activity', { view: 'scorecard', category: 'bug-fix' }, projectAgent));
  assert.deepEqual(filtered.scorecard, [], 'same filters as the dashboard');
});

test('no model call: the views and the tool make no outbound request', async () => {
  const db = freshDb();
  addRun(db, { outcome: 'shipped' });
  addCall(db, { intent: 'Read the config', result: 'error' });
  const nativeFetch = globalThis.fetch;
  let outbound = 0;
  globalThis.fetch = async () => { outbound += 1; throw new Error('no network'); };
  try {
    buildAgentActivity(db, { project: 'demo', range: 'all' }, { now: NOW });
    const category = createAgentActivityToolCategory({ getDb: () => db, now: () => NOW });
    await category.execute('orbit_agent_activity', { project: 'demo' }, { options: { authorization: { authority: 'operator' } } });
  } finally {
    globalThis.fetch = nativeFetch;
  }
  assert.equal(outbound, 0);
  for (const file of ['../src/agent-scorecard/activity.js', '../src/mcp-tools/agent-activity.js', '../src/routes/agent-scorecard.js']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /callSivants|sivants-dispatcher|fetch\(|https?:\/\//, `${file} reaches no provider`);
  }
});

test('everyday routes are local only and serve each view', async () => {
  const db = freshDb();
  addRun(db, { outcome: 'shipped' });
  addCall(db, { session: 'r1', intent: 'Read the config' });
  const app = express();
  const guarded = [];
  const requireLocalhost = (req, res, next) => { guarded.push(req.path); next(); };
  mountAgentScorecardRoutes({ app, requireLocalhost, getDb: () => db, projectSettings: () => ({ toolIntentField: false }) });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}/api/agent-scorecard/everyday`;
    const get = async (path) => (await fetch(`${base}/${path}`)).json();
    const card = await get('scorecard?project=demo&range=all');
    assert.equal(card.ok, true);
    assert.equal(card.rows.length, 1);
    assert.equal((await get('sessions?project=demo&range=all')).sessions.length, 1);
    assert.equal((await get('tool-health?project=demo&range=all')).tools.length, 1);
    assert.equal((await get('gaps?project=demo&range=all')).intentField.hint, INTENT_FIELD_HINT);
    assert.equal((await get('sessions/r1?project=demo')).session.timeline.length, 1);
    assert.equal((await fetch(`${base}/sessions/r1?project=other`)).status, 404);
    assert.equal(guarded.length, 6, 'every everyday route passes the localhost guard');
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});
