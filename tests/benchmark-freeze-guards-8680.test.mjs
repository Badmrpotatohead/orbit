// #8680 — two measured sources of server-thread stalls during benchmark jobs.
// (1) A freeze capture during job 152 caught the event loop inside
// computeStaticHealth's spawnSync git calls; agentic runs now measure static
// health through the async Git runner. (2) Jobs 144/145/146 started all 9
// preflight terminals at once and froze; preflight now runs at most 3 rows
// at a time, the largest concurrency observed to pass.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { git as sanitizedGit } from './helpers/git.mjs';

import { computeStaticHealth, computeStaticHealthAsync } from '../src/benchmark-static.js';
import { PREFLIGHT_MAX_CONCURRENT_ROWS, runAgenticPreflight } from '../src/benchmark-preflight.js';
import { defaultRunGitAsync } from '../src/worktree-run-isolation.js';

const scratch = resolve('.orbit/tmp');
mkdirSync(scratch, { recursive: true });

test('#8680 async static health matches the synchronous measurement, through the given Git runner', async t => {
  const dir = mkdtempSync(join(scratch, 'static-8680-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const git = (...args) => sanitizedGit(dir, args);
  git('init'); git('config', 'user.email', 's@test.local'); git('config', 'user.name', 'S');
  writeFileSync(join(dir, 'a.js'), 'one\ntwo\n');
  writeFileSync(join(dir, 'package.json'), '{\n  "dependencies": {\n  }\n}\n');
  git('add', '.'); git('commit', '-m', 'seed');
  const base = String(git('rev-parse', 'HEAD')).trim();
  writeFileSync(join(dir, 'a.js'), 'one\nthree\nfour\n');
  writeFileSync(join(dir, 'new.js'), 'x\n');
  writeFileSync(join(dir, 'package.json'), '{\n  "dependencies": {\n    "left-pad": "1.0.0"\n  }\n}\n');

  const calls = [];
  const runGit = async (cwd, args, opts) => { calls.push(args.join(' ')); return defaultRunGitAsync(cwd, args, opts); };
  const opts = { promptFiles: ['a.js'], baseCommit: base };
  const asyncHealth = await computeStaticHealthAsync(dir, { ...opts, runGit });
  assert.deepEqual(asyncHealth, computeStaticHealth(dir, opts));
  assert.equal(asyncHealth.files_modified, 3);
  assert.equal(asyncHealth.new_dependencies, 1);
  assert.equal(asyncHealth.out_of_scope_files, 2);
  assert.deepEqual(calls, ['add -A', `diff --cached --numstat ${base}`, `diff --cached --unified=0 ${base} -- package.json`]);
  await assert.rejects(computeStaticHealthAsync(dir, opts), /requires runGit/);
});

test('#8680 preflight runs at most 3 rows at once and keeps row order', async () => {
  assert.equal(PREFLIGHT_MAX_CONCURRENT_ROWS, 3);
  const configs = Array.from({ length: 9 }, (_, i) => ({ runner: 'claude', model: `m-${i}` }));
  let active = 0;
  let peak = 0;
  const report = await runAgenticPreflight({ configs, deps: {
    skipChildCheck: true,
    ptyHost: { resolveCommand: async (runner) => runner },
    readCliVersion: async () => null,
    preflightTurn: async (config) => {
      active += 1; peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 20 + (Number(config.model.slice(2)) % 3) * 10));
      active -= 1;
      return { turn: { answered: true }, durationMs: 5 };
    },
  } });
  assert.equal(peak, 3);
  assert.equal(report.ok, true);
  assert.deepEqual(report.rows.map((row) => row.model), configs.map((c) => c.model));
});
