import test from 'node:test';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, symlinkSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from '../src/managed-child-process.js';
import { git, sanitizeGitEnv } from './helpers/git.mjs';
import { executeAgenticUnit, normalizeAgenticOptions, buildAgenticSpawnPlan, buildAgenticTaskPrompt } from '../src/benchmark-agentic-executor.js';
import { normalizeConfig } from '../src/benchmark-executor.js';
import { normalizeReplay, importSavedReplays, installHiddenTests, prepareReplaySandbox, replayFromCommit } from '../src/benchmark-replay.js';
import { createBenchmarkWorktree, cleanupBenchmarkWorktree } from '../src/queue.js';
import { DatabaseSync } from './helpers/sqlite.mjs';
import { createBenchmarkLifecycle } from '../src/routes/benchmark.js';
import { createBenchmarkJobV2, getBenchmarkJob } from '../src/benchmark-store.js';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'orbit-replay-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  git(root, ['init']);
  git(root, ['config', 'user.email', 'replay@test.local']);
  git(root, ['config', 'user.name', 'Replay']);
  mkdirSync(join(root, 'tests'));
  writeFileSync(join(root, 'answer.txt'), 'broken\n');
  writeFileSync(join(root, 'tests', 'old.test.mjs'), 'BASE TEST\n');
  git(root, ['add', '.']); git(root, ['commit', '-m', 'base']);
  const base = git(root, ['rev-parse', 'HEAD']).trim();
  writeFileSync(join(root, 'answer.txt'), 'fixed\n');
  writeFileSync(join(root, 'tests', 'hidden.test.mjs'), 'ORACLE NEW\n');
  writeFileSync(join(root, 'tests', 'old.test.mjs'), 'ORACLE MODIFIED\n');
  git(root, ['add', '.']); git(root, ['commit', '-m', 'fix']);
  const fix = git(root, ['rev-parse', 'HEAD']).trim();
  return { root, base, fix };
}

test('real replay starts at base, hides fix tests until exit, captures committed work before oracle installation', async t => {
  const { root, base, fix } = fixture(t);
  const replay = normalizeReplay({ base_commit: base, fix_commit: fix,
    hidden_tests: ['tests/hidden.test.mjs', 'tests/old.test.mjs'], verify_command: 'oracle-verify' });
  const original = 'Repair “answer.txt”.';
  const code = `const fs=require('fs'), cp=require('child_process');
    if(fs.readFileSync('answer.txt','utf8').trim()!=='broken') throw Error('wrong base');
    if(fs.existsSync('tests/hidden.test.mjs')) throw Error('oracle visible');
    if(fs.readFileSync('tests/old.test.mjs','utf8').trim()!=='BASE TEST') throw Error('modified oracle visible');
    if(!process.argv.at(-1).endsWith(${JSON.stringify(original)})) throw Error('original prompt changed');
    fs.writeFileSync('answer.txt','agent fixed\\n');
    cp.execFileSync('git',['add','answer.txt']); cp.execFileSync('git',['commit','-m','agent local commit']);`;
  let verified = false;
  const record = await executeAgenticUnit({ jobId: 'test-replay', modelIndex: 0, runIndex: 0,
    config: { runner: 'stub', model: 'stub', provider: 'stub', command: process.execPath, agentArgs: ['-e', code],
      agentEnv: process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {} },
    task: { id: 'oracle', ...replay, prompt: original, verification: replay.verify_command },
  }, { __internalAgenticTestPath: true, projectRoot: root, norm: { verifyTimeoutMs: 10000 },
    agentic: normalizeAgenticOptions({}),
    runVerification: async (worktree, command, opts) => {
      assert.equal(command, 'oracle-verify');
      assert.equal(readFileSync(join(worktree, 'tests/hidden.test.mjs'), 'utf8'), 'ORACLE NEW\n');
      assert.equal(readFileSync(join(worktree, 'tests/old.test.mjs'), 'utf8'), 'ORACLE MODIFIED\n');
      assert.ok(opts.env.NODE_OPTIONS.includes('resolve-fallback.mjs'));
      verified = true;
      return { ran: true, passed: true, exitCode: 0, timedOut: false, durationMs: 1 };
    },
  });
  assert.equal(record.agent.exitCode, 0, record.agent.stderrPreview);
  assert.equal(verified, true);
  assert.equal(record.baseCommit, base);
  assert.match(record.diff, /agent fixed/);
  assert.match(record.diff, /-broken/);
  assert.match(record.diff, /\n$/);
  assert.doesNotMatch(record.diff, /ORACLE|hidden\.test/);
  assert.equal(record.verification.passed, true);
  assert.equal(record.staticHealth.files_modified, 1);
  assert.equal(existsSync(record.worktreePath), false);
  assert.equal(git(root, ['rev-parse', 'HEAD']).trim(), fix);
});

