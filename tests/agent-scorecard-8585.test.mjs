// #8585 — Agent Scorecard 1: the local tool-call record, and a fault on every
// unshipped run.
//
// Covers: the fault table against every failure reason Orbit already records
// (unknown reasons fall to 'unknown', never 'agent' by default); one record per
// tools/call for ok / error (incl. an MCP error carried by HTTP 200) / refused /
// timeout through the real /mcp-local transport; provider, model and harness
// filled inside a run; no values under 'shape', redacted values under 'full',
// nothing under 'off'; the intent field; retention; the abandoned rule; zero
// outbound requests; a throwing insert never failing a call; and the per-call
// overhead.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import express from 'express';
import { JSDOM } from 'jsdom';
import Database from 'better-sqlite3';

mkdirSync('.orbit/tmp', { recursive: true });
const root = mkdtempSync(join(process.cwd(), '.orbit/tmp/agent-scorecard-8585-'));
const projectsRoot = join(root, 'projects');
mkdirSync(projectsRoot);
process.env.ORBIT_CONFIG_DIR = join(root, 'config');
mkdirSync(process.env.ORBIT_CONFIG_DIR, { recursive: true });
writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify({ projectsRoot, settings: {}, projects: {}, tokens: [] }));

const { RUN_FAULT_TABLE, RUN_FAULTS, classifyRunFault, collectRunFailureReasons, runOutcome, TERMINAL_RUN_STATUSES } = await import('../src/agent-scorecard/fault.js');
const {
  TOOL_CALL_RECORD_FIELDS, TOOL_INTENT_PROPERTY, classifyToolResult, createToolCallRecorder, ensureAgentScorecardSchema,
  insertToolCall, pruneToolCalls, redactToolCallValue, resolveToolCallRetentionDays, runRecordedToolCall,
  splitToolIntent, validateAgentScorecardSetting, withToolIntentField,
} = await import('../src/agent-scorecard/record.js');
const { buildRunScorecard, createRunScorecardRecorder, recordRunScorecardForRow, scorecardRecordsStartedAt } = await import('../src/agent-scorecard/runs.js');
const { getToolCallSession, listToolCallSessions, listToolCalls, sessionOutcome } = await import('../src/agent-scorecard/read.js');
const { TERMINAL_STATES } = await import('../src/terminal-reason.js');
const { CORPUS_FAILURE_MODES } = await import('../src/benchmark-corpus-schema.js');
const { AGENTIC_FAILURE_CLASSES } = await import('../src/benchmark-agentic-executor.js');
const { BROKER_ORPHAN_FAILURE_REASON } = await import('../src/broker-orphan-reaper.js');
const { classifyPromptCategory } = await import('../src/benchmark-corpus-classifier.js');
const { QUEUE_RETENTION_POLICIES } = await import('../src/queue-retention-policy.js');
const { configureAiAccessGate } = await import('../src/ai-access-gate.js');

const T0 = Date.parse('2026-11-27T12:00:00.000Z');
const DAY = 86_400_000;

function promptsDb() {
  const db = new Database(':memory:');
  db.exec(`CREATE TABLE prompts (
    id INTEGER PRIMARY KEY, project TEXT, content TEXT, status TEXT, verdict TEXT, terminal_reason TEXT,
    metadata TEXT, model TEXT, created_at TEXT, entry_type TEXT DEFAULT 'prompt')`);
  return db;
}

function sqliteTime(ms) {
  return new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
}

// ── 1. the fault table ────────────────────────────────────────────────────

function sourceFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(path, out);
    else if (/\.(?:js|mjs|cjs)$/.test(entry.name) && !/\.test\./.test(entry.name)) out.push(path);
  }
  return out;
}

// Every failureClass / failureReason literal any source file records.
function recordedFailureCodes() {
  const codes = new Set();
  const re = /\bfailure(?:Class|Reason|ReasonOverride)\s*(?::|===|=)\s*'([A-Za-z0-9_-]+)'/g;
  for (const file of sourceFiles(join(process.cwd(), 'src'))) {
    if (/reference-curation\.js$|agent-scorecard/.test(file)) continue; // curation output states are not run failures
    for (const match of readFileSync(file, 'utf8').matchAll(re)) codes.add(match[1]);
  }
  return codes;
}

test('fault table: every terminal state, failure class/reason and corpus failure mode has an entry', () => {
  for (const state of Object.values(TERMINAL_STATES)) {
    assert.ok(Object.hasOwn(RUN_FAULT_TABLE.terminalState, state), `terminal state ${state} is missing from the fault table`);
  }
  for (const mode of CORPUS_FAILURE_MODES) {
    assert.ok(Object.hasOwn(RUN_FAULT_TABLE.corpusFailureMode, mode), `corpus failure mode ${mode} is missing`);
  }
  for (const cls of AGENTIC_FAILURE_CLASSES) {
    assert.ok(Object.hasOwn(RUN_FAULT_TABLE.failureReason, cls), `agentic failure class ${cls} is missing`);
  }
  const recorded = recordedFailureCodes();
  recorded.add(BROKER_ORPHAN_FAILURE_REASON);
  assert.ok(recorded.size >= 10, `expected the source scan to find the recorded failure codes, got ${[...recorded]}`);
  for (const code of recorded) {
    assert.ok(Object.hasOwn(RUN_FAULT_TABLE.failureReason, code), `recorded failure code '${code}' is missing from the fault table`);
  }
  for (const [section, table] of Object.entries(RUN_FAULT_TABLE)) {
    for (const [code, fault] of Object.entries(table)) {
      assert.ok(fault === null || RUN_FAULTS.includes(fault), `${section}.${code} → ${fault}`);
    }
  }
});

