// #8678 — subscription CLI benchmark runs get their token use from Orbit's
// existing subscription ingesters. Rows carry the run's id when their working
// folder is the run's worktree (or their session belongs to the run), the
// run's own logs are ingested before cleanup, and det reads those rows.

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { git as sanitizedGit } from './helpers/git.mjs';

import {
  attributeBenchmarkUsageArgs, captureBenchmarkRunUsage, registerBenchmarkRunSessions, registerBenchmarkRunWorkspace,
  applyBenchmarkRunUsage, readAgyBenchmarkConversationId, summarizeBenchmarkRunUsage,
  readOpenCodeSessionUsage, grokSessionIdsForWorkspace,
} from '../src/benchmark-run-usage.js';
import { createClaudeSubscriptionTailer } from '../src/claude-subscription-ingest.js';
import { createCodexSubscriptionTailer } from '../src/codex-subscription-ingest.js';
import { createBenchmarkJobV2 } from '../src/benchmark-store.js';
import { listJobRuns } from '../src/benchmark-run-store.js';
import { launchBenchmarkJob } from '../src/benchmark-runner.js';

const Database = createRequire(import.meta.url)('better-sqlite3');
const scratch = resolve('.orbit/tmp');
mkdirSync(scratch, { recursive: true });

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(scratch, prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
}

function usageDb(t) {
  const root = mkdtempSync(join(scratch, 'usage-8678-'));
  const db = new Database(join(root, 'fixture.sqlite'));
  db.exec(`CREATE TABLE api_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER, model TEXT, call_type TEXT, provider TEXT, usage_source TEXT,
    session_id TEXT, prompt_tokens INTEGER, completion_tokens INTEGER, cache_read_input_tokens INTEGER,
    cost_usd REAL, imputed_usd REAL, benchmark_run_id TEXT)`);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  return db;
}

// Stands in for the server recorder: attribute, then insert.
function recorder(db) {
  return (args) => {
    const a = attributeBenchmarkUsageArgs(db, args);
    db.prepare(`INSERT INTO api_usage (ts, model, call_type, provider, usage_source, session_id, prompt_tokens, completion_tokens,
      cache_read_input_tokens, cost_usd, imputed_usd, benchmark_run_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`)
      .run(a.ts || Date.now(), a.model, a.callType, a.provider || null, a.usageSource || null, a.sessionId || null, a.promptTokens || 0, a.completionTokens || 0,
        a.cacheReadInputTokens || 0, a.imputedUsd ?? 0.01, a.benchmarkRunId ?? null);
  };
}

const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join('\n') + '\n';

test('#8700 captures only the conversation created by the benchmark launch', async t => {
  const db = usageDb(t);
  const home = tempDir(t, 'agy-8700-');
  const conversationId = '48c4c0f8-6e60-4721-89fa-5ac1162a102f';
  const otherId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const writeTranscript = (id, records) => {
    const logs = join(home, '.gemini', 'antigravity-cli', 'brain', id, '.system_generated', 'logs');
    mkdirSync(logs, { recursive: true });
    writeFileSync(join(logs, 'transcript_full.jsonl'), jsonl(records) + '{truncated');
  };
  writeTranscript(conversationId, [
    { type: 'user', content: 'fixture' },
    { model: 'gemini-4-neon-low', input_tokens: 20, cache_read_tokens: 100, output_tokens: 5 },
    { model: 'gemini-4-neon-low', input_tokens: 10, cache_read_tokens: 110, output_tokens: 3 },
    { model: 'gemini-4-carbon-low', input_tokens: 7, output_tokens: 2 },
  ]);
  writeTranscript(otherId, [{ model: 'gemini-4-neon-low', input_tokens: 9000, output_tokens: 9000 }]);
  const launchLog = join(home, 'launch.log');
  writeFileSync(launchLog,
    `I1204 22:04:29.558729    1195 server.go:1270] Created conversation ${conversationId} (backend=BACKEND_TYPE_UNSPECIFIED)\n`
    + `I1204 22:04:29.559330    1195 server.go:3678] GetConversationDetail: found conversation ${otherId} (active=true)\n`);
  const agyConversationId = await readAgyBenchmarkConversationId(launchLog);
  const writes = [];
  const recordUsage = (args) => { writes.push(args); recorder(db)(args); };
  const options = { db, runId: 54, runner: 'agy', agyConversationId, agyHome: home, recordUsage, tickers: {} };
  const capture = await captureBenchmarkRunUsage(options);
  assert.deepEqual(capture.errors, []);
  assert.equal(capture.agyRows, 2);
  assert.equal((await captureBenchmarkRunUsage(options)).agyRows, 0);
  assert.equal((await captureBenchmarkRunUsage({ ...options, runId: 55 })).agyRows, 0);
  assert.deepEqual(writes.map(row => [row.model, row.promptTokens, row.cacheReadInputTokens, row.completionTokens]), [
    ['gemini-4-neon-low', 240, 210, 8], ['gemini-4-carbon-low', 7, 0, 2],
  ]);
  assert.ok(writes.every(row => row.callType === 'agy_subscription' && row.usageSource === 'agy-transcript'
    && row.sessionId === conversationId && row.benchmarkRunId === '54'));
  const record = {};
  recordUsage({ benchmarkRunId: '54', provider: 'openai', model: 'gpt-6-luna',
    callType: 'benchmark_review', promptTokens: 9999, completionTokens: 9999 });
  applyBenchmarkRunUsage(db, 54, record, { provider: 'agy', model: 'gemini-4-neon' });
  assert.deepEqual(record.egress.usage, { input: 247, output: 10, cacheRead: 210 });
  assert.equal(record.costStatus, 'available');
  assert.ok(record.imputedUSD > 0);
  assert.equal(summarizeBenchmarkRunUsage(db, 55), null);
  assert.equal((await captureBenchmarkRunUsage({ ...options, agyConversationId: null })).agyRows, 0);
});