test('subscription coding runners complete isolated replays and verify against hidden tests', async t => {
  const { root, base, fix } = fixture(t);
  for (const runner of ['agy', 'grok', 'opencode']) {
    const model = { agy: 'gemini-4-carbon', grok: 'grok-4.7', opencode: 'opencode-go/deepseek-v4.1-flash' }[runner];
    const task = { id: 'edit', prompt: 'Fix answer.txt', base_commit: base, fix_commit: fix,
      hidden_tests: ['tests/hidden.test.mjs'], verification: 'fixture-verify' };
    const record = await executeAgenticUnit({ jobId: 'replay-plan', modelIndex: 0, runIndex: 0, task,
      config: { runner, model, effort: 'high', authMode: 'sub' } }, {
      __internalAgenticTestPath: true, projectRoot: root, norm: {}, ptyPollMs: 10,
      ensureGrokTrust: async (project, cwd) => { assert.equal(project, root); assert.notEqual(cwd, root); },
      resolveAgyModel: async input => {
        assert.deepEqual(input, { model, effort: 'high' });
        return { ok: true, id: 'gemini-4-carbon-high' };
      },
      ptyHost: {
        async spawnPty({ cwd, args, env }) {
          assert.equal(env.GIT_ALLOW_PROTOCOL, '');
          assert.ok(args.includes(runner === 'agy' ? 'gemini-4-carbon-high' : model));
          if (runner === 'opencode') assert.equal(JSON.parse(env.OPENCODE_PERMISSION).edit, 'allow');
          assert.equal(existsSync(join(cwd, task.hidden_tests[0])), false);
          assert.match(readFileSync(join(cwd, '.orbit/tmp/benchmark-prompt.md'), 'utf8'), /^Sandbox replay:/);
          writeFileSync(join(cwd, 'answer.txt'), 'fixed by ' + runner);
          writeFileSync(join(cwd, '.orbit/tmp/benchmark-answer.json'), '{"done":true,"summary":"fixed"}');
          const child = new EventEmitter();
          child._ptyChild = { write() {} };
          return child;
        },
        killPty(child) { child.emit('exit', 0); },
      },
      runVerification: async (cwd, command) => {
        assert.equal(command, 'fixture-verify');
        assert.equal(readFileSync(join(cwd, task.hidden_tests[0]), 'utf8'), 'ORACLE NEW\n');
        return { ran: true, passed: true, exitCode: 0 };
      },
    });
    assert.equal(record.agent?.answered, true, record.agent?.spawnError || record.error);
    assert.match(record.diff, new RegExp('fixed by ' + runner));
    assert.doesNotMatch(record.diff, /benchmark-answer|benchmark-prompt|hidden.test/);
    assert.equal(record.staticHealth.files_modified, 1);
    assert.equal(record.verification.passed, true);
    assert.equal(existsSync(record.worktreePath), false);
  }
});

test('sandbox denies deploy commands and all push transports; Claude and Codex launch without integrations', async t => {
  const { root } = fixture(t);
  mkdirSync(join(root, '.codex'));
  writeFileSync(join(root, '.codex/config.toml'), '[mcp_servers.unexpected]\ncommand = "should-never-run"\n');
  const sandbox = await prepareReplaySandbox({ runner: 'codex', worktreePath: root });
  t.after(() => sandbox.cleanup());
  const env = sanitizeGitEnv(process.env, sandbox.env);
  for (const command of ['railway', 'vercel', 'gh', 'netlify']) {
    const result = process.platform === 'win32'
      ? spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', `${command} --version`], { env, encoding: 'utf8' })
      : spawnSync(command, ['--version'], { env, encoding: 'utf8' });
    assert.notEqual(result.status, 0, `${command}: ${result.stderr}`);
    assert.match(result.stderr, /disabled/);
  }
  const push = spawnSync('git', ['push', join(root, 'forbidden'), 'HEAD'], { cwd: root, env, encoding: 'utf8' });
  assert.notEqual(push.status, 0);
  assert.match(push.stderr, /transport.*not allowed/);
  const claude = buildAgenticSpawnPlan({ runner: 'claude' }, { worktreePath: root, prompt: 'task', replaySandbox: sandbox });
  assert.ok(claude.args.includes('--strict-mcp-config'));
  assert.equal(claude.args[claude.args.indexOf('--setting-sources') + 1], 'project,local');
  const entry = join(root, 'codex.js'); writeFileSync(entry, '');
  const codex = buildAgenticSpawnPlan({ runner: 'codex', command: entry }, { worktreePath: root, prompt: 'task', replaySandbox: sandbox });
  assert.equal(codex.command, process.versions.electron ? 'node' : process.execPath);
  assert.equal(codex.args[0], entry);
  for (const value of ['mcp_servers={}', 'features.apps=false', 'features.plugins=false', '--ignore-user-config', '--ignore-rules']) assert.ok(codex.args.includes(value));
  assert.ok(codex.args.includes('mcp_servers."unexpected".enabled=false'));
});

