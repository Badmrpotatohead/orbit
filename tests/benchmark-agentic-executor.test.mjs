// ============================================================================
// #4471 — Internal agentic executor path tests. Stub agents ONLY (node -e);
// no real agent CLI is ever spawned. Real per-run git worktrees in temp repos.
// ============================================================================

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { git as sanitizedGit } from './helpers/git.mjs';

import {
  requireInternalAgenticAccess,
  normalizeAgenticOptions,
  normalizeAsciiQuotes,
  buildAgenticTaskPrompt,
  composeAgenticSpawnPrompt,
  AGENTIC_RUNNER_WRAPPER,
  buildAgenticSpawnPlan,
  agenticTerminalReason,
  createTranscriptCollector,
  extractAgenticTranscriptUsage,
  classifyAgenticOutcome,
  executeAgenticUnit,
  runAgenticBenchmarkJobInternal,
  runWithConcurrencyCap,
  getAgenticWorktreeDiff,
} from '../src/benchmark-agentic-executor.js';
import { createBenchmarkWorktree, cleanupBenchmarkWorktree } from '../src/queue.js';
import { defaultRunGitAsync } from '../src/worktree-run-isolation.js';
import { buildTaskPrompt } from '../src/benchmark-apply.js';
import { RUN_OUTCOMES, toSpecFailureMode, isPassingOutcome } from '../src/benchmark-schema.js';
import { createBenchmarkJobV2 } from '../src/benchmark-store.js';
import { createBenchmarkLifecycle } from '../src/routes/benchmark.js';
import { QUEUE_SESSION_ENV_DENYLIST } from '../src/agent-cli-spawn.js';
import {
  snapshotNonContaminationState,
  assertNonContamination,
} from '../src/benchmark-agentic-spawn-harness.js';