test('#8700 a Gemini coding turn persists its run tokens and catalog cost', async t => {
  const repo = tempDir(t, 'agy-8700-repo-');
  const home = tempDir(t, 'agy-8700-home-');
  const git = (...args) => sanitizedGit(repo, args);
  git('init'); git('config', 'user.email', 'u@test.local'); git('config', 'user.name', 'U');
  writeFileSync(join(repo, 'a.txt'), 'a\n'); git('add', '.'); git('commit', '-m', 'seed');
  const db = usageDb(t);
  db.exec(`CREATE TABLE benchmark_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, job_type TEXT, status TEXT, model TEXT,
    dataset TEXT, worktree_path TEXT, results TEXT, prompt_id INTEGER, error TEXT, created_at TEXT, started_at TEXT, completed_at TEXT)`);
  const { id } = createBenchmarkJobV2(db, { project: 'fixture', mode: 'agentic', prompt: 'Edit',
    goals: ['edit', 'add', 'finish'], runs_per_model: 1,
    configs: [{ agent: 'agy', model: 'gemini-4-neon', tier: 'low' }] });
  const conversationId = '48c4c0f8-6e60-4721-89fa-5ac1162a102f';
  const transcriptDir = join(home, '.gemini', 'antigravity-cli', 'brain', conversationId, '.system_generated', 'logs');
  let launchLog;
  const ptyHost = {
    spawnPty({ args, cwd }) {
      launchLog = args[args.indexOf('--log-file') + 1];
      writeFileSync(launchLog, `I1204 22:04:29.558729    1195 server.go:1270] Created conversation ${conversationId} (backend=BACKEND_TYPE_UNSPECIFIED)\n`);
      mkdirSync(transcriptDir, { recursive: true });
      writeFileSync(join(transcriptDir, 'transcript_full.jsonl'), jsonl([
        { model: 'gemini-4-neon-low', input_tokens: 20, cache_read_tokens: 100, output_tokens: 5 },
      ]));
      writeFileSync(join(cwd, 'a.txt'), 'b\n');
      writeFileSync(join(cwd, '.orbit', 'tmp', 'benchmark-answer.json'), '{"summary":"Edited"}');
      return new EventEmitter();
    },
    killPty() {},
  };
  const result = await launchBenchmarkJob({ db, jobId: id, projectRoot: repo, executorDeps: {
    ptyHost, resolveAgyModel: async () => ({ ok: true, id: 'gemini-4-neon-low' }),
    captureRunUsage: (info) => captureBenchmarkRunUsage({ ...info, db, agyHome: home, recordUsage: recorder(db) }),
  } });
  assert.equal(result.ok, true, result.error);
  const [run] = listJobRuns(db, id);
  assert.equal(run.status, 'done', run.error);
  assert.equal(run.pricingAvailability.source, 'catalog');
  assert.equal(run.det.tokIn, 120);
  assert.equal(run.det.tokOut, 5);
  assert.equal(run.costStatus, 'available');
  assert.equal(run.det.imputedUSD, 20 * 3e-6 + 100 * 1.5e-7 + 5 * 1.5e-5);
  assert.equal(existsSync(launchLog), false);
});

