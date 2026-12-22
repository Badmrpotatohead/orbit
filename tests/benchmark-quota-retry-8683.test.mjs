// #8683 — quota and setup failures are resumable. A usage-limit screen is
// quota_exhausted (not "an unrecognized terminal screen" stall), preflight
// fails a row whose quota Orbit already knows is used up, and setup/harness
// failures are retried inside the same job.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { git as sanitizedGit } from './helpers/git.mjs';

import { detectUsageLimitScreen, isRetryableSetupFailure, quotaBlockForRunner } from '../src/benchmark-quota.js';
import { applyUsageLimitOutcome, describeTerminalScreen } from '../src/benchmark-agentic-executor.js';
import { runAgenticPreflight } from '../src/benchmark-preflight.js';
import { createBenchmarkJobV2 } from '../src/benchmark-store.js';
import { listJobRuns } from '../src/benchmark-run-store.js';
import { launchBenchmarkJob } from '../src/benchmark-runner.js';

const Database = createRequire(import.meta.url)('better-sqlite3');
const scratch = resolve('.orbit/tmp');
mkdirSync(scratch, { recursive: true });

// The tail of job 152 run 1198's screen.
const job152Screen = [
  '● Ran (Select-String -Path src/modules/pipeline.js -Pattern "function _rpPatchPipelineContent") (ctrl+o to expand)',
  '',
  '⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h59m2s.',
  'Error ID: 2d961048-08c3-4e36-8ead-c1d951f37dd4-49',
  '> Auto mode: edits & safe commands auto-approved (shift+tab to cycle)',
  'Gemini 4 Neon (Medium) (idle) · in 116677 / out 9075 · wk 74.6%',
].join('\n');

test('#8683 the job 152 Gemini screen is a usage limit, and the run is quota_exhausted', () => {
  assert.deepEqual(detectUsageLimitScreen(job152Screen), {
    line: 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h59m2s.',
    resetsIn: '3h59m2s' });
  assert.equal(describeTerminalScreen(job152Screen), 'a usage-limit message');
  assert.equal(detectUsageLimitScreen("You've hit your usage limit · resets 4am")?.resetsIn, null);
  assert.equal(detectUsageLimitScreen('Esc to interrupt'), null);

  const record = { outcome: 'stalled_timeout' };
  assert.equal(applyUsageLimitOutcome(record, { answered: false, stalled: true, screenTail: job152Screen }, 'agy'), true);
  assert.equal(record.runReason, 'quota_exhausted');
  assert.equal(record.failureMode, 'api_error');
  assert.match(record.error, /Gemini \(agy\) subscription hit its usage limit .* resets in 3h59m2s\. Run this row again after the reset\./);
  assert.equal(applyUsageLimitOutcome({}, { answered: true, screenTail: job152Screen }, 'agy'), false);
});