const NODE_BIN = process.execPath;
const cleanups = [];
test.after(() => { for (const fn of cleanups) { try { fn(); } catch { /* best effort */ } } });

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-agentic-exec-'));
  const git = (...args) => sanitizedGit(dir, args);
  git('init');
  git('config', 'user.email', 'agentic@test.local');
  git('config', 'user.name', 'Agentic Test');
  writeFileSync(join(dir, 'hello.txt'), 'line one\nline two\n', 'utf8');
  git('add', '.');
  git('commit', '-m', 'seed');
  cleanups.push(() => {
    try {
      const list = sanitizedGit(dir, ['worktree', 'list', '--porcelain']);
      for (const line of String(list || '').split('\n')) {
        const m = line.match(/^worktree (.+)$/);
        if (m && m[1].includes('.worktrees')) {
          sanitizedGit(dir, ['worktree', 'remove', m[1].trim(), '--force']);
        }
      }
    } catch { /* best effort */ }
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return dir;
}

function makeUnit({ command = NODE_BIN, agentArgs, verification = null, prompt = 'Append a third line to hello.txt.' } = {}) {
  return {
    jobId: 900 + Math.floor(Math.random() * 100000),
    modelIndex: 0,
    config: {
      label: 'stub', provider: 'stub', model: 'stub-model', runner: 'stub', command, agentArgs,
      agentEnv: process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {},
    },
    task: { id: 'task-1', prompt, verification, files: ['hello.txt'] },
    runIndex: 0,
  };
}

function baseDeps(projectRoot, agenticOverrides = {}) {
  return {
    __internalAgenticTestPath: true,
    projectRoot,
    norm: { verifyTimeoutMs: 30_000 },
    agentic: normalizeAgenticOptions({ cancel_poll_ms: 50, ...agenticOverrides }),
  };
}

test('benchmark git work stays off the event loop while slow worker-backed calls create, diff, and clean a worktree', async () => {
  const repo = makeRepo();
  const slowGit = async (cwd, args, options) => {
    await new Promise(resolve => setTimeout(resolve, 3_000));
    return defaultRunGitAsync(cwd, args, options);
  };
  let ticks = 0;
  const ticker = setInterval(() => { ticks += 1; }, 100);
  try {
    const created = await createBenchmarkWorktree(repo, 'slow-worker-git', { runGit: slowGit });
    assert.equal(created.ok, true, created.error);
    writeFileSync(join(created.path, 'hello.txt'), 'changed by slow runner test\n', 'utf8');
    const baseCommit = sanitizedGit(repo, ['rev-parse', 'HEAD']).trim();
    const diff = await getAgenticWorktreeDiff(created.path, baseCommit, { runGit: slowGit });
    assert.match(diff.diff, /changed by slow runner test/);
    const cleaned = await cleanupBenchmarkWorktree(repo, created.path, { runGit: slowGit });
    assert.equal(cleaned.ok, true, cleaned.error);
  } finally {
    clearInterval(ticker);
  }
  assert.ok(ticks >= 5, `expected at least five 100ms event-loop ticks during slow Git work, got ${ticks}`);
});

// ── Guard discipline ────────────────────────────────────────────────────────

test('agentic entry points are unreachable without the internal test flag', async () => {
  assert.throws(() => requireInternalAgenticAccess({}), /internal test flag/);
  assert.throws(() => requireInternalAgenticAccess({ __internalAgenticTestPath: 'true' }), /internal test flag/);
  await assert.rejects(executeAgenticUnit(makeUnit(), { projectRoot: 'x' }), /internal test flag/);
  await assert.rejects(runAgenticBenchmarkJobInternal(1, { db: {}, projectRoot: 'x' }), /internal test flag/);
});

test('createBenchmarkJobV2 accepts valid agentic rows and rejects malformed rows plainly', async () => {
  const { DatabaseSync } = await import('./helpers/sqlite.mjs');
  const raw = new DatabaseSync(':memory:');
  raw.exec(`
    CREATE TABLE benchmark_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL,
      job_type TEXT NOT NULL DEFAULT 'benchmark', status TEXT NOT NULL DEFAULT 'pending',
      model TEXT, dataset TEXT, worktree_path TEXT, results TEXT, prompt_id INTEGER,
      error TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, started_at DATETIME, completed_at DATETIME,
      config TEXT, runs TEXT, mode TEXT DEFAULT 'api', prompt TEXT, verification_cmd TEXT,
      configs TEXT, runs_per_model INTEGER, exec_mode TEXT, cap_usd REAL,
      cancel_requested INTEGER DEFAULT 0, goals TEXT, context_mode TEXT DEFAULT 'workspace',
      memtrace_condition TEXT DEFAULT 'unknown'
    );
  `);
  const db = { exec: (s) => raw.exec(s), prepare: (s) => raw.prepare(s) };
  const { id } = createBenchmarkJobV2(db, {
    project: 'p', prompt: 'do a thing', mode: 'agentic', contextMode: 'clean',
    configs: [{ label: 'Claude Code', agent: 'claude-code', model: 'claude-sonnet-4-6', tier: 'medium' }],
  });
  assert.equal(typeof id, 'number');
  const row = raw.prepare(`SELECT mode, configs, config, context_mode FROM benchmark_jobs WHERE id = ?`).get(id);
  assert.equal(row.mode, 'agentic');
  assert.equal(row.context_mode, 'clean');
  const configs = JSON.parse(row.configs);
  assert.equal(configs[0].agent, 'claude-code');
  assert.equal(configs[0].runner, 'claude');
  assert.equal(configs[0].tier, 'medium');
  assert.equal(configs[0].authMode, 'sub');
  const config = JSON.parse(row.config);
  assert.equal(config.mode, 'agentic');
  assert.equal(config.contextMode, 'clean');

  assert.throws(
    () => createBenchmarkJobV2(db, {
      project: 'p', prompt: 'do a thing', mode: 'agentic',
      configs: [{ agent: 'claude-code', model: 'claude-sonnet-4-6' }],
    }),
    /agentic config 1 needs a tier/,
  );
  assert.throws(
    () => createBenchmarkJobV2(db, {
      project: 'p', prompt: 'do a thing', mode: 'agentic',
      configs: [{ agent: 'aider', model: 'qwen2.5-coder:32b', tier: 'medium' }],
    }),
    /agentic config 1 uses unsupported agent 'aider'/,
  );
});

test('benchmark lifecycle accepts valid agentic create payload without real CLI spawn', async () => {
  const { DatabaseSync } = await import('./helpers/sqlite.mjs');
  const raw = new DatabaseSync(':memory:');
  raw.exec(`
    CREATE TABLE benchmark_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL,
      job_type TEXT NOT NULL DEFAULT 'benchmark', status TEXT NOT NULL DEFAULT 'pending',
      model TEXT, dataset TEXT, worktree_path TEXT, results TEXT, prompt_id INTEGER,
      error TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, started_at DATETIME, completed_at DATETIME,
      config TEXT, runs TEXT, mode TEXT DEFAULT 'api', prompt TEXT, verification_cmd TEXT,
      configs TEXT, runs_per_model INTEGER, exec_mode TEXT, cap_usd REAL,
      cancel_requested INTEGER DEFAULT 0, goals TEXT, context_mode TEXT DEFAULT 'workspace',
      memtrace_condition TEXT DEFAULT 'unknown'
    );
  `);
  const db = { exec: (s) => raw.exec(s), prepare: (s) => raw.prepare(s) };
  const launches = [];
  const lifecycle = createBenchmarkLifecycle({
    getDb: () => db,
    resolveProject: () => ({ project: { path: process.cwd() } }),
    launchBenchmarkJobFn: async (opts) => {
      launches.push(opts);
      return { ok: true, jobId: opts.jobId, results: {} };
    },
  });
  const res = await lifecycle.create({
    project: 'p',
    mode: 'agentic',
    prompt: 'do a thing',
    goals: ['change the file', 'run verification', 'keep scope tight'],
    contextMode: 'clean',
    configs: [{ label: 'Claude Code', agent: 'claude-code', model: 'claude-sonnet-4-6', tier: 'medium' }],
    runs_per_model: 1,
  });
  assert.equal(res.statusCode, 201);
  assert.equal(launches.length, 1, 'valid agentic payload routed to launcher');
  const row = raw.prepare(`SELECT mode, configs, context_mode FROM benchmark_jobs WHERE id = ?`).get(res.body.id);
  assert.equal(row.mode, 'agentic');
  assert.equal(row.context_mode, 'clean');
  assert.equal(JSON.parse(row.configs)[0].runner, 'claude');
});

// ── Prompt: byte-equivalence + quote normalization ──────────────────────────

test('agentic prompt is Phase-1 buildTaskPrompt byte-equivalent + quote normalization + wrapper', () => {
  const task = { id: 't', prompt: 'Fix the “smart” quotes in ‘main.js’ — keep the rest.' };
  const agentic = buildAgenticTaskPrompt(task);
  const suffix = `\n\n${AGENTIC_RUNNER_WRAPPER}`;
  assert.ok(agentic.endsWith(suffix), 'wrapper appended verbatim');
  const base = agentic.slice(0, -suffix.length);
  assert.equal(base, normalizeAsciiQuotes(buildTaskPrompt(task)), 'base is byte-equivalent modulo ASCII quotes');
  assert.ok(base.includes('Fix the "smart" quotes in \'main.js\''), 'curly quotes normalized to ASCII');
  assert.ok(!/[‘’“”]/.test(agentic), 'no typographic quotes remain');
});

test('context mode composition: clean is task-only, workspace delegates to queued composer', async () => {
  const task = { id: 't', prompt: 'Fix the parser.' };
  const clean = await composeAgenticSpawnPrompt({ task, contextMode: 'clean', projectRoot: 'C:\\repo', runner: 'codex' });
  assert.equal(clean, buildAgenticTaskPrompt(task));
  assert.ok(!clean.includes('[ORBIT SYSTEM'), 'clean payload has no Orbit preamble');
  assert.ok(!clean.includes('AGENTS.md'), 'clean payload has no rule pointer content');

  const workspace = await composeAgenticSpawnPrompt({
    task,
    contextMode: 'workspace',
    projectRoot: 'C:\\repo',
    projectSlug: 'orbit',
    runner: 'codex',
    workspaceComposer: ({ projectPath, prompt, projectSlug, runner }) =>
      `[ORBIT SYSTEM]\nACTIVE PROJECT: ${projectSlug} | PATH: ${projectPath}\nrunner=${runner}\n[END ORBIT SYSTEM]\n\n${prompt}`,
  });
  assert.ok(workspace.startsWith('[ORBIT SYSTEM]'), 'workspace payload uses queued-prompt composition');
  assert.ok(workspace.includes(buildAgenticTaskPrompt(task)), 'workspace payload wraps the same task prompt');
});

// ── Config: concurrency cap ─────────────────────────────────────────────────

test('agentic concurrency cap defaults to 2 and is config-overridable', () => {
  assert.equal(normalizeAgenticOptions({}).maxParallel, 2);
  assert.equal(normalizeAgenticOptions({ agentic_max_parallel: 4 }).maxParallel, 4);
  assert.equal(normalizeAgenticOptions({ agenticMaxParallel: 1 }).maxParallel, 1);
});

test('runWithConcurrencyCap never exceeds the cap and completes every item', async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const items = Array.from({ length: 7 }, (_, i) => i);
  const results = await runWithConcurrencyCap(items, 2, async (i) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setTimeout(r, 30));
    inFlight--;
    return i * 10;
  });
  assert.equal(maxInFlight, 2, `cap respected (saw ${maxInFlight})`);
  assert.deepEqual(results, [0, 10, 20, 30, 40, 50, 60]);
});