test('saved replay import preserves all 11 tasks and reviews and rewrites hook paths', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-replay-import-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const tasks = await importSavedReplays({ storageDir: dir });
  assert.equal(tasks.length, 11);
  for (const task of tasks) {
    assert.match(task.notes, /#7955 and #8027 tests pin names/);
    assert.ok(task.prompt_text);
    assert.deepEqual(task.hidden_tests, task.tests_added_by_fix.map(test => test.path));
    if (task.verify_env.NODE_OPTIONS) {
      assert.doesNotMatch(task.verify_env.NODE_OPTIONS, /scratchpad/);
      assert.match(task.verify_env.NODE_OPTIONS, /benchmark|replay-import/);
    }
  }
  assert.ok(JSON.parse(readFileSync(join(dir, 'coding/review.json'), 'utf8')).some(review => review.task === 'blc-1049'));
  assert.ok(existsSync(join(dir, 'coding/support/resolve-fallback-hooks.mjs')));
});

test('picker derives parent and test changes; normalization retains replay metadata and original task text', async t => {
  const { root, base, fix } = fixture(t);
  const replay = await replayFromCommit({ projectRoot: root, project: 'fixture', promptNumber: '1', prompt: 'Original task', fixCommit: fix });
  assert.equal(replay.base_commit, base);
  assert.deepEqual(replay.hidden_tests, ['tests/hidden.test.mjs', 'tests/old.test.mjs']);
  assert.match(replay.verify_command, /^node --test/);
  const norm = normalizeConfig({ ...replay, prompt: replay.prompt_text, mode: 'agentic', configs: [] });
  assert.equal(norm.tasks[0].base_commit, base);
  assert.equal(norm.tasks[0].verification, replay.verify_command);
  assert.ok(buildAgenticTaskPrompt(norm.tasks[0]).endsWith('Original task'));
  assert.doesNotMatch(buildAgenticTaskPrompt(norm.tasks[0]), /hidden\.test|verification command/);
  assert.throws(() => normalizeReplay({ base_commit: base, fix_commit: fix, hidden_tests: ['../tests/evil.mjs'], verify_command: 'x' }), /relative/);
  const invalid = await createBenchmarkWorktree(root, 'invalid', { baseCommit: '--force' });
  assert.equal(invalid.ok, false);
  const wt = await createBenchmarkWorktree(root, 'base', { baseCommit: base });
  assert.equal(wt.ok, true, wt.error);
  try { assert.equal(git(wt.path, ['rev-parse', 'HEAD']).trim(), base); }
  finally { await cleanupBenchmarkWorktree(root, wt.path); }
});

test('oracle installation refuses a junction or symlink destination', async t => {
  const { root, base, fix } = fixture(t);
  const wt = await createBenchmarkWorktree(root, 'symlink', { baseCommit: base });
  t.after(() => cleanupBenchmarkWorktree(root, wt.path));
  const outside = join(root, 'outside'); mkdirSync(outside);
  const tests = join(wt.path, 'tests'); rmSync(tests, { recursive: true });
  symlinkSync(outside, tests, process.platform === 'win32' ? 'junction' : 'dir');
  try {
    await assert.rejects(installHiddenTests(wt.path, normalizeReplay({ base_commit: base, fix_commit: fix,
      hidden_tests: ['tests/hidden.test.mjs'], verify_command: 'x' }), { projectRoot: root }), /destination is a link/);
    assert.equal(existsSync(join(outside, 'hidden.test.mjs')), false);
  } finally { unlinkSync(tests); }
});

test('creation persists replay fields through store, HTTP lifecycle, and task normalization', async t => {
  const { root, base, fix } = fixture(t);
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE benchmark_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT, job_type TEXT, status TEXT, model TEXT,
    dataset TEXT, worktree_path TEXT, results TEXT, prompt_id INTEGER, error TEXT,
    created_at TEXT, started_at TEXT, completed_at TEXT, config TEXT, runs TEXT
  )`);
  const launch = [];
  const lifecycle = createBenchmarkLifecycle({ getDb: () => db,
    resolveProject: () => ({ project: { path: root } }),
    launchBenchmarkJobFn: args => { launch.push(args); return { ok: true }; } });
  const input = { project: 'fixture', prompt: 'Original', mode: 'agentic', base_commit: base, fix_commit: fix,
    hidden_tests: ['tests/hidden.test.mjs'], verify_command: 'node tests/hidden.test.mjs', verify_env: { CUSTOM: 'value' },
    contextMode: 'workspace', memtraceCondition: 'on', configs: [{ agent: 'codex', model: 'gpt-6-luna', effort: 'high' }] };
  const result = await lifecycle.create(input);
  assert.equal(result.statusCode, 201, JSON.stringify(result.body));
  assert.equal(launch.length, 1);
  const job = getBenchmarkJob(db, result.body.id);
  assert.equal(job.config.base_commit, base);
  assert.equal(job.contextMode, 'clean');
  assert.equal(job.memtraceCondition, 'off');
  assert.equal(job.verificationCmd, input.verify_command);
  const task = normalizeConfig(job.config).tasks[0];
  assert.equal(task.base_commit, base);
  assert.equal(task.fix_commit, fix);
  assert.deepEqual(task.hidden_tests, input.hidden_tests);
  assert.deepEqual(task.verify_env, input.verify_env);
  assert.throws(() => createBenchmarkJobV2(db, { ...input, mode: 'api' }), /agentic code/);
  assert.throws(() => createBenchmarkJobV2(db, { ...input, benchmark_type: 'prose' }), /agentic code/);
});