test('#8678 Claude rows hold the whole input (uncached + cache writes + cache reads) and their working folder', async t => {
  const dir = tempDir(t, 'claude-8678-');
  const projects = join(dir, 'projects', 'D--Orbit--worktrees-benchmark-9-x');
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, 'sess-1.jsonl'), jsonl([{ type: 'assistant', uuid: 'u1', sessionId: 'sess-1',
    cwd: 'D:\\Orbit\\.worktrees\\benchmark-9-x', timestamp: '2026-12-04T03:00:00Z',
    message: { model: 'claude-opus-5-5', usage: { input_tokens: 3, cache_creation_input_tokens: 2_000, cache_read_input_tokens: 40_000, output_tokens: 250 } } }]));
  const rows = [];
  const tailer = createClaudeSubscriptionTailer({ rootDir: join(dir, 'projects'), cursorPath: join(dir, 'c.json'),
    uuidLedgerPath: join(dir, 'l.json'), maxFileAgeMs: 0, recordFn: (a) => rows.push(a) });
  // Overlapping callers wait on the same scan instead of returning early.
  await Promise.all([tailer.tick(), tailer.tick()]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].promptTokens, 42_003);
  assert.equal(rows[0].cacheReadInputTokens, 40_000);
  assert.equal(rows[0].metadata.subscription.cacheCreationInputTokens, 2_000);
  assert.equal(rows[0].cwd, 'D:\\Orbit\\.worktrees\\benchmark-9-x');
});