// ── Schema mapping: agentic enum values only ────────────────────────────────

test('agentic outcomes map onto the schema enum values only', () => {
  assert.equal(RUN_OUTCOMES.TOOL_LOOP_EXHAUSTION, 'tool_loop_exhaustion');
  assert.equal(RUN_OUTCOMES.COMPLETION_WITH_RETRIES, 'completion_with_retries');
  assert.equal(toSpecFailureMode(RUN_OUTCOMES.TOOL_LOOP_EXHAUSTION), 'stalled_timeout');
  assert.equal(toSpecFailureMode(RUN_OUTCOMES.COMPLETION_WITH_RETRIES), 'clean_completion');
  assert.equal(isPassingOutcome(RUN_OUTCOMES.COMPLETION_WITH_RETRIES), true);
  assert.equal(isPassingOutcome(RUN_OUTCOMES.TOOL_LOOP_EXHAUSTION), false);
  // No API-only state is ever produced by the agentic classifier.
  const classes = [
    classifyAgenticOutcome({ spawnError: { code: 'ENOENT' } }),
    classifyAgenticOutcome({ cancelled: true }),
    classifyAgenticOutcome({ timedOut: true }),
    classifyAgenticOutcome({ toolLoopExhausted: true, exitCode: 1 }),
    classifyAgenticOutcome({ authMissing: true, exitCode: 1 }),
    classifyAgenticOutcome({ exitCode: 3 }),
    classifyAgenticOutcome({ exitCode: 0, hasVerifyCmd: false }),
    classifyAgenticOutcome({ exitCode: 0, hasVerifyCmd: true, verification: { ran: true, passed: true } }),
    classifyAgenticOutcome({ exitCode: 0, hasVerifyCmd: true, verification: { ran: true, passed: false } }),
  ];
  for (const c of classes) {
    assert.ok(Object.values(RUN_OUTCOMES).includes(c.outcome), `schema enum only: ${c.outcome}`);
    assert.notEqual(c.outcome, RUN_OUTCOMES.API_ERROR, 'api_error never produced by agentic path');
  }
});

