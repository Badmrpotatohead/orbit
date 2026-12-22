// #8632 — Subscription logins drive the real CLI in a terminal: agy headless
// guard, benchmark and warm-up terminal plans, and the shared probe PTY helper.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  GEMINI_HEADLESS_ON_SUBSCRIPTION,
  assertAgyHeadlessAllowed,
  buildAntigravityPrintArgs,
  prepareAgentCliSpawn,
  resolveGeminiLoginType,
  spawnAgentCli,
} from '../src/agent-cli-spawn.js';
import {
  buildAgenticInteractivePlan,
  buildBenchmarkKickoff,
  selectBenchmarkRoute,
} from '../src/benchmark-agentic-executor.js';
import {
  buildWarmupMessage,
  buildWarmupPtyPlan,
  runInteractiveCliTurn,
  startInteractiveWarmup,
} from '../src/interactive-cli-turn.js';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const HEADLESS_TOKENS = ['--print', '-p', 'exec', 'run'];
const isHeadlessArg = (arg) => HEADLESS_TOKENS.includes(String(arg)) || String(arg).startsWith('--print=');

// ── 1. agy headless guard ──────────────────────────────────────────────────

test('every agy headless builder call on a subscription login throws; on an API-key login it passes', () => {
  const base = { cwd: '/scratch', prompt: 'hello', model: 'gemini-3.8-flash-low' };
  for (const geminiLogin of [undefined, null, 'subscription', 'oauth', 'API_KEY']) {
    assert.throws(() => buildAntigravityPrintArgs({ ...base, geminiLogin }), (err) => {
      assert.equal(err.code, GEMINI_HEADLESS_ON_SUBSCRIPTION);
      assert.match(err.message, /Gemini needs a terminal on a subscription login/);
      return true;
    });
    assert.throws(() => buildAntigravityPrintArgs({ ...base, proseOnly: true, imagePath: '/x.png', geminiLogin }), /subscription login/);
  }
  const args = buildAntigravityPrintArgs({ ...base, geminiLogin: 'api_key' });
  assert.ok(args.includes('--print'));
});

test('Gemini login type: AI Studio key or Vertex Cloud project is an API key; anything else is a subscription', () => {
  assert.equal(resolveGeminiLoginType({}), 'subscription');
  assert.equal(resolveGeminiLoginType(null), 'subscription');
  assert.equal(resolveGeminiLoginType({ GEMINI_API_KEY: '  ' }), 'subscription');
  assert.equal(resolveGeminiLoginType({ GOOGLE_CLOUD_PROJECT: 'p' }), 'subscription');
  assert.equal(resolveGeminiLoginType({ GEMINI_API_KEY: 'k' }), 'api_key');
  assert.equal(resolveGeminiLoginType({ GOOGLE_API_KEY: 'k' }), 'api_key');
  assert.equal(resolveGeminiLoginType({ GOOGLE_GENAI_USE_VERTEXAI: 'true', GOOGLE_CLOUD_PROJECT: 'p' }), 'api_key');
});

test('the spawn seam refuses agy --print/-p unless the child environment carries an API-key login', () => {
  for (const args of [['--print', 'hi'], ['-p', 'hi'], ['--print=hi']]) {
    for (const [runner, command] of [['agy', 'agy'], ['gemini', '/x/agy.exe'], ['stub', 'C:\\agy\\bin\\agy.exe']]) {
      assert.throws(() => prepareAgentCliSpawn({ runner, mode: 'benchmark', command, args, cwd: '/w' }),
        { code: GEMINI_HEADLESS_ON_SUBSCRIPTION }, `${runner} ${args[0]}`);
      // A hand-built config cannot bypass it either.
      assert.throws(() => spawnAgentCli({ runner, command, args, options: { env: {} } }, () => assert.fail('spawned')),
        { code: GEMINI_HEADLESS_ON_SUBSCRIPTION });
    }
    const ok = prepareAgentCliSpawn({ runner: 'agy', mode: 'benchmark', command: 'agy', args, cwd: '/w', env: { GEMINI_API_KEY: 'k' } });
    assert.deepEqual(ok.args, args);
  }
  // Grok's -p and Claude's --print are not agy and are not this guard's business.
  assert.doesNotThrow(() => prepareAgentCliSpawn({ runner: 'grok', mode: 'benchmark', command: 'grok', args: ['-p', 'hi'], cwd: '/w' }));
  // Interactive agy passes.
  assert.doesNotThrow(() => assertAgyHeadlessAllowed({ args: ['--prompt-interactive', 'hi'], runner: 'agy', command: 'agy' }));
});

