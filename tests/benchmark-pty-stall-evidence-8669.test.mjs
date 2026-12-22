// #8669 — a benchmark terminal turn that ends without an answer must say, in
// plain English, what was on screen, and keep enough redacted evidence that the
// run explains itself after its worktree is gone. Fake PTY hosts only.

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { git as sanitizedGit } from './helpers/git.mjs';

import { runInteractiveCliTurn, trustGateKeys, fatalScreenOf } from '../src/interactive-cli-turn.js';
import {
  executeAgenticUnit,
  normalizeAgenticOptions,
  describeTerminalScreen,
  redactedScreenTail,
} from '../src/benchmark-agentic-executor.js';
import { RUN_OUTCOMES } from '../src/benchmark-schema.js';

const cleanups = [];
test.after(() => { for (const fn of cleanups) { try { fn(); } catch { /* best effort */ } } });

const SECRET = 'sk-ant-api03-FAKEFIXTUREKEY0123456789';

// The screens below are the rendered text captured live on 2026-12-03.
const CLAUDE_TRUST_SCREEN = [
  ' Accessing workspace:',
  '',
  ' C:\\Users\\someone\\AppData\\Local\\Temp\\orbit-8669-probe-B45C4A',
  '',
  ' Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source',
  ' project, or work from your team). If not, take a moment to review what\'s in this folder first.',
  '',
  ' ❯ No, exit',
  '   Yes, I trust this folder',
  '',
  ' Enter to confirm · Esc to cancel',
].join('\n');
const OPENCODE_EXPIRED_SCREEN = [
  '█▀▀█  OpenCode',
  '› Read the benchmark task in D:\\work\\task.md and answer it in one word.',
  'This API key has expired. Create a new API key in OpenCode Console and replace it in your client or secret store.',
  'Signing in again will not renew this key. Manage your API keys at https://opencode.ai/console/account#api-keys.',
  ' BUILD  ■■■■■⬝⬝⬝ esc interrupt                         DeepSeek V4.1 Flash 1017 max · ctrl+p cmd',
].join('\n');
const CLAUDE_MODEL_PICKER_SCREEN = [
  ' Select a model',
  ` ANTHROPIC_API_KEY=${SECRET}`,
  ' ❯ 1. Default (recommended)',
  '   2. Haiku',
].join('\n');
const CLAUDE_BYPASS_SCREEN = [
  ' WARNING: Claude Code running in Bypass Permissions mode',
  ` ANTHROPIC_API_KEY=${SECRET}`,
  ' By proceeding, you accept all responsibility for actions taken while running in Bypass Permissions mode.',
  ' ❯ 1. No, exit',
  '   2. Yes, I accept',
].join('\n');

function fakeChild(screen, { onWrite = () => {} } = {}) {
  const child = new EventEmitter();
  child.pid = 9;
  child._ptyScrollback = () => (typeof screen === 'function' ? screen() : screen);
  child._ptyChild = { write: onWrite };
  return child;
}

test('#8669 trust keys move off a highlighted "No, exit" before pressing Enter', () => {
  assert.deepEqual(trustGateKeys(CLAUDE_TRUST_SCREEN), ['\x1b[B', '\r']);
  assert.deepEqual(trustGateKeys('Do you trust the contents of this directory?\n› 1. Yes, continue\n  2. No, quit'), ['\r']);
  assert.deepEqual(trustGateKeys('  1. Yes, allow\n› 2. No, quit'), ['\x1b[A', '\r']);
  assert.deepEqual(trustGateKeys('Do you trust the files in this folder?'), ['\r']);
});

test('#8669 the interactive turn answers Claude\'s new trust screen with Yes, not the default No', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-8669-trust-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const writes = [];
  const host = { spawnPty: async () => fakeChild(CLAUDE_TRUST_SCREEN, { onWrite: data => writes.push(data) }), killPty() {} };
  const turn = await runInteractiveCliTurn({ host, command: 'claude', cwd: dir, answerPath: join(dir, 'answer.json'),
    timeoutMs: 400, pollMs: 10 });
  assert.equal(turn.trustAnswered, true);
  assert.deepEqual(writes, ['\x1b[B', '\r']);
});

test('#8669 the trust gate is matched on the rendered screen, not the cursor-moved raw stream', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-8669-rendered-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  // Claude's TUI paints spaces as cursor moves; stripped, this reads "Yes,Itrustthisfolder".
  const raw = CLAUDE_TRUST_SCREEN.replace(/ /g, '\x1b[1C');
  const writes = [];
  const host = {
    spawnPty: async () => {
      const child = fakeChild(raw, { onWrite: data => writes.push(data) });
      child._ptyRenderedScrollback = async () => CLAUDE_TRUST_SCREEN;
      return child;
    },
    killPty() {},
  };
  const turn = await runInteractiveCliTurn({ host, command: 'claude', cwd: dir, answerPath: join(dir, 'answer.json'),
    timeoutMs: 400, pollMs: 10 });
  assert.equal(turn.trustAnswered, true);
  assert.deepEqual(writes, ['\x1b[B', '\r']);
});