// ── Transcript collector caps ───────────────────────────────────────────────

test('transcript capture is capped by events with truncation metadata', () => {
  const collector = createTranscriptCollector({ maxBytes: 1024 * 1024, maxEvents: 5 });
  for (let i = 0; i < 20; i++) {
    collector.ingest(`${JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: `chunk ${i}` }] } })}\n`);
  }
  const t = collector.finish();
  assert.equal(t.events.length, 5);
  assert.equal(t.eventCount, 5);
  assert.equal(t.transcriptTruncated, true);
  assert.equal(t.droppedEvents, 15);
  assert.ok(t.transcriptBytes > 0, 'total observed bytes counted');
});

test('transcript capture is capped by bytes and never stores unbounded stdout', () => {
  const collector = createTranscriptCollector({ maxBytes: 200, maxEvents: 1000 });
  for (let i = 0; i < 50; i++) {
    collector.ingest(`${JSON.stringify({ type: 'system', payload: 'x'.repeat(60) })}\n`);
  }
  collector.ingest('this line is not json and is counted but never stored\n');
  const t = collector.finish();
  assert.ok(t.events.length <= 3, `stored events bounded by bytes (got ${t.events.length})`);
  assert.equal(t.transcriptTruncated, true);
  assert.ok(t.transcriptBytes > 200 * 10, 'total bytes reflect the full stream');
});