test('the queued run has no agy headless fallback; no terminal stops the run with the Gemini reason', () => {
  const spawn = read('src/spawn/spawn-claude-code.js');
  assert.doesNotMatch(spawn, /buildAntigravityPrintArgs|spawnAntigravityHeadless|_antigravityPrintArgs/);
  assert.match(spawn, /new GeminiHeadlessOnSubscriptionError\(`no terminal for this launch/);
  assert.match(spawn, /gemini-needs-terminal:/);
  // The warm-up no longer builds agy print args either.
  const server = read('src/server.js');
  const warmup = server.slice(server.indexOf('spawnProvider: async (provider, scratchDir'), server.indexOf("return { skipped: true, reason: 'unknown provider' }"));
  assert.ok(warmup.length > 100);
  assert.doesNotMatch(warmup, /buildAntigravityPrintArgs|buildClaudePrintArgs|buildCodexExecArgs|spawnAgentCli/);
  assert.match(warmup, /startInteractiveWarmup/);
});

// ── 2. Benchmark: terminal plans on subscription logins ────────────────────

const RUNNERS = ['claude', 'codex', 'grok', 'opencode', 'agy'];

test('benchmark spawn plans for each runner on a subscription login are interactive terminal plans', () => {
  for (const runner of RUNNERS) {
    for (const authMode of ['sub', 'subscription', undefined]) {
      assert.equal(selectBenchmarkRoute({ runner, authMode }, {}), 'pty', `${runner}/${authMode}`);
    }
    // An API-key config whose key never reaches the child is still a subscription run.
    assert.equal(selectBenchmarkRoute({ runner, authMode: 'api' }, {}), 'pty', `${runner}/api without key`);
    const kickoff = buildBenchmarkKickoff({ promptPath: 'C:\\wt\\.orbit\\tmp\\benchmark-prompt.md',
      answerPath: 'C:\\wt\\.orbit\\tmp\\benchmark-answer.json', proseOnly: true, imagePaths: ['C:\\wt\\.orbit\\tmp\\benchmark-image-1.png'] });
    const plan = buildAgenticInteractivePlan({ runner, model: 'm' }, { cwd: 'C:\\wt', kickoff, proseOnly: true, resolvedModel: 'gemini-3.8-flash-low' });
    assert.equal(plan.route, 'pty');
    assert.equal(plan.args.some(isHeadlessArg), false, `${runner}: ${JSON.stringify(plan.args)}`);
    assert.equal(plan.args.includes('--output-format'), false);
    assert.ok(plan.args.some((arg) => String(arg).includes('benchmark-answer.json')), `${runner} is told where to write its answer`);
  }
  for (const runner of ['claude', 'codex']) {
    const plan = buildAgenticInteractivePlan({ runner }, { cwd: '/wt', kickoff: 'go' });
    assert.equal(plan.args.some(isHeadlessArg), false);
  }
  // Claude never qualifies for headless: the benchmark env strips its key.
  assert.equal(selectBenchmarkRoute({ runner: 'claude', authMode: 'api' }, { ANTHROPIC_API_KEY: 'k' }), 'pty');
  // Real API-key configs keep the headless builders.
  assert.equal(selectBenchmarkRoute({ runner: 'codex', authMode: 'api' }, { OPENAI_API_KEY: 'k' }), 'headless');
  assert.equal(selectBenchmarkRoute({ runner: 'agy', authMode: 'api_key' }, { GEMINI_API_KEY: 'k' }), 'headless');
  assert.equal(selectBenchmarkRoute({ runner: 'grok', authMode: 'apikey' }, { XAI_API_KEY: 'k' }), 'headless');
});

test('the benchmark kickoff is one argv-safe line naming the prompt, the answer file and the images', () => {
  const kickoff = buildBenchmarkKickoff({ promptPath: '/w/p.md', answerPath: '/w/a.json', proseOnly: true, imagePaths: ['/w/i.png'] });
  assert.doesNotMatch(kickoff, /["\r\n]/);
  assert.match(kickoff, /\/w\/p\.md/);
  assert.match(kickoff, /\/w\/a\.json/);
  assert.match(kickoff, /\/w\/i\.png/);
  assert.match(kickoff, /string field named answer/);
  assert.match(buildBenchmarkKickoff({ promptPath: '/w/p.md', answerPath: '/w/a.json' }), /boolean field named done/);
});

// ── 3. Warm-ups: terminal plans ────────────────────────────────────────────

test('a warm-up plan for each provider is a terminal plan', () => {
  const { message, expect } = buildWarmupMessage('Hello warmup.', '4815');
  assert.equal(expect, '4815');
  assert.match(message, /4 8 1 5/);
  assert.equal(message.includes('4815'), false, 'the echoed message must not contain the expected reply');
  for (const provider of ['claude', 'codex', 'gemini']) {
    for (const model of [null, provider === 'gemini' ? 'gemini-3.8-flash-low' : 'some-model']) {
      const plan = buildWarmupPtyPlan(provider, { command: `/bin/${provider}`, cwd: '/scratch', message, model });
      assert.equal(plan.route, 'pty');
      assert.equal(plan.args.some(isHeadlessArg), false, `${provider}: ${JSON.stringify(plan.args)}`);
      assert.equal(plan.args.at(-1), message);
    }
  }
});

function fakeHost({ onSpawn, screen = () => '' } = {}) {
  const calls = { spawned: [], killed: 0, writes: [] };
  return {
    calls,
    async spawnPty(options) {
      calls.spawned.push(options);
      const child = new EventEmitter();
      child.pid = 99;
      child._ptyScrollback = () => screen(calls);
      child._ptyChild = { write: (data) => calls.writes.push(data) };
      onSpawn?.(options, child, calls);
      return child;
    },
    killPty(child) { calls.killed++; child.emit('exit', 0); },
  };
}

test('warm-up turn: exits 0 once the reply is on screen and closes the CLI; exits 1 with no reply', async () => {
  const { message, expect } = buildWarmupMessage('Hi.', '2468');
  let frames = 0;
  const host = fakeHost({ screen: () => (++frames > 3 ? `> ${message}\n\x1b[1m2468\x1b[0m` : `> ${message}`) });
  const plan = buildWarmupPtyPlan('claude', { command: '/bin/claude', cwd: '/scratch', message });
  const exit = await new Promise((resolve, reject) => {
    const emitter = startInteractiveWarmup({ host, plan, cwd: '/scratch', env: { PATH: '/bin' }, expect, pollMs: 5 });
    emitter.once('exit', (code) => resolve(code));
    emitter.once('error', reject);
  });
  assert.equal(exit, 0);
  assert.equal(host.calls.killed, 1);
  assert.equal(host.calls.spawned[0].inheritParentEnv, false);

  const silent = fakeHost({ screen: () => `> ${message}` });
  const code = await new Promise((resolve) => {
    startInteractiveWarmup({ host: silent, plan, cwd: '/scratch', expect, pollMs: 5, timeoutMs: 40 }).once('exit', resolve);
  });
  assert.equal(code, 1);
  assert.equal(silent.calls.killed, 1);

  const err = await new Promise((resolve) => {
    startInteractiveWarmup({ host: null, plan, cwd: '/scratch', expect }).once('error', resolve);
  });
  assert.match(err.message, /never run headless/);
});

test('warm-up answers a folder-trust gate once, and never a consent dialog', async () => {
  const { message, expect } = buildWarmupMessage('Hi.', '1357');
  let n = 0;
  const host = fakeHost({ screen: () => (++n < 3 ? 'Do you trust the files in this folder?' : n < 6 ? 'Bypass Permissions mode: No, exit' : '1357') });
  const plan = buildWarmupPtyPlan('claude', { command: '/bin/claude', cwd: '/scratch', message });
  await new Promise((resolve) => startInteractiveWarmup({ host, plan, cwd: '/scratch', expect, pollMs: 5 }).once('exit', resolve));
  assert.deepEqual(host.calls.writes, ['\r']);
});

// ── 4. Terminal turn reads the answer file, never the screen ───────────────

test('runInteractiveCliTurn grades the answer file; invalid JSON and a silent exit are reported', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-8632-turn-'));
  try {
    const answerPath = join(dir, 'answer.json');
    const host = fakeHost({
      screen: () => '{"answer":"from the screen"}',
      onSpawn: () => setTimeout(() => writeFileSync(answerPath, JSON.stringify({ answer: 'from the file' })), 15),
    });
    const ok = await runInteractiveCliTurn({ host, command: '/bin/claude', args: ['go'], cwd: dir, answerPath, pollMs: 5, timeoutMs: 2000 });
    assert.equal(ok.answered, true);
    assert.equal(ok.answer.answer, 'from the file');
    assert.equal(host.calls.killed, 1, 'the CLI is closed once the answer exists');

    const badPath = join(dir, 'bad.json');
    writeFileSync(badPath, '{"answer": ');
    const bad = await runInteractiveCliTurn({ host: fakeHost(), command: 'x', cwd: dir, answerPath: badPath, pollMs: 5, timeoutMs: 30 });
    assert.equal(bad.answered, false);
    assert.equal(bad.invalidAnswer, true);
    assert.equal(bad.timedOut, true);

    const quitter = fakeHost({ onSpawn: (_o, child) => setTimeout(() => child.emit('exit', 0), 10) });
    const quit = await runInteractiveCliTurn({ host: quitter, command: 'x', cwd: dir, answerPath: join(dir, 'none.json'), pollMs: 5, timeoutMs: 2000 });
    assert.equal(quit.answered, false);
    assert.equal(quit.exited, true);
    assert.equal(quit.timedOut, false);

    const none = await runInteractiveCliTurn({ host: null, command: 'x', cwd: dir, answerPath });
    assert.equal(none.spawnError.code, 'PTY_HOST_UNAVAILABLE');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 5. One PTY helper: the quota probe's ───────────────────────────────────

test('the terminal route reuses the quota-probe PTY helper instead of adding one', () => {
  const driver = read('src/interactive-cli-turn.js');
  assert.doesNotMatch(driver, /node-pty|probe-pty-worker|spawnProbePtyOffThread|child_process/);
  const server = read('src/server.js');
  assert.match(server, /registerInteractiveCliPtyHost\(\{\s*spawnPty: \(options\) => spawnProbePtyDirect\(options\)/);
  assert.match(server, /async function spawnProbePtyDirect\(\{[^}]*inheritParentEnv = true \}\)/);
  assert.match(server, /\.\.\.\(inheritParentEnv \? process\.env : \{\}\)/);
});