test('fault table: each existing reason resolves through the table on an unshipped run', () => {
  for (const [state, fault] of Object.entries(RUN_FAULT_TABLE.terminalState)) {
    const result = classifyRunFault({ status: 'failed', terminal_reason: JSON.stringify({ state }) });
    assert.equal(result.fault, fault ?? 'unknown', state);
  }
  for (const [code, fault] of Object.entries(RUN_FAULT_TABLE.failureReason)) {
    assert.equal(classifyRunFault({ status: 'failed', metadata: JSON.stringify({ failureClass: code }) }).fault, fault ?? 'unknown', code);
    assert.equal(classifyRunFault({ status: 'failed', metadata: JSON.stringify({ failureReason: code }) }).fault, fault ?? 'unknown', code);
  }
  for (const [mode, fault] of Object.entries(RUN_FAULT_TABLE.corpusFailureMode)) {
    assert.equal(classifyRunFault({ status: 'partial', metadata: JSON.stringify({ failureMode: mode }) }).fault, fault ?? 'unknown', mode);
  }
  assert.equal(classifyRunFault({ status: 'failed', terminal_reason: JSON.stringify({ state: 'AUTH_FAILED' }) }).fault, 'external');
  assert.equal(classifyRunFault({ status: 'failed', terminal_reason: JSON.stringify({ state: 'NEVER_RAN' }) }).fault, 'orbit');
  assert.equal(classifyRunFault({ verdict: 'partial', terminal_reason: JSON.stringify({ state: 'VERIFICATION_FAILED' }) }).fault, 'agent');
  assert.equal(classifyRunFault({ status: 'failed', metadata: JSON.stringify({ failureReason: BROKER_ORPHAN_FAILURE_REASON }) }).fault, 'orbit');
  assert.equal(classifyRunFault({ status: 'failed', terminal_reason: JSON.stringify({ state: 'FAILED', evidence: { providerFailure: { failureClass: 'quota' } } }) }).fault, 'external');
});

test('fault: unknown reasons fall to unknown and nothing defaults to agent', () => {
  for (const status of TERMINAL_RUN_STATUSES) {
    const result = classifyRunFault({ status });
    if (status === 'completed') { assert.equal(result.fault, null); continue; }
    assert.equal(result.fault, 'unknown', `${status} without a recorded reason`);
  }
  for (const verdict of ['partial', 'failed', 'evidence_incomplete', 'evidence_conflict', 'cancelled', 'superseded', 'integrated_not_published']) {
    assert.equal(classifyRunFault({ verdict }).fault, 'unknown', verdict);
  }
  assert.equal(classifyRunFault({ status: 'failed', terminal_reason: JSON.stringify({ state: 'BRAND_NEW_STATE' }) }).fault, 'unknown');
  assert.equal(classifyRunFault({ status: 'failed', metadata: JSON.stringify({ failureClass: 'never_seen_before' }) }).fault, 'unknown');
  assert.equal(classifyRunFault({ status: 'failed', terminal_reason: 'not json' }).fault, 'unknown');
  assert.equal(classifyRunFault({ status: 'failed', terminal_reason: JSON.stringify({ state: 'FAILED' }) }).fault, 'unknown');
  // A shipped run has no fault; a running one has no outcome yet.
  assert.deepEqual(classifyRunFault({ verdict: 'shipped', terminal_reason: JSON.stringify({ state: 'AUTH_FAILED' }) }), { outcome: 'shipped', fault: null, reason: null });
  assert.equal(classifyRunFault({ status: 'running' }).outcome, null);
});

test('fault: an Orbit-side or unexplained reason always keeps the agent clear', () => {
  const agentReasons = [
    ...Object.entries(RUN_FAULT_TABLE.terminalState).filter(([, f]) => f === 'agent').map(([state]) => ({ terminal: { state } })),
    ...Object.entries(RUN_FAULT_TABLE.failureReason).filter(([, f]) => f === 'agent').map(([code]) => ({ metadata: { failureClass: code } })),
  ];
  const otherReasons = Object.entries(RUN_FAULT_TABLE.failureReason).filter(([, f]) => f && f !== 'agent');
  assert.ok(agentReasons.length > 0 && otherReasons.length > 0);
  for (const agent of agentReasons) {
    for (const [code, fault] of otherReasons) {
      const row = {
        status: 'failed',
        terminal_reason: JSON.stringify(agent.terminal || { state: 'FAILED' }),
        metadata: JSON.stringify({ ...(agent.metadata || {}), failureReason: code }),
      };
      assert.equal(classifyRunFault(row).fault, fault, `${JSON.stringify(agent)} + ${code}`);
    }
  }
  // Every Orbit-caused reason beats every agent reason.
  for (const [state, fault] of Object.entries(RUN_FAULT_TABLE.terminalState)) {
    if (fault !== 'orbit') continue;
    const row = { status: 'failed', terminal_reason: JSON.stringify({ state }), metadata: JSON.stringify({ failureClass: 'tool_loop_exhaustion' }) };
    assert.equal(classifyRunFault(row).fault, 'orbit', state);
  }
  assert.equal(collectRunFailureReasons({ terminal_reason: JSON.stringify({ state: 'commit_held' }) })[0].code, 'COMMIT_HELD');
});

// ── 2. runs: fault, task category, complexity; no backfill ────────────────