test('agentic transcript usage extracts subscription token metadata without cost', () => {
  const usage = extractAgenticTranscriptUsage([
    { type: 'assistant', message: { usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 3 } } },
    { type: 'token_count', info: { last_token_usage: { input_tokens: 7, output_tokens: 2, cached_input_tokens: 1 } } },
  ]);
  assert.deepEqual(usage, { input: 107, output: 42, cacheRead: 4 });
});

// ── Terminal reasons — plain English for every failure class ────────────────

test('every agentic failure class has a plain-English terminal reason', () => {
  assert.match(agenticTerminalReason('timeout', { timeoutMs: 900_000 }), /15-minute time limit/);
  assert.match(agenticTerminalReason('killed'), /cancelled.*stopped/);
  assert.match(agenticTerminalReason('runner_missing', { runner: 'codex' }), /codex CLI could not be found/);
  assert.match(agenticTerminalReason('auth_missing', { runner: 'claude' }), /claude CLI is not signed in/);
  assert.match(agenticTerminalReason('nonzero_exit', { exitCode: 3 }), /exited with code 3/);
  assert.match(agenticTerminalReason('tool_loop_exhaustion'), /maximum tool-call turns/);
  for (const reason of [
    agenticTerminalReason('timeout', {}), agenticTerminalReason('killed'),
    agenticTerminalReason('runner_missing', {}), agenticTerminalReason('auth_missing', {}),
    agenticTerminalReason('nonzero_exit', {}), agenticTerminalReason('tool_loop_exhaustion'),
  ]) {
    assert.ok(!/error:|\bE[A-Z]{4,}\b|exception|stack trace/.test(reason), `no API-mode generic error copy: ${reason}`);
  }
});

// ── End-to-end unit runs with a real stub agent ─────────────────────────────

const editStubArgs = (captureEnvPath = null) => ['-e', [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "fs.appendFileSync(path.join(process.cwd(), 'hello.txt'), 'line three added by stub\\n', 'utf8');",
  "process.stdout.write(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'edited hello.txt' }] } }) + '\\n');",
  "process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success' }) + '\\n');",
  captureEnvPath
    ? `fs.writeFileSync(${JSON.stringify(captureEnvPath)}, JSON.stringify({ env: process.env, cwd: process.cwd() }), 'utf8');`
    : '',
  'process.exit(0);',
].join('')];