test('#8683 the held quota blocks only a fresh window at 100%', () => {
  const quota = {
    claude: { status: 'ok', fiveHour: { usedPct: 100, resetsAt: 1796365140 }, sevenDay: { usedPct: 35 } },
    codex: { status: 'ok', fiveHour: null, weekly: null },
    antigravity: { status: 'ok', groups: { gemini: { weekly: { remainingPct: 95 }, fiveHour: { usedPct: 100, remainingPct: 0, resetsInText: 'Refreshes in 2h 24m' } } } },
    grok: { status: 'stale', weekly: { usedPct: 100 } },
  };
  assert.equal(quotaBlockForRunner('claude', quota).window, 'five-hour');
  assert.match(quotaBlockForRunner('agy', quota).message, /antigravity subscription's five-hour quota is used up \(Refreshes in 2h 24m\)/);
  assert.equal(quotaBlockForRunner('codex', quota), null);
  assert.equal(quotaBlockForRunner('grok', quota), null, 'a stale entry never blocks');
  assert.equal(quotaBlockForRunner('opencode', quota), null);
});

test('#8683 preflight fails a used-up row without opening its terminal', async () => {
  const turns = [];
  const report = await runAgenticPreflight({
    configs: [{ runner: 'claude', model: 'claude-opus-5-5' }, { runner: 'codex', model: 'gpt-6.2-sol' }],
    deps: { skipChildCheck: true, ptyHost: { resolveCommand: async (r) => r }, readCliVersion: async () => null,
      readQuota: () => ({ claude: { status: 'ok', fiveHour: { usedPct: 100 } } }),
      preflightTurn: async (config) => { turns.push(config.runner); return { turn: { answered: true } }; } },
  });
  assert.deepEqual(turns, ['codex']);
  assert.equal(report.rows[0].problems[0].code, 'quota_exhausted');
  assert.equal(report.rows[1].ok, true);
});

test('#8683 which failures are retried in the job', () => {
  assert.equal(isRetryableSetupFailure({ error: 'worktree creation failed: index.lock exists' }), true);
  assert.equal(isRetryableSetupFailure({ error: 'Could not resolve the benchmark worktree base commit' }), true);
  assert.equal(isRetryableSetupFailure({ error: 'Agent diff capture failed: timed out' }), true);
  assert.equal(isRetryableSetupFailure({ error: 'GROK_WORKSPACE_INVALID: not a workspace' }), true);
  const closed = 'The Claude agent closed its terminal without writing its answer file (exit code 1).';
  assert.equal(isRetryableSetupFailure({ error: closed, diff: '', diffBytes: 0 }), true);
  assert.equal(isRetryableSetupFailure({ error: closed, diff: '+work', diffBytes: 5 }), false, 'work done is graded, not rerun');
  assert.equal(isRetryableSetupFailure({ error: 'The agent finished, but the verification command failed.' }), false);
  assert.equal(isRetryableSetupFailure({ error: 'worktree creation failed', runReason: 'quota_exhausted' }), false);
});

test('#8683 a failed worktree creation is retried once in the same run row', async t => {
  const repo = mkdtempSync(join(scratch, 'retry-8683-'));
  t.after(() => rmSync(repo, { recursive: true, force: true, maxRetries: 3 }));
  const git = (...args) => sanitizedGit(repo, args);
  git('init'); git('config', 'user.email', 'r@test.local'); git('config', 'user.name', 'R');
  writeFileSync(join(repo, 'a.txt'), 'a\n'); git('add', '.'); git('commit', '-m', 'seed');
  const root = mkdtempSync(join(scratch, 'retry-8683-db-'));
  const db = new Database(join(root, 'fixture.sqlite'));
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  db.exec(`CREATE TABLE benchmark_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, job_type TEXT, status TEXT, model TEXT,
    dataset TEXT, worktree_path TEXT, results TEXT, prompt_id INTEGER, error TEXT, created_at TEXT, started_at TEXT, completed_at TEXT)`);
  const agentEnv = process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {};
  const { id } = createBenchmarkJobV2(db, { __internalAgenticTestPath: true, project: 'fixture', mode: 'agentic', prompt: 'Edit',
    goals: ['edit', 'add', 'finish'], runs_per_model: 1,
    configs: [{ agent: 'stub', model: 'stub', tier: 'none', command: process.execPath, agentArgs: ['-e', "require('fs').appendFileSync('a.txt','b\\n')"], agentEnv }] });
  const { createBenchmarkWorktree } = await import('../src/queue.js');
  let attempts = 0;
  const createWorktree = async (...args) => {
    attempts += 1;
    return attempts === 1 ? { ok: false, error: 'index.lock exists' } : createBenchmarkWorktree(...args);
  };
  const result = await launchBenchmarkJob({ db, jobId: id, projectRoot: repo,
    executorDeps: { __internalAgenticTestPath: true, createWorktree, setupRetryDelayMs: 0 } });
  assert.equal(result.ok, true, result.error);
  assert.equal(attempts, 2);
  const runs = listJobRuns(db, id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].status, 'done');
});