test('runs: an unshipped run created after release gets a fault, category and complexity; historical runs never do', () => {
  const db = promptsDb();
  ensureAgentScorecardSchema(db, { now: T0 });
  assert.equal(scorecardRecordsStartedAt(db), new Date(T0).toISOString());
  const content = '[Orbit] Prompt #9 — Fix the broken login\ncomplexity: high\naudit: false\n\n## Task\nFix the crash.';
  const insert = db.prepare('INSERT INTO prompts (id, project, content, status, verdict, terminal_reason, metadata, model, created_at) VALUES (?,?,?,?,?,?,?,?,?)');
  insert.run(1, 'demo', content, 'failed', 'failed', JSON.stringify({ state: 'AUTH_FAILED' }),
    JSON.stringify({ resolvedProvider: 'anthropic', resolvedModel: 'claude-opus-5-5', resolvedRunner: 'claude-code' }), null, sqliteTime(T0 + 60_000));
  insert.run(2, 'demo', content, 'failed', 'failed', JSON.stringify({ state: 'NEVER_RAN' }), '{}', null, sqliteTime(T0 - DAY));
  insert.run(3, 'demo', 'Add a settings page\ncomplexity: low', 'completed', 'shipped', null, '{}', 'gpt-5', sqliteTime(T0 + 120_000));
  insert.run(4, 'demo', content, 'running', null, null, '{}', null, sqliteTime(T0 + 180_000));

  const recorder = createRunScorecardRecorder({ getDb: () => db, schedule: () => {} });
  recorder.note([1, 2, 3, 4]);
  assert.equal(recorder.flush(), 4);

  const rows = db.prepare('SELECT * FROM agent_run_scorecard ORDER BY run_id').all();
  assert.deepEqual(rows.map((row) => row.run_id), [1, 3], 'the historical run (2) and the running run (4) get no row');
  const [failed, shipped] = rows;
  assert.equal(failed.outcome, 'failed');
  assert.equal(failed.fault, 'external');
  assert.equal(failed.fault_reason, 'terminalState:AUTH_FAILED');
  assert.equal(failed.task_category, classifyPromptCategory(content));
  assert.equal(failed.task_category, 'bug-fix');
  assert.equal(failed.complexity, 'high');
  assert.deepEqual([failed.provider, failed.model, failed.harness], ['anthropic', 'claude-opus-5-5', 'claude-code']);
  assert.equal(shipped.outcome, 'shipped');
  assert.equal(shipped.fault, null);
  assert.equal(shipped.task_category, 'feature');
  assert.equal(shipped.model, 'gpt-5');

  // A later verdict on the same run updates its row; a re-verdict of a
  // historical run still never creates one.
  db.prepare("UPDATE prompts SET verdict = 'shipped', status = 'completed' WHERE id IN (1, 2)").run();
  recordRunScorecardForRow(db, 1);
  recordRunScorecardForRow(db, 2);
  assert.equal(db.prepare('SELECT fault, outcome FROM agent_run_scorecard WHERE run_id = 1').get().outcome, 'shipped');
  assert.equal(db.prepare('SELECT fault FROM agent_run_scorecard WHERE run_id = 1').get().fault, null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM agent_run_scorecard WHERE run_id = 2').get().n, 0);
  assert.equal(buildRunScorecard(null), null);
});

test('migration is additive: existing tables and rows are untouched and the schema step is repeatable', () => {
  const db = promptsDb();
  db.prepare("INSERT INTO prompts (id, project, content, status) VALUES (1, 'demo', 'x', 'completed')").run();
  const before = db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'prompts'").get().sql;
  ensureAgentScorecardSchema(db, { now: T0 });
  ensureAgentScorecardSchema(db, { now: T0 + DAY });
  assert.equal(db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'prompts'").get().sql, before);
  assert.deepEqual(db.prepare('SELECT id, status FROM prompts').all(), [{ id: 1, status: 'completed' }]);
  assert.equal(scorecardRecordsStartedAt(db), new Date(T0).toISOString(), 'the release marker is written once');
  for (const table of ['agent_tool_calls', 'agent_run_scorecard', 'agent_scorecard_meta']) {
    assert.equal(QUEUE_RETENTION_POLICIES[table]?.kind, 'keep-forever', `${table} declares a retention owner`);
  }
  const columns = db.prepare('PRAGMA table_info(agent_tool_calls)').all().map((c) => c.name);
  assert.deepEqual(columns, [...TOOL_CALL_RECORD_FIELDS]);
});

// ── 3. record pieces ──────────────────────────────────────────────────────

test('result classification reads the actual result', () => {
  assert.deepEqual(classifyToolResult({ content: [{ type: 'text', text: '{"ok":true}' }] }), { result: 'ok', errorCode: null });
  assert.deepEqual(classifyToolResult({ content: [{ type: 'text', text: '{"error":"bad input","code":"INVALID_ARGS"}' }], isError: true }), { result: 'error', errorCode: 'INVALID_ARGS' });
  assert.deepEqual(classifyToolResult({ content: [{ type: 'text', text: 'Error reading file: ENOENT /x/secret path' }], isError: true }), { result: 'error', errorCode: 'tool_error' });
  assert.equal(classifyToolResult({ content: [{ type: 'text', text: JSON.stringify({ error: 'Tool timed out — Orbit server may be busy. Try again in a moment.', tool: 'x' }) }], isError: true }).result, 'timeout');
  assert.equal(classifyToolResult({ content: [{ type: 'text', text: JSON.stringify({ classification: 'timeout' }) }], isError: true }).result, 'timeout');
  assert.deepEqual(classifyToolResult({ content: [{ type: 'text', text: JSON.stringify({ error: 'mcp_authority_forbidden' }) }], isError: true }), { result: 'refused', errorCode: 'mcp_authority_forbidden' });
  assert.equal(classifyToolResult({ content: [{ type: 'text', text: JSON.stringify({ error: 'orbit_vault_get is reserved for the node operator. Project-scoped agent sessions cannot call it.' }) }], isError: true }).result, 'refused');
  assert.deepEqual(classifyToolResult(undefined, { thrown: Object.assign(new Error('boom: a long message body'), { code: -32602 }) }), { result: 'error', errorCode: 'rpc_-32602' });
  // An error code is never a message body.
  const long = classifyToolResult({ content: [{ type: 'text', text: JSON.stringify({ error: 'Something went wrong with the thing you asked for' }) }], isError: true });
  assert.equal(long.errorCode, 'tool_error');
});

test('full values are secret-redacted, then cut to 4 KB', () => {
  const stored = redactToolCallValue({ token: 'sk-abcdefghijklmnopqrstuvwxyz123456', auth: 'Bearer abc.def.ghi', pad: 'x'.repeat(10_000) });
  assert.doesNotMatch(stored, /sk-abcdefghijklmnop|Bearer abc/);
  assert.match(stored, /\[REDACTED:sk-key\]/);
  assert.ok(Buffer.byteLength(stored, 'utf8') <= 4096);
});

test('settings: validation and retention bounds', () => {
  assert.equal(validateAgentScorecardSetting('toolCallLogging', 'full'), null);
  assert.match(validateAgentScorecardSetting('toolCallLogging', 'everything'), /off.*shape.*full/);
  assert.equal(validateAgentScorecardSetting('toolIntentField', true), null);
  assert.match(validateAgentScorecardSetting('toolIntentField', 'yes'), /true or false/);
  assert.equal(validateAgentScorecardSetting('toolCallRetentionDays', 7), null);
  assert.match(validateAgentScorecardSetting('toolCallRetentionDays', 6), /7 to 365/);
  assert.match(validateAgentScorecardSetting('toolCallRetentionDays', 366), /7 to 365/);
  assert.equal(validateAgentScorecardSetting('toolCallRetentionDays', null), null);
  assert.equal(validateAgentScorecardSetting('unrelated', 'anything'), null);
  assert.equal(resolveToolCallRetentionDays(null), 30);
  assert.equal(resolveToolCallRetentionDays({ toolCallRetentionDays: 1 }), 7);
  assert.equal(resolveToolCallRetentionDays({ toolCallRetentionDays: 9999 }), 365);
});

test('intent: one optional property added when on, schemas untouched when off, stripped before the handler and stored', async () => {
  const tools = [
    { name: 'a', inputSchema: { type: 'object', properties: { project: { type: 'string' } }, required: ['project'] } },
    { name: 'b', inputSchema: { type: 'object' } },
  ];
  const snapshot = JSON.stringify(tools);
  const withIntent = withToolIntentField(tools);
  assert.equal(JSON.stringify(tools), snapshot, 'the registered schemas are not modified');
  assert.deepEqual(withIntent[0].inputSchema.properties.intent, { ...TOOL_INTENT_PROPERTY });
  assert.deepEqual(withIntent[0].inputSchema.required, ['project'], 'intent stays optional');
  assert.deepEqual(withIntent[1].inputSchema.properties, { intent: { ...TOOL_INTENT_PROPERTY } });
  assert.equal(withToolIntentField(tools), withIntent, 'memoized per list');

  const db = promptsDb();
  const settings = { on: { toolIntentField: true }, off: {} };
  const recorder = createToolCallRecorder({ getDb: () => db, projectSettings: (slug) => settings[slug], schedule: () => {} });
  assert.equal(recorder.toolsFor('off', tools), tools, 'off: the very same list');
  assert.equal(recorder.toolsFor(null, tools), tools);
  assert.equal(recorder.toolsFor('on', tools), withIntent);

  const seen = [];
  const handler = async (args) => { seen.push(args); return { content: [{ type: 'text', text: '{}' }] }; };
  await runRecordedToolCall(recorder, { tool: 'a', args: { project: 'on', intent: '  Find the failing test.  ' }, project: 'on', transport: 'local' }, handler);
  await runRecordedToolCall(recorder, { tool: 'a', args: { project: 'off', intent: 'kept' }, project: 'off', transport: 'local' }, handler);
  // The session listed tools for 'on'; a call naming another project still has intent removed.
  await runRecordedToolCall(recorder, { tool: 'a', args: { project: 'off', intent: 'Cross-project.' }, project: 'off', listProject: 'on', transport: 'http' }, handler);
  assert.deepEqual(seen, [{ project: 'on' }, { project: 'off', intent: 'kept' }, { project: 'off' }]);
  recorder.flush();
  const rows = db.prepare('SELECT project, intent, arg_keys FROM agent_tool_calls ORDER BY id').all();
  assert.deepEqual(rows, [
    { project: 'on', intent: 'Find the failing test.', arg_keys: '["project"]' },
    { project: 'off', intent: null, arg_keys: '["project","intent"]' },
    { project: 'off', intent: 'Cross-project.', arg_keys: '["project"]' },
  ]);
  assert.equal(splitToolIntent({ intent: 'x'.repeat(500) }).intent.length, 280);
});

// ── 4. retention and the read API ─────────────────────────────────────────

function seedCall(db, overrides = {}) {
  insertToolCall(db, {
    started_at: new Date(T0).toISOString(), finished_at: new Date(T0 + 5).toISOString(), duration_ms: 5,
    project: 'demo', session_id: 's1', client_name: 'claude-code', client_version: '2.0', server: 'orbit', transport: 'local',
    provider: null, model: null, harness: null, run_id: null, agent_session_id: null, tool: 'orbit_status', result: 'ok',
    error_code: null, arg_keys: '[]', arg_bytes: 2, result_bytes: 10, intent: null, args_value: null, result_value: null,
    logging: 'shape', ...overrides,
  });
}

test('retention: rows older than each project\'s toolCallRetentionDays are deleted', () => {
  const db = promptsDb();
  ensureAgentScorecardSchema(db, { now: T0 });
  for (const [project, ageDays] of [['demo', 29], ['demo', 31], ['short', 6], ['short', 8], ['long', 300], ['long', 400], [null, 31]]) {
    seedCall(db, { project, started_at: new Date(T0 - ageDays * DAY).toISOString() });
  }
  const settings = { short: { toolCallRetentionDays: 7 }, long: { toolCallRetentionDays: 365 } };
  const result = pruneToolCalls(db, { projectSettings: (slug) => settings[slug] || null, now: T0 });
  assert.equal(result.deleted, 4);
  const left = db.prepare('SELECT project, started_at FROM agent_tool_calls ORDER BY project, started_at').all()
    .map((row) => [row.project, Math.round((T0 - Date.parse(row.started_at)) / DAY)]);
  assert.deepEqual(left, [['demo', 29], ['long', 300], ['short', 6]]);
});

test('read API: filters, cursor paging, sessions in order, and the abandoned rule', () => {
  const db = promptsDb();
  ensureAgentScorecardSchema(db, { now: T0 });
  db.prepare("INSERT INTO prompts (id, project, content, status, verdict) VALUES (7, 'demo', 'x', 'completed', 'shipped'), (8, 'demo', 'x', 'partial', 'partial'), (9, 'demo', 'x', 'running', NULL)").run();
  const at = (minutesAgo) => new Date(T0 - minutesAgo * 60_000).toISOString();
  seedCall(db, { session_id: 'shipped', run_id: 7, started_at: at(90), tool: 'orbit_status' });
  seedCall(db, { session_id: 'shipped', run_id: 7, started_at: at(80), tool: 'orbit_queue_list', result: 'error', error_code: 'tool_error' });
  seedCall(db, { session_id: 'partial', run_id: 8, started_at: at(70), provider: 'openai', model: 'gpt-5' });
  seedCall(db, { session_id: 'stale', started_at: at(31), client_name: 'codex' });
  seedCall(db, { session_id: 'live', run_id: 9, started_at: at(10) });

  const page1 = listToolCalls(db, { limit: 2 });
  assert.equal(page1.calls.length, 2);
  assert.ok(page1.nextCursor);
  const page2 = listToolCalls(db, { limit: 2, cursor: page1.nextCursor });
  const page3 = listToolCalls(db, { limit: 2, cursor: page2.nextCursor });
  assert.equal(page3.nextCursor, null);
  assert.equal(new Set([...page1.calls, ...page2.calls, ...page3.calls].map((c) => c.id)).size, 5);
  assert.deepEqual(listToolCalls(db, { result: 'error' }).calls.map((c) => c.tool), ['orbit_queue_list']);
  assert.deepEqual(listToolCalls(db, { provider: 'openai', model: 'gpt-5' }).calls.map((c) => c.sessionId), ['partial']);
  assert.deepEqual(listToolCalls(db, { client: 'codex' }).calls.map((c) => c.sessionId), ['stale']);
  assert.deepEqual(listToolCalls(db, { session: 'shipped', tool: 'orbit_status' }).calls.length, 1);
  assert.equal(listToolCalls(db, { since: at(32) }).calls.length, 2);
  assert.equal(listToolCalls(db, { until: at(75) }).calls.length, 2);
  assert.equal(listToolCalls(db).calls[0].argsValue, undefined, 'no values on shape rows');

  const sessions = listToolCallSessions(db, {}, { now: T0 });
  const outcomes = Object.fromEntries(sessions.sessions.map((s) => [s.sessionId, s.outcome]));
  assert.deepEqual(outcomes, { live: 'unknown', stale: 'abandoned', partial: 'partial', shipped: 'shipped' });
  const pagedA = listToolCallSessions(db, { limit: 2 }, { now: T0 });
  const pagedB = listToolCallSessions(db, { limit: 2, cursor: pagedA.nextCursor }, { now: T0 });
  assert.deepEqual([...pagedA.sessions, ...pagedB.sessions].map((s) => s.sessionId), ['live', 'stale', 'partial', 'shipped']);
  const session = getToolCallSession(db, 'shipped', { now: T0 });
  assert.deepEqual(session.callsInOrder.map((c) => c.tool), ['orbit_status', 'orbit_queue_list']);
  assert.equal(session.outcome, 'shipped');

  assert.equal(sessionOutcome({ lastCallAt: at(29), now: T0 }), 'unknown');
  assert.equal(sessionOutcome({ lastCallAt: at(30), now: T0 }), 'abandoned');
  assert.equal(sessionOutcome({ runOutcome: 'failed', lastCallAt: at(300), now: T0 }), 'failed');
  assert.equal(runOutcome({ status: 'running' }), null);
});

test('read API routes are local-only and serve calls and sessions', async () => {
  const { mountAgentScorecardRoutes } = await import('../src/routes/agent-scorecard.js');
  const db = promptsDb();
  ensureAgentScorecardSchema(db, { now: T0 });
  seedCall(db, { session_id: 'abc', started_at: new Date(Date.now() - 60_000).toISOString() });
  seedCall(db, { session_id: 'abc', tool: 'orbit_queue_list', started_at: new Date(Date.now() - 30_000).toISOString() });
  const app = express();
  let remote = false;
  const requireLocalhost = (req, res, next) => (remote ? res.sendStatus(403) : next());
  mountAgentScorecardRoutes({ app, requireLocalhost, getDb: () => db });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}/api/agent-scorecard`;
    const calls = await (await fetch(`${base}/calls?session=abc&limit=1`)).json();
    assert.equal(calls.calls.length, 1);
    assert.equal(calls.calls[0].tool, 'orbit_queue_list');
    const more = await (await fetch(`${base}/calls?session=abc&limit=1&cursor=${calls.nextCursor}`)).json();
    assert.equal(more.calls[0].tool, 'orbit_status');
    const sessions = await (await fetch(`${base}/sessions`)).json();
    assert.deepEqual(sessions.sessions.map((s) => [s.sessionId, s.outcome]), [['abc', 'unknown']]);
    const one = await (await fetch(`${base}/sessions/abc`)).json();
    assert.deepEqual(one.session.callsInOrder.map((c) => c.tool), ['orbit_status', 'orbit_queue_list']);
    assert.equal((await fetch(`${base}/sessions/missing`)).status, 404);
    remote = true;
    assert.equal((await fetch(`${base}/calls`)).status, 403);
  } finally {
    server.close();
  }
});

// ── 5. failure isolation, outbound requests, overhead ─────────────────────

test('a throwing insert, settings lookup or schema never fails or changes the tool call', async () => {
  const broken = { prepare() { throw new Error('disk I/O error'); }, exec() { throw new Error('disk I/O error'); }, transaction() { throw new Error('x'); } };
  const logs = [];
  const recorder = createToolCallRecorder({ getDb: () => broken, projectSettings: () => { throw new Error('config gone'); }, schedule: () => {}, log: (line) => logs.push(line) });
  const result = { content: [{ type: 'text', text: '{"ok":true}' }] };
  const returned = await runRecordedToolCall(recorder, { tool: 't', args: { a: 1 }, runId: '12', transport: 'http' }, async () => result);
  assert.equal(returned, result, 'the very same result object is returned');
  assert.equal(recorder.flush(), 0);
  assert.equal(logs.length, 1, 'the failure is logged once');
  const error = new Error('handler failed');
  await assert.rejects(runRecordedToolCall(recorder, { tool: 't', args: {}, transport: 'http' }, async () => { throw error; }), (thrown) => thrown === error);
  const exploding = { begin() { throw new Error('recorder broke'); } };
  assert.equal(await runRecordedToolCall(exploding, { tool: 't', args: { a: 1 } }, async (args) => args.a), 1);
});

test('zero outbound requests while recording 50 calls', async () => {
  const http = (await import('node:http')).default;
  const https = (await import('node:https')).default;
  const original = { fetch: globalThis.fetch, httpRequest: http.request, httpGet: http.get, httpsRequest: https.request, httpsGet: https.get };
  let outbound = 0;
  const refuse = () => { outbound += 1; throw new Error('outbound request attempted'); };
  globalThis.fetch = refuse;
  http.request = refuse; http.get = refuse; https.request = refuse; https.get = refuse;
  // The Sivants client sits behind the AI access gate; make every gate call throw.
  configureAiAccessGate({
    decide: refuse, authorize: refuse, authorizeSivantsProxy: refuse, authorizeOwnKey: refuse,
    onProviderFailure: refuse, status: refuse,
  });
  try {
    const db = promptsDb();
    db.prepare("INSERT INTO prompts (id, project, content, status, metadata, created_at) VALUES (5, 'demo', 'x', 'running', ?, ?)").run(JSON.stringify({ resolvedProvider: 'anthropic' }), sqliteTime(T0));
    const recorder = createToolCallRecorder({ getDb: () => db, projectSettings: () => ({ toolCallLogging: 'full', toolIntentField: true }), schedule: () => {} });
    for (let i = 0; i < 50; i++) {
      await runRecordedToolCall(recorder, { tool: `t${i % 5}`, args: { i, intent: 'why' }, runId: 5, transport: 'local', sessionId: 'run:5' },
        async () => (i % 7 === 0 ? { content: [{ type: 'text', text: '{"error":"nope"}' }], isError: true } : { content: [{ type: 'text', text: 'ok' }] }));
    }
    recorder.flush();
    listToolCalls(db, {});
    listToolCallSessions(db, {});
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM agent_tool_calls').get().n, 50);
    assert.equal(outbound, 0);
  } finally {
    globalThis.fetch = original.fetch;
    http.request = original.httpRequest; http.get = original.httpGet;
    https.request = original.httpsRequest; https.get = original.httpsGet;
    configureAiAccessGate(null);
  }
});

test('recording adds under 2 ms median per call over 200 calls (including the deferred write)', async () => {
  const db = new Database(join(root, 'overhead.db'));
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE prompts (id INTEGER PRIMARY KEY, project TEXT, model TEXT, metadata TEXT)');
  const recorder = createToolCallRecorder({ getDb: () => db, projectSettings: () => ({ toolCallLogging: 'full' }), schedule: () => {} });
  const result = { content: [{ type: 'text', text: JSON.stringify({ rows: Array.from({ length: 20 }, (_, i) => ({ i, name: `row ${i}` })) }) }] };
  const handler = async () => result;
  const args = { project: 'demo', limit: 20 };
  for (let i = 0; i < 20; i++) { await handler(args); await runRecordedToolCall(recorder, { tool: 'w', args, transport: 'local' }, handler); }
  recorder.flush();
  const bare = [];
  const recorded = [];
  for (let i = 0; i < 200; i++) {
    let t = performance.now();
    await handler(args);
    bare.push(performance.now() - t);
    t = performance.now();
    await runRecordedToolCall(recorder, { tool: 'w', args, transport: 'local', project: 'demo', sessionId: 's' }, handler);
    recorder.flush();
    recorded.push(performance.now() - t);
  }
  const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
  const overhead = median(recorded) - median(bare);
  assert.ok(overhead < 2, `median recording overhead ${overhead.toFixed(3)} ms`);
  db.close();
});

// ── 6. through the real /mcp-local transport ──────────────────────────────

test('one record per tools/call through /mcp-local: ok, error (HTTP 200), refused; run context; shape/full/off; intent', async () => {
  const { initQueue } = await import('../src/queue.js');
  await initQueue();
  const { mountFirstRunSetupRoutes } = await import('../src/routes/first-run-setup.js');
  const { mountMcpServer } = await import('../src/mcp-server.js');

  const recordDb = promptsDb();
  recordDb.prepare('INSERT INTO prompts (id, project, content, status, metadata, model, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(42, 'demo', 'task', 'running', JSON.stringify({ resolvedProvider: 'anthropic', resolvedRunner: 'claude-code' }), 'claude-opus-5-5', sqliteTime(Date.now()));
  const projectSettings = { demo: { toolCallLogging: 'shape' }, loud: { toolCallLogging: 'full', toolIntentField: true }, quiet: { toolCallLogging: 'off' } };
  const recorder = createToolCallRecorder({ getDb: () => recordDb, projectSettings: (slug) => projectSettings[slug] || null, schedule: () => {} });

  const { LOCAL_MCP_TOKEN_SCOPE, mintStoredToken } = await import('../src/auth-token-store.js');
  const demoPath = join(projectsRoot, 'demo');
  mkdirSync(demoPath, { recursive: true });
  const mcpConfig = {
    projectsRoot, settings: {}, tokens: [],
    projects: { demo: { display_name: 'Demo', path: demoPath, completion_log: 'COMPLETION_LOG.md' } },
  };
  const { token } = await mintStoredToken(mcpConfig, {
    label: 'agent scorecard fixture',
    scope: LOCAL_MCP_TOKEN_SCOPE,
    persist: async (next) => { writeFileSync(join(process.env.ORBIT_CONFIG_DIR, 'config.json'), JSON.stringify(next)); },
  });
  const app = express();
  mountFirstRunSetupRoutes({ app, requireLocalhost: (_req, _res, next) => next() });
  mountMcpServer({
    app,
    config: mcpConfig,
    getProjectColor: () => ({ hex: '#123456', colorIndex: 0 }),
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
    toolCallRecorder: recorder,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  test.after(() => { server.closeAllConnections?.(); server.close(); });
  const port = server.address().port;

  const rpc = async (method, params, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp-local`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  const runHeaders = { 'X-Orbit-Project': 'demo', 'X-Orbit-Queue-Row-Id': '42' };
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.1.0' } }, runHeaders);

  const listed = await rpc('tools/list', {}, runHeaders);
  assert.ok(listed.result, JSON.stringify(listed.error));
  assert.ok(listed.result.tools.length > 5);
  assert.ok(listed.result.tools.every((tool) => !tool.inputSchema?.properties?.intent), 'intent off: schemas unchanged');
  const loudList = await rpc('tools/list', {}, { 'X-Orbit-Project': 'loud' });
  assert.ok(loudList.result.tools.every((tool) => tool.inputSchema?.properties?.intent?.type === 'string'), 'intent on: every tool gets it');

  const ok = await rpc('tools/call', { name: 'orbit_list_projects', arguments: {} }, runHeaders);
  assert.equal(ok.result.isError, undefined, JSON.stringify(ok));
  const failed = await rpc('tools/call', { name: 'orbit_get_context_file', arguments: { project: 'demo', filename: '../../nope.md' } }, runHeaders);
  assert.equal(failed.result?.isError, true, JSON.stringify(failed));
  const refused = await rpc('tools/call', { name: 'orbit_vault_get', arguments: { key: 'x' } }, runHeaders);
  assert.equal(refused.result?.isError, true, JSON.stringify(refused));
  const loud = await rpc('tools/call', { name: 'orbit_list_projects', arguments: { project: 'loud', intent: 'See what is registered.', note: 'sk-abcdefghijklmnopqrstuvwxyz123456' } }, { 'X-Orbit-Project': 'loud' });
  assert.equal(loud.result.isError, undefined, JSON.stringify(loud));
  await rpc('tools/call', { name: 'orbit_list_projects', arguments: {} }, { 'X-Orbit-Project': 'quiet' });
  recorder.flush();

  const rows = recordDb.prepare('SELECT * FROM agent_tool_calls ORDER BY id').all();
  assert.equal(rows.length, 4, 'one row per call; nothing for the project with logging off');
  const [okRow, errorRow, refusedRow, fullRow] = rows;
  assert.deepEqual([okRow.tool, okRow.result], ['orbit_list_projects', 'ok']);
  assert.deepEqual([errorRow.tool, errorRow.result], ['orbit_get_context_file', 'error']);
  assert.deepEqual([refusedRow.tool, refusedRow.result], ['orbit_vault_get', 'refused']);
  for (const row of [okRow, errorRow, refusedRow]) {
    assert.equal(row.transport, 'local');
    assert.equal(row.server, 'orbit');
    assert.equal(row.run_id, 42);
    assert.equal(row.session_id, 'run:42');
    assert.equal(row.project, 'demo');
    assert.deepEqual([row.provider, row.model, row.harness], ['anthropic', 'claude-opus-5-5', 'claude-code']);
    assert.deepEqual([row.client_name, row.client_version], ['claude-code', '2.1.0']);
    assert.equal(row.logging, 'shape');
    assert.equal(row.args_value, null, 'no values under shape');
    assert.equal(row.result_value, null, 'no values under shape');
    assert.ok(row.duration_ms >= 0 && row.result_bytes > 0);
    assert.ok(!errorRow.error_code.includes(' '), 'error code is a code, not a message');
  }
  assert.deepEqual(JSON.parse(errorRow.arg_keys), ['project', 'filename']);
  assert.equal(fullRow.logging, 'full');
  assert.equal(fullRow.intent, 'See what is registered.');
  assert.deepEqual(JSON.parse(fullRow.arg_keys), ['project', 'note']);
  assert.ok(fullRow.args_value && !fullRow.args_value.includes('sk-abcdefghijklmnop'), 'values redacted');
  assert.ok(Buffer.byteLength(fullRow.result_value, 'utf8') <= 4096);
  assert.equal(fullRow.run_id, null);

  // The streamable HTTP transport (/mcp-v2): session id and client come from
  // initialize; a stateful session keeps its calls together.
  let session = null;
  const v2 = async (method, params = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/mcp-v2`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`,
        ...(session ? { 'Mcp-Session-Id': session } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    session = response.headers.get('mcp-session-id') || session;
    assert.equal(response.status, 200);
    const body = await response.text();
    return (body.startsWith('event:') || body.startsWith('data:')
      ? JSON.parse(body.split(/\r?\n/).find((line) => line.startsWith('data:')).slice(5))
      : JSON.parse(body)).result;
  };
  // Open the actual setup panel after the local calls above. Its proof reads
  // go to the same scratch server and database that receive the HTTP client.
  const dom = new JSDOM('<body></body>', { runScripts: 'outside-only' });
  test.after(() => dom.window.close());
  const win = dom.window;
  win.__ORBIT_FIRST_RUN_SETUP_NO_AUTO_INIT__ = true;
  let poll;
  win.setInterval = (callback) => { poll = callback; return 1; };
  win.fetch = (path, options) => fetch(`http://127.0.0.1:${port}${path}`, options);
  win.eval(readFileSync(join(process.cwd(), 'src/modules/first-run-setup.js'), 'utf8'));
  await win.orbitFirstRunSetup.open({ status: {
    server: ['server', 'mcp-endpoint', 'config'].map((id) => ({ id, status: 'ok' })),
    agents: [{ key: 'codex', installed: true, connected: true }],
    projects: [{ slug: 'demo', name: 'Demo' }],
  } });
  win.document.querySelector('[data-frs-agent="codex"]').click();
  await v2('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'codex', version: '0.9' } });
  await poll();
  assert.match(win.document.querySelector('.frs-footer').textContent, /3 of 4/);
  assert.equal(win.document.querySelector('[data-frs-step="prove"]').dataset.frsDone, 'false',
    'old calls and a fresh initialize cannot finish setup');
  const v2Ok = await v2('tools/call', { name: 'orbit_list_projects', arguments: {} });
  assert.equal(v2Ok.isError, undefined);
  const v2Error = await v2('tools/call', { name: 'orbit_no_such_tool', arguments: { x: 1 } });
  assert.equal(v2Error.isError, true);
  recorder.flush();
  await poll();
  assert.equal(win.document.querySelector('[data-frs-proof-success]').textContent, "Codex just read your projects from Orbit. It's connected.");
  assert.match(win.document.querySelector('[data-frs-step="prove"]').textContent, /Project seen: Demo/);
  assert.match(win.document.querySelector('.frs-footer').textContent, /4 of 4/);
  const v2Rows = recordDb.prepare("SELECT * FROM agent_tool_calls WHERE transport = 'http' ORDER BY id").all();
  assert.deepEqual(v2Rows.map((row) => [row.tool, row.result]), [['orbit_list_projects', 'ok'], ['orbit_no_such_tool', 'error']]);
  for (const row of v2Rows) {
    assert.equal(row.session_id, session);
    assert.deepEqual([row.client_name, row.client_version], ['codex', '0.9']);
    assert.equal(row.args_value, null);
  }
  assert.equal(getToolCallSession(recordDb, session).callsInOrder.length, 2);
});

test('timeout: the real tool-timeout result is recorded as timeout', async () => {
  const db = promptsDb();
  const recorder = createToolCallRecorder({ getDb: () => db, schedule: () => {} });
  const timedOut = { content: [{ type: 'text', text: JSON.stringify({ error: 'Tool timed out — Orbit server may be busy. Try again in a moment.', tool: 'orbit_status' }, null, 2) }], isError: true };
  const returned = await runRecordedToolCall(recorder, { tool: 'orbit_status', args: {}, transport: 'http', sessionId: 'abc' }, async () => timedOut);
  assert.equal(returned, timedOut);
  recorder.flush();
  assert.deepEqual(db.prepare('SELECT tool, result, error_code, transport FROM agent_tool_calls').all(), [
    { tool: 'orbit_status', result: 'timeout', error_code: 'timeout', transport: 'http' },
  ]);
});