test('clean stub run: diff from tree, verification runs, transcript bounded, worktree cleaned, non-contamination holds', async () => {
  const repo = makeRepo();
  const side = mkdtempSync(join(tmpdir(), 'orbit-agentic-side-'));
  cleanups.push(() => rmSync(side, { recursive: true, force: true }));
  const capturePath = join(side, 'env-capture.json');
  const completionLogPath = join(side, 'COMPLETION_LOG.md');
  const completionArchivePath = join(side, 'COMPLETION_LOG.archive.md');
  writeFileSync(completionLogPath, 'log bytes', 'utf8');
  writeFileSync(completionArchivePath, 'archive bytes', 'utf8');
  const snapshotArgs = { getQueueRowCount: () => 42, completionLogPath, completionArchivePath };
  const before = snapshotNonContaminationState(snapshotArgs);

  const unit = makeUnit({ agentArgs: editStubArgs(capturePath), verification: 'node -e "process.exit(0)"' });
  unit.config.agentEnv = {
    ELECTRON_RUN_AS_NODE: '1',
    ORBIT_MANAGED: 'true', ORBIT_SESSION_ID: 's1', ORBIT_QUEUE_ROW_ID: 'q9',
  };
  const record = await executeAgenticUnit(unit, baseDeps(repo));

  assert.equal(record.outcome, RUN_OUTCOMES.CLEAN_COMPLETION, `clean_completion (got ${record.outcome}: ${record.error || ''})`);
  assert.equal(record.failureMode, 'clean_completion');
  assert.equal(record.terminalReason, null);
  assert.match(record.diff, /line three added by stub/, 'diff captured from the tree');
  assert.ok(record.diffBytes > 0);
  assert.equal(record.verification.ran, true);
  assert.equal(record.verification.passed, true);
  assert.ok(record.staticHealth.lines_added >= 1, 'static health measured');
  assert.equal(record.transcript.transcriptTruncated, false);
  assert.ok(record.transcript.eventCount >= 2, 'normalized events captured');
  assert.ok(record.transcript.transcriptBytes > 0);
  assert.ok(!existsSync(record.worktreePath), 'worktree cleaned after capture');
  assert.ok(!readFileSync(join(repo, 'hello.txt'), 'utf8').includes('line three'), 'main tree untouched');

  const captured = JSON.parse(readFileSync(capturePath, 'utf8'));
  const after = snapshotNonContaminationState(snapshotArgs);
  assertNonContamination({
    before,
    after,
    allowedQueueRowDelta: 0,
    childOutput: JSON.stringify(record.transcript.events),
    childEnv: captured.env,
    expectedCwd: record.worktreePath,
    actualCwd: captured.cwd,
    denylist: QUEUE_SESSION_ENV_DENYLIST,
  });
});

test('agent commits inside the worktree: results still come from the tree diff', async () => {
  const repo = makeRepo();
  const commitStub = ['-e', [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const { execSync } = require('node:child_process');",
    "fs.writeFileSync(path.join(process.cwd(), 'brand-new.txt'), 'created by agent\\n', 'utf8');",
    "execSync('git add -A', { cwd: process.cwd() });",
    "execSync('git -c user.email=a@b -c user.name=agent commit -m \"agent commit\"', { cwd: process.cwd() });",
    'process.exit(0);',
  ].join('')];
  const unit = makeUnit({ agentArgs: commitStub, verification: null });
  const record = await executeAgenticUnit(unit, baseDeps(repo));
  assert.equal(record.outcome, RUN_OUTCOMES.CLEAN_COMPLETION_NO_VERIFY, `no-verify success (got ${record.outcome}: ${record.error || ''})`);
  assert.match(record.diff, /brand-new\.txt/, 'committed work captured via tree diff against base');
  assert.match(record.diff, /created by agent/);
  assert.ok(!existsSync(record.worktreePath), 'worktree (and its commits) discarded');
});

test('timeout: hard kill, stalled_timeout, capture before cleanup', async () => {
  const repo = makeRepo();
  const sleepStub = ['-e', [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "fs.appendFileSync(path.join(process.cwd(), 'hello.txt'), 'partial work\\n', 'utf8');",
    'setTimeout(() => {}, 60000);',
  ].join('')];
  const unit = makeUnit({ agentArgs: sleepStub, verification: 'node -e "process.exit(0)"' });
  const t0 = Date.now();
  const record = await executeAgenticUnit(unit, baseDeps(repo, { agentic_timeout_ms: 500 }));
  assert.ok(Date.now() - t0 < 30_000, 'hard kill fired (did not wait out the 60s stub)');
  assert.equal(record.outcome, RUN_OUTCOMES.STALLED_TIMEOUT);
  assert.equal(record.failureMode, 'stalled_timeout');
  assert.match(record.terminalReason, /time limit/);
  assert.equal(record.agent.timedOut, true);
  assert.match(record.diff, /partial work/, 'partial diff captured on the failure path');
  assert.ok(record.verification, 'verification output captured on the failure path');
  assert.ok(record.staticHealth, 'static health captured on the failure path');
  assert.ok(!existsSync(record.worktreePath), 'worktree cleaned after capture');
});