test('#8678 Codex rows carry the session working folder, also after a resumed scan', async t => {
  const dir = tempDir(t, 'codex-8678-');
  const day = join(dir, 'sessions', '2026', '12', '04');
  mkdirSync(day, { recursive: true });
  const file = join(day, 'rollout-a.jsonl');
  const meta = { type: 'session_meta', payload: { id: 'cx-1', cwd: 'D:\\Orbit\\.worktrees\\benchmark-9-y', model_provider: 'openai' } };
  const ctx = { type: 'turn_context', payload: { model: 'gpt-6.2-sol' } };
  const tok = (n) => ({ type: 'event_msg', timestamp: '2026-12-04T03:40:00Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: n, cached_input_tokens: 10, output_tokens: 5 } } } });
  writeFileSync(file, jsonl([meta, ctx, tok(100)]));
  const rows = [];
  const opts = { rootDir: join(dir, 'sessions'), cursorPath: join(dir, 'cur.json'), maxFileAgeMs: 0, recordFn: (a) => rows.push(a) };
  await createCodexSubscriptionTailer(opts).tick();
  writeFileSync(file, jsonl([meta, ctx, tok(100), tok(200)]));
  await createCodexSubscriptionTailer(opts).tick(); // fresh tailer resumes from the saved cursor
  assert.deepEqual(rows.map((r) => [r.promptTokens, r.cwd, r.sessionId]),
    [[100, meta.payload.cwd, 'cx-1'], [200, meta.payload.cwd, 'cx-1']]);
});

test('#8678 a row joins the run whose worktree holds its working folder, or whose session it is', t => {
  const db = usageDb(t);
  registerBenchmarkRunWorkspace(db, 41, 'D:\\Orbit\\.worktrees\\benchmark-9-agentic-0-t-0', 'claude');
  const inside = attributeBenchmarkUsageArgs(db, { sessionId: 's-a', cwd: 'd:/orbit/.worktrees/benchmark-9-agentic-0-t-0/src' });
  assert.equal(inside.benchmarkRunId, '41');
  // The session is now known, so a later row without a folder still joins.
  assert.equal(attributeBenchmarkUsageArgs(db, { sessionId: 's-a' }).benchmarkRunId, '41');
  // A sibling folder that only shares a prefix is not the run's.
  assert.equal(attributeBenchmarkUsageArgs(db, { cwd: 'D:\\Orbit\\.worktrees\\benchmark-9-agentic-0-t-01' }).benchmarkRunId, undefined);
  assert.equal(attributeBenchmarkUsageArgs(db, { cwd: 'D:\\Orbit' }).benchmarkRunId, undefined);
});

test('#8686 compares C: and D: worktree spellings by native real path for Grok and OpenCode', t => {
  const db = usageDb(t);
  const registered = 'C:\\Sivants Projects\\HereForIt\\.worktrees\\benchmark-159-agentic-2-task-1-0';
  const observed = 'D:\\HereForIt\\.worktrees\\benchmark-159-agentic-2-task-1-0';
  const canonical = observed.toLowerCase();
  const pathOptions = {
    platform: 'win32',
    resolvePath: (value) => value,
    realpath: (value) => {
      const normalized = String(value).replaceAll('/', '\\');
      if (normalized === registered || normalized === observed) return canonical;
      throw new Error('ENOENT');
    },
  };

  registerBenchmarkRunWorkspace(db, 8686, registered, 'grok', pathOptions);
  assert.equal(attributeBenchmarkUsageArgs(db, { cwd: observed }, { pathOptions }).benchmarkRunId, '8686');
  const home = tempDir(t, 'grok-8686-');
  mkdirSync(join(home, '.grok', 'sessions', encodeURIComponent(observed), 'grok-session-1'), { recursive: true });
  assert.deepEqual(grokSessionIdsForWorkspace(registered, { home, pathOptions }), ['grok-session-1']);
  assert.equal(attributeBenchmarkUsageArgs(db, { sessionId: 'grok-session-1' }).benchmarkRunId, undefined);
  registerBenchmarkRunSessions(db, 8686, grokSessionIdsForWorkspace(registered, { home, pathOptions }));
  assert.equal(attributeBenchmarkUsageArgs(db, { sessionId: 'grok-session-1' }).benchmarkRunId, '8686');

  const ocPath = join(home, 'opencode.db');
  const oc = new Database(ocPath);
  oc.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, model TEXT, tokens_input INTEGER, tokens_output INTEGER,
    tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER, time_updated INTEGER)`);
  oc.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    'ses-8686', observed.replaceAll('\\', '/'), '{"id":"deepseek-v4.1-flash","providerID":"opencode-go"}', 10, 2, 1, 3, 0, 1);
  oc.close();
  assert.equal(readOpenCodeSessionUsage(registered, { dbPath: ocPath, ...pathOptions }).length, 1);
});

test('#8678 capture reads a replay\'s private CODEX_HOME before cleanup, and Grok and OpenCode sessions by folder', async t => {
  const db = usageDb(t);
  const dir = tempDir(t, 'capture-8678-');
  const worktree = join(dir, 'benchmark-9-agentic-1-t-0');
  mkdirSync(worktree);
  registerBenchmarkRunWorkspace(db, 51, worktree, 'codex');
  const codexHome = join(dir, 'codex');
  mkdirSync(join(codexHome, 'sessions'), { recursive: true });
  writeFileSync(join(codexHome, 'sessions', 'rollout-z.jsonl'), jsonl([
    { type: 'session_meta', payload: { id: 'cx-9', cwd: worktree } }, { type: 'turn_context', payload: { model: 'gpt-6.2-astra' } },
    { type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 900, output_tokens: 90 } } } }]));
  const noTick = { codex: async () => true };
  const codex = await captureBenchmarkRunUsage({ db, runId: 51, runner: 'codex', worktreePath: worktree, codexHome, recordUsage: recorder(db), tickers: noTick });
  assert.equal(codex.sandboxRows, 1);
  assert.deepEqual(summarizeBenchmarkRunUsage(db, 51), { calls: 1, input: 900, output: 90, cacheRead: 0, imputedUSD: 0.01, callTypes: ['codex_subscription'] });

  // Grok logs carry a session id but no folder; its sessions folder maps them.
  const home = join(dir, 'home');
  mkdirSync(join(home, '.grok', 'sessions', encodeURIComponent(worktree), 'gk-1'), { recursive: true });
  db.prepare("INSERT INTO api_usage (model, call_type, session_id, prompt_tokens, completion_tokens) VALUES ('grok-5', 'grok_subscription', 'gk-1', 70, 7)").run();
  registerBenchmarkRunWorkspace(db, 52, worktree, 'grok');
  const grok = await captureBenchmarkRunUsage({ db, runId: 52, runner: 'grok', worktreePath: worktree, home, recordUsage: recorder(db), tickers: {} });
  assert.equal(grok.backfilled, 1);
  assert.equal(summarizeBenchmarkRunUsage(db, 52).input, 70);

  // OpenCode has no ingester: its session totals are read once.
  const ocPath = join(dir, 'opencode.db');
  const oc = new Database(ocPath);
  oc.exec(`CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT, model TEXT, tokens_input INTEGER, tokens_output INTEGER,
    tokens_reasoning INTEGER, tokens_cache_read INTEGER, tokens_cache_write INTEGER, time_updated INTEGER)`);
  oc.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('ses_1', worktree.replaceAll('\\', '/'),
    '{"id":"deepseek-v4.1-flash","providerID":"opencode-go"}', 1_000, 40, 60, 9_000, 0, 1796356043225);
  oc.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').run('ses_2', 'D:/elsewhere', 'm', 5, 5, 0, 0, 0, 1);
  oc.close();
  assert.equal(readOpenCodeSessionUsage(worktree, { dbPath: ocPath }).length, 1);
  registerBenchmarkRunWorkspace(db, 53, worktree, 'opencode');
  for (let i = 0; i < 2; i += 1) {
    await captureBenchmarkRunUsage({ db, runId: 53, runner: 'opencode', worktreePath: worktree, openCodeDbPath: ocPath, recordUsage: recorder(db), tickers: {} });
  }
  assert.deepEqual(summarizeBenchmarkRunUsage(db, 53), { calls: 1, input: 10_000, output: 100, cacheRead: 9_000, imputedUSD: 0.01, callTypes: ['opencode_subscription'] });
  const record = {};
  applyBenchmarkRunUsage(db, 53, record, { provider: 'opencode', model: 'opencode-go/deepseek-v4.1-flash' });
  assert.equal(record.costStatus, 'available');
  assert.equal(record.imputedUSD, 1000 * 1.5e-7 + 9000 * 3e-9 + 100 * 6e-7);
});

test('#8678 a finished agentic run reports the tokens of the subscription rows from its own worktree', async t => {
  const repo = tempDir(t, 'usage-8678-repo-');
  const git = (...args) => sanitizedGit(repo, args);
  git('init'); git('config', 'user.email', 'u@test.local'); git('config', 'user.name', 'U');
  writeFileSync(join(repo, 'a.txt'), 'a\n'); git('add', '.'); git('commit', '-m', 'seed');
  const db = usageDb(t);
  db.exec(`CREATE TABLE benchmark_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, job_type TEXT, status TEXT, model TEXT,
    dataset TEXT, worktree_path TEXT, results TEXT, prompt_id INTEGER, error TEXT, created_at TEXT, started_at TEXT, completed_at TEXT)`);
  const agentEnv = process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {};
  const { id } = createBenchmarkJobV2(db, { __internalAgenticTestPath: true, project: 'fixture', mode: 'agentic', prompt: 'Edit',
    goals: ['edit', 'add', 'finish'], runs_per_model: 1,
    configs: [{ agent: 'stub', model: 'stub', tier: 'none', command: process.execPath, agentArgs: ['-e', "require('fs').appendFileSync('a.txt','b\\n')"], agentEnv }] });
  const record = recorder(db);
  // An ingester tick during capture: a row from inside the worktree, one from elsewhere.
  const captureRunUsage = async ({ worktreePath }) => {
    record({ model: 'claude-opus-5-5', callType: 'claude_subscription', sessionId: 'cl-1', cwd: worktreePath, promptTokens: 42_003, completionTokens: 250, cacheReadInputTokens: 40_000 });
    record({ model: 'claude-opus-5-5', callType: 'claude_subscription', sessionId: 'cl-2', cwd: repo, promptTokens: 9, completionTokens: 9 });
  };
  const result = await launchBenchmarkJob({ db, jobId: id, projectRoot: repo, executorDeps: { __internalAgenticTestPath: true, captureRunUsage } });
  assert.equal(result.ok, true, result.error);
  const [run] = listJobRuns(db, id);
  assert.equal(run.det.tokIn, 42_003);
  assert.equal(run.det.tokOut, 250);
  assert.equal(run.det.imputedUSD, 0.01);
});