test('#8669 an expired API key ends the turn at once with a named screen', async () => {
  assert.match(fatalScreenOf(OPENCODE_EXPIRED_SCREEN), /expired API key/);
  assert.equal(fatalScreenOf('I will rotate the API key next.'), null);
  const dir = mkdtempSync(join(tmpdir(), 'orbit-8669-fatal-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  let frame = 0;
  // The spinner keeps repainting, so idle detection alone would never fire.
  const host = { spawnPty: async () => fakeChild(() => `${OPENCODE_EXPIRED_SCREEN}\n${'■'.repeat(++frame % 8)}`), killPty() {} };
  const started = Date.now();
  const turn = await runInteractiveCliTurn({ host, command: 'opencode', cwd: dir, answerPath: join(dir, 'answer.json'),
    timeoutMs: 60_000, pollMs: 10, idleMs: 60_000, hasWorktreeChanges: async () => false });
  assert.ok(Date.now() - started < 5_000);
  assert.match(turn.fatalScreen, /expired API key/);
  assert.equal(turn.timedOut, false);
  assert.match(turn.screenTail, /This API key has expired/);
});

test('#8669 an unchanged screen with no worktree changes stalls instead of waiting out the limit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-8669-idle-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  // #8670: the bypass-permissions warning is now a fatal screen (tested below),
  // so the idle path is exercised with another screen that never changes.
  const host = { spawnPty: async () => fakeChild(CLAUDE_MODEL_PICKER_SCREEN), killPty() {} };
  const turn = await runInteractiveCliTurn({ host, command: 'claude', cwd: dir, answerPath: join(dir, 'answer.json'),
    timeoutMs: 60_000, pollMs: 10, idleMs: 80, hasWorktreeChanges: async () => false });
  assert.equal(turn.stalled, true);
  assert.equal(turn.timedOut, true);
  assert.match(describeTerminalScreen(turn.screenTail), /model picker/);
});

test('#8670 the bypass-permissions warning ends the turn at once with a named screen', async () => {
  assert.match(fatalScreenOf(CLAUDE_BYPASS_SCREEN), /bypass-permissions confirmation/);
  assert.equal(fatalScreenOf('Bypass Permissions mode is on'), null);
  const dir = mkdtempSync(join(tmpdir(), 'orbit-8670-bypass-'));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const writes = [];
  const host = { spawnPty: async () => fakeChild(CLAUDE_BYPASS_SCREEN, { onWrite: data => writes.push(data) }), killPty() {} };
  const started = Date.now();
  const turn = await runInteractiveCliTurn({ host, command: 'claude', cwd: dir, answerPath: join(dir, 'answer.json'),
    timeoutMs: 60_000, pollMs: 10, idleMs: 60_000, hasWorktreeChanges: async () => false });
  assert.ok(Date.now() - started < 5_000);
  assert.match(turn.fatalScreen, /bypass-permissions confirmation/);
  assert.deepEqual(writes, [], 'Orbit never presses "Yes, I accept"');
});

test('#8669 the screen tail keeps 40 redacted lines', () => {
  const text = Array.from({ length: 70 }, (_, i) => `line ${i}`).concat([`token ${SECRET}`]).join('\n');
  const tail = redactedScreenTail(text);
  assert.equal(tail.length, 40);
  assert.equal(tail.at(-2), 'line 69');
  assert.doesNotMatch(tail.join('\n'), /FAKEFIXTUREKEY/);
});

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'orbit-8669-exec-'));
  const git = (...args) => sanitizedGit(dir, args);
  git('init');
  git('config', 'user.email', 'agentic@test.local');
  git('config', 'user.name', 'Agentic Test');
  writeFileSync(join(dir, 'hello.txt'), 'line one\n', 'utf8');
  git('add', '.');
  git('commit', '-m', 'seed');
  cleanups.push(() => {
    try {
      const list = sanitizedGit(dir, ['worktree', 'list', '--porcelain']);
      for (const line of String(list || '').split('\n')) {
        const m = line.match(/^worktree (.+)$/);
        if (m && m[1].includes('.worktrees')) sanitizedGit(dir, ['worktree', 'remove', m[1].trim(), '--force']);
      }
    } catch { /* best effort */ }
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return dir;
}

function unitFor(runner, verification = null) {
  return {
    jobId: 8669 + Math.floor(Math.random() * 100000), modelIndex: 0, runIndex: 0,
    config: { label: runner, provider: runner, model: `${runner}-model`, runner, command: runner, authMode: 'sub' },
    task: { id: 'task-1', prompt: 'Append a line to hello.txt.', verification, files: ['hello.txt'] },
  };
}

function deps(repo, ptyHost, extra = {}) {
  return { __internalAgenticTestPath: true, projectRoot: repo, norm: { verifyTimeoutMs: 30_000 },
    agentic: normalizeAgenticOptions({ cancel_poll_ms: 50 }), contextMode: 'clean', ptyHost, ptyPollMs: 10,
    ensureGrokTrust: async () => {}, ...extra };
}

test('#8669 a stalled Claude code run names its screen and keeps the redacted screen tail', async () => {
  const repo = makeRepo();
  const ptyHost = { spawnPty: async () => fakeChild(CLAUDE_MODEL_PICKER_SCREEN), killPty() {}, resolveCommand: async () => '/opt/bin/claude' };
  const record = await executeAgenticUnit(unitFor('claude'), deps(repo, ptyHost, { ptyIdleMs: 80 }));
  assert.equal(record.outcome, RUN_OUTCOMES.STALLED_TIMEOUT, record.error);
  assert.match(record.terminalReason, /^The Claude CLI stopped at the model picker: its terminal stayed unchanged for 1 s and no worktree files changed\.$/);
  assert.equal(record.error, record.terminalReason);
  const artifact = record.artifacts[0];
  assert.equal(artifact.screen, 'the model picker');
  assert.ok(artifact.screenTail.some(line => /Select a model/.test(line)));
  assert.doesNotMatch(JSON.stringify(record.artifacts), /FAKEFIXTUREKEY/);
});

test('#8670 a Claude run at the bypass-permissions warning fails at once with its name and fix (job #133)', async () => {
  const repo = makeRepo();
  const ptyHost = { spawnPty: async () => fakeChild(CLAUDE_BYPASS_SCREEN), killPty() {}, resolveCommand: async () => '/opt/bin/claude' };
  const started = Date.now();
  const record = await executeAgenticUnit(unitFor('claude'), deps(repo, ptyHost, { ptyIdleMs: 60_000 }));
  assert.ok(Date.now() - started < 30_000, 'no idle wait');
  assert.notEqual(record.outcome, RUN_OUTCOMES.STALLED_TIMEOUT, record.error);
  assert.match(record.terminalReason, /^The Claude CLI stopped at the bypass-permissions confirmation \("Yes, I accept"\), so the agent could not work\. Orbit never accepts that warning for you\./);
  assert.match(record.terminalReason, /--settings/);
  assert.equal(record.artifacts[0].screen, 'the bypass-permissions confirmation');
  assert.doesNotMatch(JSON.stringify(record.artifacts), /FAKEFIXTUREKEY/);
});

test('#8669 an OpenCode run at an expired key fails at once as auth, with the screen kept', async () => {
  const repo = makeRepo();
  const ptyHost = { spawnPty: async () => fakeChild(OPENCODE_EXPIRED_SCREEN), killPty() {}, resolveCommand: async () => '/opt/bin/opencode' };
  const record = await executeAgenticUnit(unitFor('opencode'), deps(repo, ptyHost));
  assert.equal(record.outcome, RUN_OUTCOMES.HARNESS_FAILURE, record.error);
  assert.match(record.terminalReason, /^The OpenCode CLI stopped at an expired API key error \("This API key has expired"\)/);
  assert.ok(record.artifacts[0].screenTail.some(line => /This API key has expired/.test(line)));
});

test('#8669 a verification failure keeps the last 60 redacted lines of the verify output', async () => {
  const repo = makeRepo();
  const ptyHost = {
    async spawnPty(options) {
      const child = fakeChild('');
      setTimeout(() => {
        writeFileSync(join(options.cwd, 'hello.txt'), 'line one\nline two\n', 'utf8');
        writeFileSync(join(options.cwd, '.orbit', 'tmp', 'benchmark-answer.json'), JSON.stringify({ done: true, summary: 'x' }));
      }, 20);
      return child;
    },
    killPty(child) { child.emit('exit', 0); },
    resolveCommand: async () => '/opt/bin/claude',
  };
  const verify = `node -e "for (let i = 0; i < 100; i++) console.log('test line ' + i); console.log('token ${SECRET}'); process.exit(1)"`;
  const record = await executeAgenticUnit(unitFor('claude', verify), deps(repo, ptyHost));
  assert.equal(record.outcome, RUN_OUTCOMES.VERIFICATION_FAILED, record.error);
  const output = record.artifacts.find(artifact => artifact.kind === 'verification-output');
  assert.ok(output, 'verification-output artifact');
  assert.equal(output.lines.length, 60);
  assert.equal(output.lines.at(-2), 'test line 99');
  assert.equal(output.exitCode, 1);
  assert.doesNotMatch(JSON.stringify(record.artifacts), /FAKEFIXTUREKEY/);
});