test('cancellation: child killed, worktree cleaned, abandoned', async () => {
  const repo = makeRepo();
  const sleepStub = ['-e', 'setTimeout(() => {}, 60000);'];
  const unit = makeUnit({ agentArgs: sleepStub, verification: 'node -e "process.exit(0)"' });
  let cancelled = false;
  setTimeout(() => { cancelled = true; }, 150);
  const t0 = Date.now();
  const record = await executeAgenticUnit(unit, {
    ...baseDeps(repo, { agentic_timeout_ms: 60_000 }),
    isCancelled: () => cancelled,
  });
  assert.ok(Date.now() - t0 < 30_000, 'cancellation killed the child promptly');
  assert.equal(record.outcome, RUN_OUTCOMES.ABANDONED);
  assert.equal(record.failureMode, 'abandoned');
  assert.equal(record.agent.cancelled, true);
  assert.match(record.terminalReason, /cancelled/);
  assert.ok(!existsSync(record.worktreePath), 'no orphaned worktree after cancellation');
});

test('nonzero exit: hard_crash with plain-English reason, artifacts kept', async () => {
  const repo = makeRepo();
  const crashStub = ['-e', [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "fs.appendFileSync(path.join(process.cwd(), 'hello.txt'), 'work before crash\\n', 'utf8');",
    'process.exit(3);',
  ].join('')];
  const unit = makeUnit({ agentArgs: crashStub, verification: 'node -e "process.exit(0)"' });
  const record = await executeAgenticUnit(unit, baseDeps(repo));
  assert.equal(record.outcome, RUN_OUTCOMES.HARD_CRASH);
  assert.equal(record.failureMode, 'hard_crash');
  assert.match(record.terminalReason, /exited with code 3/);
  assert.match(record.diff, /work before crash/, 'diff not lost on the failure path');
  assert.ok(!existsSync(record.worktreePath));
});

test('tool_loop_exhaustion detected from the transcript', async () => {
  const repo = makeRepo();
  const loopStub = ['-e', [
    "process.stdout.write(JSON.stringify({ type: 'result', subtype: 'error_max_turns' }) + '\\n');",
    'process.exit(1);',
  ].join('')];
  const unit = makeUnit({ agentArgs: loopStub, verification: 'node -e "process.exit(0)"' });
  const record = await executeAgenticUnit(unit, baseDeps(repo));
  assert.equal(record.outcome, RUN_OUTCOMES.TOOL_LOOP_EXHAUSTION, 'transcript signal wins over nonzero exit');
  assert.equal(record.failureMode, 'stalled_timeout', 'spec collapse of tool_loop_exhaustion');
  assert.match(record.terminalReason, /maximum tool-call turns/);
  assert.ok(!existsSync(record.worktreePath));
});

test('runner missing: harness_failure with plain-English reason, worktree cleaned', async () => {
  const repo = makeRepo();
  const unit = makeUnit({ command: join(tmpdir(), 'definitely-not-a-real-agent-cli-4471.exe'), agentArgs: [] });
  const record = await executeAgenticUnit(unit, baseDeps(repo));
  assert.equal(record.outcome, RUN_OUTCOMES.HARNESS_FAILURE);
  assert.equal(record.failureMode, 'hard_crash');
  assert.match(record.terminalReason, /could not be found/);
  assert.ok(!existsSync(record.worktreePath));
});

test('auth missing: detected from stderr, plain-English reason', async () => {
  const repo = makeRepo();
  const authStub = ['-e', [
    "process.stderr.write('Error: not logged in. Please run codex login first.\\n');",
    'process.exit(1);',
  ].join('')];
  const unit = makeUnit({ agentArgs: authStub });
  const record = await executeAgenticUnit(unit, baseDeps(repo));
  assert.equal(record.outcome, RUN_OUTCOMES.HARNESS_FAILURE);
  assert.match(record.terminalReason, /not signed in/);
  assert.ok(!existsSync(record.worktreePath));
});

// ── Spawn plan sanity ───────────────────────────────────────────────────────

