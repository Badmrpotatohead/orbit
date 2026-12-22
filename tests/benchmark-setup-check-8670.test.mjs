// #8670 — benchmark setup check: verification shell, replay self-check, per-row
// preflight, OpenCode key entries, MCP parity and Windows `cmd` shadowing.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';

import { resolveVerificationShell, runVerification, findPowerShell7 } from '../src/benchmark-verify.js';
import { redactFeedbackText } from '../src/feedback-report.js';
import { fatalScreenOf } from '../src/interactive-cli-turn.js';
import { prepareReplaySandbox } from '../src/benchmark-replay.js';
import { claudeReplaySandboxArgs, buildAgenticInteractivePlan, openCodeKeyHint } from '../src/benchmark-agentic-executor.js';
import { describeOpenCodeKeyProblem, readOpenCodeAuthProviders, openCodeProviderForModel } from '../src/opencode-auth-entries.js';
import {
  classifyPreflightTurn, resolveCmdOnAgentPath, describeCmdShadowing, runAgenticPreflight, runAgenticJobGate,
  describePreflightRow, distinctPreflightRows, preflightRowKey,
} from '../src/benchmark-preflight.js';
import {
  judgeReplaySelfCheck, runReplaySelfCheck, readReplaySelfCheck, replayFingerprint, unlinkNodeModulesLinks,
} from '../src/benchmark-replay-check.js';
import { coerceWholeNumber, createBenchmarkJobV2, getBenchmarkJob } from '../src/benchmark-store.js';
import { listJobRuns } from '../src/benchmark-run-store.js';
import { launchBenchmarkJob } from '../src/benchmark-runner.js';
import { createBenchmarkLifecycle } from '../src/routes/benchmark.js';

