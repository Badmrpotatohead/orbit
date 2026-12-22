import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { buildNeedsYouInventory } from '../src/needs-you.js';
import { detectClaudeApprovalPrompt, detectInteractivePrompt } from '../src/pty-stream-scan-core.js';
import { isTerminalReport } from '../src/pty-terminal-reports.js';
import {
  PERMISSION_LONG_WAIT_MS, permissionLongWaitMessage, scheduleLongWaitNotice,
} from '../src/permission-ask-wait.js';

// A dcg "ask" renders as Claude Code's tool-permission dialog on the run's terminal.
const DCG_ASK_SCREEN = [
  '╭──────────────────────────────────────────────╮',
  '│ Bash command                                 │',
  '│                                              │',
  '│   git branch -D run/q99                      │',
  '│   Delete a branch                            │',
  '│                                              │',
  '│ Do you want to proceed?                      │',
  '│ ❯ 1. Yes                                     │',
  '│   2. Yes, and don\'t ask again               │',
  '│   3. No, and tell Claude what to do instead  │',
  '╰──────────────────────────────────────────────╯',
].join('\n');

test('#8557 a recorded permission dialog names the command it waits on', () => {
  const question = detectClaudeApprovalPrompt(DCG_ASK_SCREEN);
  assert.match(question, /^Waiting for you: git branch -D run\/q99/);
});

test('#8557 no auto-responder rule answers a permission dialog', () => {
  assert.equal(detectInteractivePrompt(DCG_ASK_SCREEN), null);
});

test('#8557 a parked permission ask is a Needs You item with Allow / Deny, not a free-text box', () => {
  const question = detectClaudeApprovalPrompt(DCG_ASK_SCREEN);
  const inventory = buildNeedsYouInventory({
    rows: [{
      id: 7, project: 'orbit', status: 'awaiting_input', prompt_number: '8557',
      content: '[Orbit] Prompt #8557 — fixture', created_at: '2026-11-23T00:00:00.000Z',
      needs_input_question: question,
    }],
    incidents: [], salvageRefsByProject: {}, now: Date.parse('2026-11-23T00:05:00.000Z'),
  });
  const item = inventory.needsYou.find(entry => entry.kind === 'awaiting_input');
  assert.ok(item, 'the parked ask appears in Needs You');
  assert.deepEqual(item.actions.map(action => action.type), ['permission-allow', 'permission-deny', 'cancel']);
  assert.equal(item.actions[0].queueRowId, 7);
});

test('#8557 attach, refocus and resize replies from the terminal emulator are not input', () => {
  for (const report of ['\x1b[I', '\x1b[O', '\x1b[?1;2c', '\x1b[24;80R', '\x1b[8;30;120t']) {
    assert.equal(isTerminalReport(report), true, JSON.stringify(report));
  }
  for (const typed of ['1', '\x1b', '2', 'y\r', '']) {
    assert.equal(isTerminalReport(typed), false, JSON.stringify(typed));
  }
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  assert.match(server, /if \(isTerminalReport\(msg\.data\)\) return;\s*\n\s*ptyProc\.write\(msg\.data\);/);
});

test('#8557 the answer route matches the exact row, live PTY and question, and 409s otherwise', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = server.indexOf("app.post('/api/queue/:id/permission-answer'");
  const route = server.slice(start, server.indexOf("app.post('/api/queue/:id/resume-usage'", start));
  assert.match(route, /requireLocalhostOrToken/);
  assert.match(route, /question !== parked\)[\s\S]{0,120}status\(409\)/);
  assert.match(route, /_awaitingInput === true && !candidate\?\._tombstoned/);
  assert.match(route, /pty\.write\(decision === 'allow' \? '1' : '\\x1b'\)/);
  assert.equal((route.match(/\.write\(/g) || []).length, 1, 'the only PTY write is the explicit answer');
});

test('#8557 a two-hour wait sends exactly one notice and never answers', () => {
  const timers = [];
  const sent = [];
  let waiting = true;
  scheduleLongWaitNotice({
    question: 'Waiting for you: git branch -D run/q99',
    stillWaiting: () => waiting,
    notify: () => sent.push(permissionLongWaitMessage({ project: 'orbit', promptNumber: '8557', question: 'Waiting for you: git branch -D run/q99' })),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return {}; },
    clearTimer: () => {},
  });
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, PERMISSION_LONG_WAIT_MS);
  assert.equal(PERMISSION_LONG_WAIT_MS, 7200000);
  timers[0].fn();
  timers[0].fn();
  assert.deepEqual(sent, ['orbit #8557 has been waiting 2h on: git branch -D run/q99']);
});

test('#8557 an answered, replaced or non-permission wait sends no notice', () => {
  const fire = (opts) => {
    const timers = []; let n = 0;
    const cancel = scheduleLongWaitNotice({ notify: () => { n += 1; }, setTimer: fn => { timers.push(fn); return {}; }, clearTimer: () => {}, ...opts });
    timers.forEach(fn => fn());
    return { n, cancel };
  };
  assert.equal(fire({ question: 'Waiting for you: x', stillWaiting: () => false }).n, 0);
  assert.equal(fire({ question: 'Ship blue or green?', stillWaiting: () => true }).n, 0);
  let cancelled = false; const timers = [];
  const cancel = scheduleLongWaitNotice({ question: 'Waiting for you: x', stillWaiting: () => true, notify: () => { throw new Error('sent'); },
    setTimer: fn => { timers.push(fn); return {}; }, clearTimer: () => { cancelled = true; } });
  cancel(); timers.forEach(fn => fn());
  assert.equal(cancelled, true);
});