test('spawn plans: codex positional prompt, claude argv delivery, stub requires command', () => {
  const codex = buildAgenticSpawnPlan({ runner: 'codex', model: 'gpt-5.5', effort: 'high' }, { worktreePath: 'C:\\wt', prompt: 'do it' });
  assert.equal(codex.args.at(-1), 'do it');
  assert.equal(codex.promptDelivery, 'none');
  const claude = buildAgenticSpawnPlan({ runner: 'claude', model: 'claude-sonnet-4-6' }, { worktreePath: 'C:\\wt', prompt: 'do it' });
  assert.equal(claude.promptDelivery, 'argv');
  assert.ok(claude.args.includes('--dangerously-skip-permissions'));
  assert.throws(() => buildAgenticSpawnPlan({ runner: 'stub' }, { worktreePath: 'C:\\wt', prompt: 'p' }), /requires an explicit command/);
  assert.throws(() => buildAgenticSpawnPlan({ runner: 'aider' }, { worktreePath: 'C:\\wt', prompt: 'p' }), /Unknown agentic runner/);
});

test('#8632 code task on a subscription login: terminal turn, answer file is the done signal, diff excludes it', async () => {
  const repo = makeRepo();
  let launched;
  const ptyHost = {
    async spawnPty(options) {
      launched = options;
      const { EventEmitter } = await import('node:events');
      const child = new EventEmitter();
      child.pid = 7;
      child._ptyScrollback = () => '';
      child._ptyChild = { write() {} };
      setTimeout(() => {
        writeFileSync(join(options.cwd, 'hello.txt'), 'line one\nline two\nline three from the terminal\n', 'utf8');
        writeFileSync(join(options.cwd, '.orbit', 'tmp', 'benchmark-answer.json'), JSON.stringify({ done: true, summary: 'added a line' }));
      }, 20);
      return child;
    },
    killPty(child) { child.emit('exit', 0); },
    resolveCommand: async (runner) => `/opt/bin/${runner}`,
  };
  const unit = makeUnit({ verification: 'node -e "process.exit(0)"' });
  unit.config = { ...unit.config, runner: 'codex', label: 'codex', provider: 'openai', command: 'codex', authMode: 'sub' };
  const record = await executeAgenticUnit(unit, { ...baseDeps(repo), contextMode: 'clean', ptyHost, ptyPollMs: 10,
    spawnImpl: () => assert.fail('a subscription run must never spawn headless') });
  assert.equal(record.outcome, RUN_OUTCOMES.CLEAN_COMPLETION, `${record.outcome}: ${record.error || ''}`);
  assert.equal(record.agentRoute, 'pty');
  assert.equal(record.agent.route, 'pty');
  assert.equal(record.agent.answered, true);
  assert.equal(record.agent.answerSummary, 'added a line');
  assert.equal(launched.command, '/opt/bin/codex');
  assert.equal(launched.args.includes('exec'), false);
  assert.match(launched.args.at(-1), /benchmark-prompt\.md/);
  assert.match(record.diff, /line three from the terminal/);
  assert.doesNotMatch(record.diff, /benchmark-answer|benchmark-prompt/);
});

test('#8632 code task: a terminal that closes without the answer file fails plainly', async () => {
  const repo = makeRepo();
  const ptyHost = {
    async spawnPty() {
      const { EventEmitter } = await import('node:events');
      const child = new EventEmitter();
      child._ptyScrollback = () => 'run_command node -v password=private-fixture 0x800700e8';
      setTimeout(() => child.emit('exit', 0), 10);
      return child;
    },
    killPty() {},
  };
  const unit = makeUnit();
  unit.config = { ...unit.config, runner: 'claude', label: 'claude', provider: 'anthropic', command: 'claude', authMode: 'sub' };
  const record = await executeAgenticUnit(unit, { ...baseDeps(repo), contextMode: 'clean', ptyHost, ptyPollMs: 5 });
  assert.equal(record.outcome, RUN_OUTCOMES.HARD_CRASH);
  assert.match(record.terminalReason, /closed its terminal without writing its answer file .*exit code 0/);
  assert.equal(record.artifacts[0].exitCode, 0);
  assert.deepEqual(record.artifacts[0].transcript, ['run_command', 'node -v', '0x800700e8']);
  assert.doesNotMatch(JSON.stringify(record.artifacts), /private-fixture/);
});