const Database = createRequire(import.meta.url)('better-sqlite3');
const scratch = resolve('.orbit/tmp');
mkdirSync(scratch, { recursive: true });
const tempDir = (t, prefix) => {
  const dir = mkdtempSync(join(scratch, prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  return dir;
};
const isWin = process.platform === 'win32';

// ── Part 1: verification shell ──────────────────────────────────────────────

test('#8670 verification prefers pwsh, falls back to cmd.exe for && chains, else PowerShell 5.1', () => {
  const env = { SystemRoot: 'C:\\Windows' };
  const pwsh = resolveVerificationShell('npm test && node x', { platform: 'win32', env, pwshPath: 'C:\\pwsh\\pwsh.exe' });
  assert.equal(pwsh.name, 'pwsh');
  assert.deepEqual(pwsh.args, ['-NoProfile', '-NonInteractive', '-Command', 'npm test && node x']);
  const cmd = resolveVerificationShell('cd sub && node x', { platform: 'win32', env, pwshPath: '' });
  assert.equal(cmd.name, 'cmd');
  assert.equal(cmd.path, join('C:\\Windows', 'System32', 'cmd.exe'), 'absolute cmd.exe, never `cmd` from PATH');
  assert.deepEqual(cmd.args, ['/d', '/s', '/c', '"cd sub && node x"']);
  assert.equal(cmd.verbatim, true);
  const ps51 = resolveVerificationShell('node x', { platform: 'win32', env, pwshPath: '' });
  assert.equal(ps51.name, 'powershell');
  assert.equal(resolveVerificationShell('a && b', { platform: 'linux' }).name, 'bash');
  assert.equal(findPowerShell7({ env: { ProgramFiles: 'C:\\PF', PATH: '' }, exists: p => p === join('C:\\PF', 'PowerShell', '7', 'pwsh.exe') }),
    join('C:\\PF', 'PowerShell', '7', 'pwsh.exe'));
  assert.equal(findPowerShell7({ env: { PATH: '' }, exists: () => false }), null);
});

test('#8670 a chained verify command runs in a real shell and records which shell ran', { skip: !isWin && 'Windows shells' }, async t => {
  const dir = tempDir(t, 'verify-8670-');
  mkdirSync(join(dir, 'sub'));
  const command = 'cd sub && node -e "process.stdout.write(process.cwd().endsWith(\'sub\') ? \'in-sub\' : \'wrong\')"';
  const auto = await runVerification(dir, command, { timeoutMs: 60_000 });
  assert.equal(auto.passed, true, auto.stderr || auto.error);
  assert.match(auto.stdout, /in-sub/);
  assert.match(auto.shell, /^(pwsh|cmd)$/);
  const viaCmd = await runVerification(dir, command, { timeoutMs: 60_000, shell: resolveVerificationShell(command, { pwshPath: '' }) });
  assert.equal(viaCmd.shell, 'cmd');
  assert.equal(viaCmd.passed, true, viaCmd.stderr || viaCmd.error);
  assert.match(viaCmd.stdout, /in-sub/);
});

// ── Coordinator item B: redaction of escape sequences ───────────────────────

test('#8670 redaction keeps escaped text like "HOLD:\\n" but still redacts real Windows paths', () => {
  const escaped = 'AssertionError: "THE DISTINCTION YOU HOLD:\\nTone matters" !== "rule:\\tx"';
  assert.equal(redactFeedbackText(escaped), escaped);
  for (const [path, kept] of [['D:\\Orbit\\src\\x.js', 'Orbit/src/x.js'], ['C:\\nodejs\\node.exe', 'node.exe'],
    ['E:\\private\\a.txt', 'a.txt'], ['C:/work/repo/file.js', 'file.js']]) {
    const out = redactFeedbackText(`at ${path}:10`);
    assert.equal(out, `at [REDACTED:absolute-path]/${kept}:10`, path);
  }
  assert.equal(redactFeedbackText('see https://example.com/a'), 'see https://example.com/a');
});

// ── Coordinator item A: Claude bypass-permissions acceptance via --settings ──

test('#8670 replay Claude launches carry the bypass acceptance with --settings, not user settings', async () => {
  const sandbox = await prepareReplaySandbox({ runner: 'claude', sourceEnv: { PATH: '' } });
  try {
    assert.ok(existsSync(sandbox.claudeSettings));
    assert.deepEqual(JSON.parse(readFileSync(sandbox.claudeSettings, 'utf8')), { skipDangerousModePermissionPrompt: true });
    const args = claudeReplaySandboxArgs(sandbox);
    assert.deepEqual(args.slice(-2), ['--settings', sandbox.claudeSettings]);
    assert.ok(args.includes('--setting-sources'));
    assert.equal(args[args.indexOf('--setting-sources') + 1], 'project,local', 'user settings stay out of a replay');
    const plan = buildAgenticInteractivePlan({ runner: 'claude', model: 'claude-haiku-5-5' }, { cwd: 'C:\\wt', kickoff: 'go', replaySandbox: sandbox });
    assert.ok(plan.args.includes('--dangerously-skip-permissions'));
    assert.equal(plan.args[plan.args.indexOf('--settings') + 1], sandbox.claudeSettings);
    assert.equal(plan.args.at(-1), 'go');
  } finally {
    await sandbox.cleanup();
  }
  const plain = buildAgenticInteractivePlan({ runner: 'claude', model: 'claude-haiku-5-5' }, { cwd: 'C:\\wt', kickoff: 'go' });
  assert.equal(plain.args.includes('--settings'), false, 'non-replay runs keep the user settings that hold the acceptance');
});

// ── Part 3: per-row preflight classification ───────────────────────────────

const BYPASS = ' WARNING: Claude Code running in Bypass Permissions mode\n ❯ 1. No, exit\n   2. Yes, I accept';

test('#8670 preflight names each failure in plain English with a fix', () => {
  const ctx = { runner: 'claude', model: 'claude-haiku-5-5', idleMs: 30_000, timeoutMs: 60_000 };
  assert.equal(classifyPreflightTurn({ answered: true }, ctx).ok, true);
  const bypass = classifyPreflightTurn({ fatalScreen: fatalScreenOf(BYPASS), screenTail: BYPASS }, ctx);
  assert.equal(bypass.code, 'bypass_permissions');
  assert.match(bypass.message, /bypass-permissions warning/);
  assert.match(bypass.fix, /Yes, I accept/);
  assert.equal(classifyPreflightTurn({ stalled: true, timedOut: true, screenTail: BYPASS }, ctx).code, 'bypass_permissions');
  const unknown = classifyPreflightTurn({ exitCode: 1, screenTail: 'There\'s an issue with the selected model (claude-nope).' }, { ...ctx, model: 'claude-nope' });
  assert.equal(unknown.code, 'unknown_model');
  assert.match(unknown.fix, /claude-haiku-5-5/);
  const auth = classifyPreflightTurn({ exitCode: 1, screenTail: 'Invalid API key · Please run /login' }, ctx);
  assert.equal(auth.code, 'auth');
  assert.match(auth.fix, /\/login/);
  assert.equal(classifyPreflightTurn({ stalled: true, timedOut: true, screenTail: 'Do you trust the files in this folder?' }, ctx).code, 'trust_prompt');
  assert.equal(classifyPreflightTurn({ stalled: true, timedOut: true, screenTail: 'Please accept the Terms of Service to continue: accept' }, ctx).code, 'consent');
  const stalled = classifyPreflightTurn({ stalled: true, timedOut: true, screenTail: ' Select a model' }, ctx);
  assert.equal(stalled.code, 'stalled');
  assert.match(stalled.message, /model picker.*30 s/);
  assert.equal(classifyPreflightTurn({ spawnError: Object.assign(new Error('x'), { code: 'ENOENT' }) }, ctx).code, 'cli_missing');
  const opencode = classifyPreflightTurn({ fatalScreen: 'an expired API key error ("This API key has expired")', screenTail: '' },
    { runner: 'opencode', model: 'opencode-go/glm-5.1' });
  assert.equal(opencode.code, 'auth_expired');
  assert.match(opencode.fix, /"opencode-go"/);
});

test('#8670 preflight checks each distinct row once and reports failing rows with their fix', async () => {
  const configs = [
    { runner: 'claude', model: 'claude-haiku-5-5', label: 'Haiku' },
    { runner: 'claude', model: 'claude-haiku-5-5', label: 'Haiku again' },
    { runner: 'codex', model: 'gpt-x', label: 'Codex' },
    { runner: 'stub', model: 'stub' },
  ];
  assert.equal(distinctPreflightRows(configs).length, 2);
  const turns = [];
  const report = await runAgenticPreflight({ configs, deps: {
    ptyHost: { resolveCommand: async runner => `C:\\bin\\${runner}.exe` },
    readCliVersion: async () => '9.9.9',
    preflightTurn: async config => { turns.push(config.runner); return config.runner === 'claude'
      ? { turn: { answered: true }, durationMs: 1200 }
      : { turn: { exitCode: 1, screenTail: 'Error: model gpt-x does not exist' }, durationMs: 800 }; },
    checkAgentChildCommand: async () => ({ ok: true, problems: [], warnings: [{ code: 'cmd_shadowed', message: 'cmd is shadowed' }], cmd: { resolvesTo: 'C:\\npm\\cmd.cmd', shims: ['C:\\npm\\cmd.cmd'] } }),
  } });
  assert.deepEqual(turns.sort(), ['claude', 'codex']);
  assert.equal(report.ok, false);
  assert.deepEqual(report.passingKeys, [preflightRowKey(configs[0])]);
  assert.deepEqual(report.failingKeys, [preflightRowKey(configs[2])]);
  assert.match(report.summary[0], /^Claude claude-haiku-5-5: ready \(9\.9\.9\), answered in 1 s\.$/);
  assert.match(report.summary[1], /^Codex gpt-x: The Codex CLI does not accept the model "gpt-x"\. Fix: /);
  assert.deepEqual(report.warnings, ['cmd is shadowed']);
  const missing = await runAgenticPreflight({ configs: [configs[2]], deps: { skipChildCheck: true, ptyHost: { resolveCommand: async () => null } } });
  assert.match(describePreflightRow(missing.rows[0]), /could not be found\. Fix: Install the Codex CLI/);
});

test('#8670 the job gate aborts on a failing row, or skips it with runPassingRows', async () => {
  const norm = { configs: [{ runner: 'claude', model: 'a' }, { runner: 'codex', model: 'b' }], tasks: [{ id: 't', prompt: 'p' }], type: 'code' };
  const deps = { skipChildCheck: true, ptyHost: { resolveCommand: async r => r }, readCliVersion: async () => null,
    preflightTurn: async c => ({ turn: c.runner === 'claude' ? { answered: true } : { exitCode: 1, screenTail: 'not logged in' } }) };
  const abort = await runAgenticJobGate({ job: { project: 'p', config: {} }, norm, projectRoot: 'C:\\p', deps });
  assert.equal(abort.ok, false);
  assert.match(abort.reason, /^Setup check stopped this job before any model ran: 1 of 2 rows failed\./);
  assert.match(abort.reason, /runPassingRows: true/);
  const partial = await runAgenticJobGate({ job: { project: 'p', config: { preflight: { runPassingRows: true } } }, norm, projectRoot: 'C:\\p', deps });
  assert.equal(partial.ok, true);
  assert.deepEqual([...partial.skipKeys], ['codex::b']);
});

// ── Part 4: OpenCode credential entries ────────────────────────────────────

test('#8670 an opencode-go model names the "opencode-go" entry and never leaks key values', t => {
  const dir = tempDir(t, 'opencode-8670-');
  mkdirSync(join(dir, 'opencode'), { recursive: true });
  writeFileSync(join(dir, 'opencode', 'auth.json'), JSON.stringify({ opencode: { type: 'api', key: 'sk-FAKE-SECRET-1' }, openrouter: { type: 'api', key: 'sk-FAKE-SECRET-2' } }));
  const env = { XDG_DATA_HOME: dir };
  assert.deepEqual(readOpenCodeAuthProviders({ env }).providers, ['opencode', 'openrouter']);
  assert.equal(openCodeProviderForModel('opencode-go/glm-5.1'), 'opencode-go');
  const text = describeOpenCodeKeyProblem('opencode-go/glm-5.1', { env });
  assert.match(text, /uses OpenCode's "opencode-go" key/);
  assert.match(text, /has no "opencode-go" entry \(it has: opencode, openrouter\)/);
  assert.match(text, /choose "OpenCode Go"/);
  assert.match(text, /Signing in under "OpenCode" updates the "opencode" entry, not "opencode-go"\./);
  assert.doesNotMatch(text, /FAKE-SECRET/);
  writeFileSync(join(dir, 'opencode', 'auth.json'), JSON.stringify({ 'opencode-go': { type: 'api', key: 'sk-FAKE-SECRET-3' } }));
  const present = describeOpenCodeKeyProblem('opencode-go/glm-5.1', { env });
  assert.match(present, /has a "opencode-go" entry, and that key is the one that failed/);
  assert.doesNotMatch(present, /FAKE-SECRET/);
  assert.match(describeOpenCodeKeyProblem('opencode-go/x', { env: { XDG_DATA_HOME: join(dir, 'none') } }), /could not read OpenCode's sign-in file \(it does not exist\)/);
  assert.equal(openCodeKeyHint('claude', 'x'), '');
});

// ── Part 6: Windows `cmd` shadowing ────────────────────────────────────────

test('#8670 a cmd shim ahead of System32 is named, and nothing is deleted', () => {
  const sys = join('C:\\Windows', 'System32');
  const npm = 'C:\\Users\\me\\AppData\\Roaming\\npm';
  const files = new Set([join(npm, 'cmd.cmd'), join(npm, 'cmd.ps1'), join(sys, 'cmd.exe')]);
  const exists = p => files.has(p);
  const shadowed = resolveCmdOnAgentPath({ PATH: [npm, sys].join(';'), PATHEXT: '.COM;.EXE;.BAT;.CMD' }, { exists, systemRoot: 'C:\\Windows' });
  assert.equal(shadowed.ok, false);
  assert.equal(shadowed.resolvesTo, join(npm, 'cmd.cmd'));
  assert.deepEqual(shadowed.shims, [join(npm, 'cmd.cmd'), join(npm, 'cmd.ps1')]);
  const message = describeCmdShadowing(shadowed);
  assert.match(message, /resolves to .*cmd\.cmd, not .*System32.cmd\.exe \(also: .*cmd\.ps1\)/);
  assert.match(message, /Orbit did not change it\./);
  assert.equal(files.size, 3, 'detection deletes nothing');
  const clean = resolveCmdOnAgentPath({ PATH: [sys, npm].join(';') }, { exists, systemRoot: 'C:\\Windows' });
  assert.equal(clean.ok, true);
  assert.equal(describeCmdShadowing(clean), null);
});

// ── Part 2: replay self-check ──────────────────────────────────────────────

const REPLAY = { replay_id: 'fixture-1', base_commit: 'a'.repeat(40), fix_commit: 'b'.repeat(40),
  hidden_tests: [{ path: 'test/x.test.js', content: 'x' }], verify_command: 'node --test test/x.test.js', prompt_text: 'p' };

test('#8670 the replay judge needs base to fail and fix to pass', () => {
  const args = { replayId: 'r', verifyCommand: 'v' };
  assert.equal(judgeReplaySelfCheck({ ...args, base: { passed: false, exitCode: 1 }, fix: { passed: true } }).ok, true);
  assert.match(judgeReplaySelfCheck({ ...args, base: { passed: true }, fix: { passed: true } }).reason, /already passes on base_commit/);
  assert.match(judgeReplaySelfCheck({ ...args, base: { passed: false }, fix: { passed: false, exitCode: 1, shell: 'pwsh' } }).reason, /fails on fix_commit \(exit code 1, pwsh\)/);
});

test('#8670 a replay self-check runs base and fix, cleans up, and goes stale when the replay changes', async t => {
  const storageDir = tempDir(t, 'replay-check-8670-');
  const created = []; const cleaned = []; const verified = [];
  const result = await runReplaySelfCheck(REPLAY, { project: 'demo', projectRoot: storageDir, storageDir,
    createWorktree: async (root, name, { baseCommit }) => { const path = join(storageDir, name); mkdirSync(path); created.push(baseCommit); return { ok: true, path }; },
    cleanupWorktree: async (root, path) => { cleaned.push(path); rmSync(path, { recursive: true, force: true }); },
    runGit: async () => ({ ok: true, stdout: '' }),
    verify: async (path) => { verified.push(path); const base = path.includes('-base-');
      return { ran: true, passed: !base, exitCode: base ? 1 : 0, stdout: base ? 'not ok 1 at D:\\private\\proj\\x.test.js' : 'ok', stderr: '', shell: 'pwsh' }; },
  });
  assert.deepEqual(created, [REPLAY.base_commit, REPLAY.fix_commit]);
  assert.equal(cleaned.length, 2);
  assert.equal(result.ok, true, result.reason);
  assert.equal(result.basePassed, false);
  assert.equal(result.fixPassed, true);
  assert.equal(result.shell, 'pwsh');
  assert.deepEqual(result.base.tail, ['not ok 1 at [REDACTED:absolute-path]/x.test.js']);
  const stored = await readReplaySelfCheck({ ...REPLAY, project: 'demo' }, { storageDir });
  assert.equal(stored.ok, true);
  assert.equal(stored.fingerprint, replayFingerprint(REPLAY));
  assert.equal(stored.stale, undefined);
  const changed = await readReplaySelfCheck({ ...REPLAY, fix_commit: 'c'.repeat(40), project: 'demo' }, { storageDir });
  assert.equal(changed.stale, true);
  assert.equal(await readReplaySelfCheck({ ...REPLAY, replay_id: 'other', project: 'demo' }, { storageDir }), null);
});

test('#8670 node_modules junctions are unlinked without touching their target', async t => {
  const dir = tempDir(t, 'unlink-8670-');
  const target = join(dir, 'real-modules');
  mkdirSync(join(target, 'pkg'), { recursive: true });
  writeFileSync(join(target, 'pkg', 'index.js'), 'module.exports = 1;');
  const tree = join(dir, 'tree');
  mkdirSync(join(tree, 'app'), { recursive: true });
  symlinkSync(target, join(tree, 'node_modules'), 'junction');
  symlinkSync(target, join(tree, 'app', 'node_modules'), 'junction');
  const removed = await unlinkNodeModulesLinks(tree);
  assert.equal(removed.length, 2);
  assert.equal(existsSync(join(tree, 'node_modules')), false);
  assert.equal(existsSync(join(tree, 'app', 'node_modules')), false);
  assert.equal(readFileSync(join(target, 'pkg', 'index.js'), 'utf8'), 'module.exports = 1;');
});

// ── Routes, MCP and the executor gate ──────────────────────────────────────

function jobDb(t) {
  const root = mkdtempSync(join(scratch, 'lifecycle-8670-'));
  const db = new Database(join(root, 'fixture.sqlite'));
  db.exec(`CREATE TABLE benchmark_jobs (id INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT,
    job_type TEXT, status TEXT, model TEXT, dataset TEXT, worktree_path TEXT, results TEXT,
    prompt_id INTEGER, error TEXT, created_at TEXT, started_at TEXT, completed_at TEXT)`);
  t.after(() => { db.close(); rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });
  return { db, root };
}

test('#8670 create refuses a replay whose last self-check failed and warns when it was never checked', async t => {
  const { db } = jobDb(t);
  let stored = { ok: false, checkedAt: '2026-12-03T00:00:00.000Z', reason: 'Replay hereforit-1470: the verify command already passes on base_commit.' };
  let launches = 0;
  const lifecycle = createBenchmarkLifecycle({ getDb: () => db, resolveProject: () => ({ project: { path: process.cwd() } }),
    launchBenchmarkJobFn: () => { launches++; }, readReplaySelfCheckFn: async () => stored });
  const body = { project: 'hereforit', replay_id: 'hereforit-1470', verify_command: 'fixture-verify',
    rows: [{ agent: 'claude', model: 'claude-haiku-5-5', tier: 'none' }], maxParallel: '2' };
  const refused = await lifecycle.create(body);
  assert.equal(refused.statusCode, 400);
  assert.match(refused.body.error, /failed its last self-check .*already passes on base_commit.*orbit_benchmark_replay_check/);
  assert.equal(launches, 0);
  stored = null;
  const created = await lifecycle.create(body);
  assert.equal(created.statusCode, 201, JSON.stringify(created.body));
  assert.match(created.body.warning, /never been self-checked; Orbit checks it .* before any model runs/);
  assert.equal(launches, 1);
  assert.equal(getBenchmarkJob(db, created.body.id).config.maxParallel ?? getBenchmarkJob(db, created.body.id).config.agentic_max_parallel, 2);
});

test('#8670 numeric strings from MCP clients are coerced; other strings are refused', () => {
  assert.equal(coerceWholeNumber('4'), 4);
  assert.equal(coerceWholeNumber(' 12 '), 12);
  assert.equal(coerceWholeNumber(3), 3);
  for (const bad of ['1.5', 'two', '', '-1']) assert.equal(Number.isInteger(coerceWholeNumber(bad)) && coerceWholeNumber(bad) > 0, false, bad);
});

test('#8670 MCP exposes the setup-check options and a replay self-check tool', () => {
  const source = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
  const create = source.slice(source.indexOf("name: 'orbit_benchmark_create'"), source.indexOf("name: 'orbit_benchmark_status'"));
  for (const field of ['runPassingRows', 'run_passing_rows', 'preflight', 'dryRun', 'replay_id', 'maxParallel', 'agentic_max_parallel', 'tier']) {
    assert.ok(create.includes(`${field}:`), field);
  }
  assert.match(source, /name: 'orbit_benchmark_replay_check'/);
  assert.match(source, /benchmarkLifecycle\.checkReplay\(/);
  for (const file of ['../src/mcp-agent-tool-profile.js', '../src/mcp-repo-effect-classifier.js']) {
    assert.match(readFileSync(new URL(file, import.meta.url), 'utf8'), /'orbit_benchmark_replay_check'/, file);
  }
});

test('#8670 the executor gate stops the job before any unit, or records skipped rows with their reason', async t => {
  const { db, root } = jobDb(t);
  const input = { project: 'fixture', mode: 'agentic', prompt: 'Edit', goals: ['edit', 'test', 'check'], runs_per_model: 1,
    configs: [{ agent: 'claude', model: 'claude-haiku-5-5', tier: 'none' }, { agent: 'codex', model: 'gpt-x', tier: 'none' }] };
  const noSpawn = { spawnPty: () => assert.fail('no unit may spawn'), resolveCommand: async r => r };
  const report = { replayCheck: null, preflight: { summary: ['Codex gpt-x: not signed in.'], warnings: [],
    rows: [{ key: 'codex::gpt-x', problems: [{ message: 'The Codex CLI is not signed in.' }] }, { key: 'claude::claude-haiku-5-5', problems: [{ message: 'The Claude CLI could not be found.' }] }] } };

  const stopped = createBenchmarkJobV2(db, input).id;
  const aborted = await launchBenchmarkJob({ db, jobId: stopped, projectRoot: root, executorDeps: { ptyHost: noSpawn,
    agenticPreflight: async () => ({ ok: false, reason: 'Setup check stopped this job before any model ran: 1 of 2 rows failed.', skipKeys: new Set(), report }) } });
  assert.equal(aborted.ok, false);
  assert.equal(getBenchmarkJob(db, stopped).status, 'failed');
  assert.match(getBenchmarkJob(db, stopped).error, /Setup check stopped this job/);

  const skipped = createBenchmarkJobV2(db, input).id;
  const seen = [];
  await launchBenchmarkJob({ db, jobId: skipped, projectRoot: root, executorDeps: { ptyHost: noSpawn,
    track: { onSkip: (unit, reason, record) => seen.push([unit.config.runner, reason, record.error]) },
    agenticPreflight: async () => ({ ok: true, reason: 'partial', skipKeys: new Set(['codex::gpt-x', 'claude::claude-haiku-5-5']), report }) } });
  assert.deepEqual(seen.map(([runner, reason]) => [runner, reason]).sort(), [['claude', 'preflight-failed'], ['codex', 'preflight-failed']]);
  assert.match(seen.find(([runner]) => runner === 'codex')[2], /^Setup check failed: The Codex CLI is not signed in\.$/);
  const runs = listJobRuns(db, skipped);
  assert.equal(runs.length, 2);
  assert.ok(runs.every(run => run.status === 'abandoned'), JSON.stringify(runs.map(run => run.status)));
});
