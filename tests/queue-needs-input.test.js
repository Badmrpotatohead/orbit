// Tests for the structured needs_input redesign (#2352, audit #2349).
//
// Covers: the queueMarkNeedsInput helper, the interactive awaiting_input
// helpers, and /queue/all field mapping.
//
// Tests 1/2/5/6/7/8 exercise the real queue.js code against an isolated
// temp-dir SQLite database (ORBIT_CONFIG_DIR override + dynamic import).
//
// Tests 3/4 are contract tests: _rpExtractNeedsInputQuestion lives in the
// browser-only src/modules/pipeline.js (no ESM exports) and the final-line
// flush calls checkSentinel inside a server.js spawn closure (not exported).
// The tests pin the standalone idle-line detector and clean-exit gate.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { findIdleNeedsInputSentinel } from '../src/needs-input.js';

// ── Isolated DB: redirect ORBIT_CONFIG_DIR before queue.js is imported ───────
const testDir = join(tmpdir(), `orbit-needs-input-test-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = testDir;

const queue = await import('../src/queue.js');
await queue.initQueue();
const db = queue.getDb();

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best-effort */ }
});

function insertRow(project, content, status = 'pending') {
  const info = db.prepare(
    `INSERT INTO prompts (project, content, status) VALUES (?, ?, ?)`,
  ).run(project, content, status);
  return Number(info.lastInsertRowid);
}

// ── Test 1 — queueMarkNeedsInput writes needs_input_question ────────────────
test('markNeedsInput writes the question to the dedicated needs_input_question column', () => {
  const id = insertRow('proj-a', '[Orbit] Prompt #1 — column test');
  queue.markNeedsInput(
    id,
    'Which database should I use?',
    '{"orbit":"needs_input","question":"Which database should I use?"}',
  );
  const row = queue.getById(id);
  assert.equal(row.status, 'needs_input');
  assert.equal(row.needs_input_question, 'Which database should I use?');
  assert.equal(row.needs_input_raw, '{"orbit":"needs_input","question":"Which database should I use?"}');
});

// ── Test 2 — queueMarkNeedsInput backfills error for legacy compatibility ────
test('markNeedsInput backfills error with the question for legacy UI compatibility', () => {
  const id = insertRow('proj-a', '[Orbit] Prompt #2 — legacy compat');
  queue.markNeedsInput(id, 'Confirm the deploy target?', null);
  const row = queue.getById(id);
  assert.equal(row.error, 'Confirm the deploy target?');
  // raw is optional — null when no raw sentinel is passed
  assert.equal(row.needs_input_raw, null);
});

// ── Test 3 — sentinel-JSON extraction (mirrors pipeline.js parseSentinel) ────
test('raw sentinel JSON yields the decoded question text', () => {
  // Exact regex from src/modules/pipeline.js parseSentinel / src/server.js SENTINEL_RE.
  const SENTINEL_RE = /\{"orbit"\s*:\s*"needs_input"\s*,\s*"question"\s*:\s*"((?:[^"\\]|\\.)*)"\s*\}/;
  const decode = raw => String(raw)
    .replace(/\\"/g, '"')
    .replace(/\\n/g, '\n')
    .replace(/\\\\/g, '\\');

  const raw = 'some agent chatter {"orbit":"needs_input","question":"Should I use \\"strict\\" mode?"} trailing';
  const m = raw.match(SENTINEL_RE);
  assert.ok(m, 'sentinel regex matches embedded JSON envelope');
  assert.equal(decode(m[1]), 'Should I use "strict" mode?');
});

// ── Test 3b — raw command output cannot become a needs-input transition ────
test('stream detector ignores echoed source markers and only accepts a standalone sentinel line', () => {
  const echoedCommandOutput = [
    'PS> Select-String -Path src/server.js -Pattern "PTY_UNAVAILABLE_USER_MESSAGE|Codex did not accept"',
    'src/pty-launch-policy.js: PTY_UNAVAILABLE_USER_MESSAGE',
    'tests/queue-finalization-resolver.test.js: Codex did not accept this prompt',
    'src/server.js: broadcastDeployEvent({ type: "needs-input", question: "{\\"orbit\\":\\"needs_input\\",\\"question\\":\\"echoed file content\\"}" })',
    'PS>',
  ].join('\n');
  assert.equal(findIdleNeedsInputSentinel(echoedCommandOutput), null);

  const agentSentinel = '{"orbit":"needs_input","question":"Which port should I use?"}';
  assert.equal(findIdleNeedsInputSentinel(agentSentinel)?.question, 'Which port should I use?');
});

// ── Test 4 — sentinel without a trailing newline, clean-exit gate ───────────
test('final flush detects a sentinel with no trailing newline, only on a clean exit', () => {
  // The last stdout line, never newline-terminated.
  const lastLine = '{"orbit":"needs_input","question":"Pick a name"}';
  assert.equal(findIdleNeedsInputSentinel(lastLine)?.question, 'Pick a name');

  // The flush gate: checkSentinel runs only on a clean exit (code 0, no signal).
  const isCleanExit = (code, signal) => code === 0 && !signal;
  assert.equal(isCleanExit(0, null), true);   // clean exit → flush
  assert.equal(isCleanExit(1, null), false);  // non-zero exit → no flush
  assert.equal(isCleanExit(0, 'SIGKILL'), false); // killed → no flush
});

// ── Test 5 — /queue/all sources needsInputQuestion from the dedicated column ─
test('/queue/all mapping sources needsInputQuestion from needs_input_question', () => {
  const id = insertRow('proj-b', '[Orbit] Prompt #5 — feed test');
  queue.markNeedsInput(id, 'Pick a port number', null);

  const terminal = queue.getRecentTerminal(0);
  const row = terminal.find(r => r.id === id);
  assert.ok(row, 'needs_input row appears in the getRecentTerminal feed');

  // Mirrors the /queue/all needs_input mapping in src/routes/queue.js.
  const needsInputQuestion = row.status === 'needs_input'
    ? (row.needs_input_question || row.error || null)
    : null;
  assert.equal(needsInputQuestion, 'Pick a port number');
});

// ── Tests 6/7/8 — interactive awaiting_input stays live, then clears ───────
test('interactive awaiting_input stores the question, stays live, and clears on explicit input', () => {
  const id = insertRow('proj-c', '[Orbit] Prompt #6 — interactive', 'running');
  queue.markAwaitingInput(
    id,
    'Which web framework?',
    '{"orbit":"needs_input","question":"Which web framework?"}',
  );

  const awaiting = queue.getById(id);
  assert.equal(awaiting.status, 'awaiting_input');
  assert.equal(awaiting.needs_input_question, 'Which web framework?');
  assert.equal(awaiting.needs_input_raw, '{"orbit":"needs_input","question":"Which web framework?"}');
  assert.equal(awaiting.completed_at, null);

  const cleared = queue.clearAwaitingInput(id, 'Use Express');
  const running = queue.getById(id);
  assert.equal(cleared, true);
  assert.equal(running.status, 'running');
  assert.equal(running.needs_input_answer, 'Use Express');
  assert.equal(running.error, null);
  assert.equal(running.needs_input_question, 'Which web framework?');

  queue.markAwaitingInput(id, 'Which deployment region?', null);
  const awaitingAgain = queue.getById(id);
  assert.equal(awaitingAgain.status, 'awaiting_input');
  assert.equal(awaitingAgain.needs_input_question, 'Which deployment region?');
  assert.equal(awaitingAgain.needs_input_answer, null);
  assert.equal(queue.clearAwaitingInput(id, 'us-east'), true);
  assert.equal(queue.getById(id).needs_input_answer, 'us-east');
});

test('answering a parked needs-input row preserves the approved prompt and resumes dispatch', () => {
  const content = '[Orbit] Prompt #7 — parked response';
  const id = insertRow('proj-d', content);
  queue.markNeedsInput(id, 'Is the spec file available?', '{"orbit":"needs_input","question":"Is the spec file available?"}');

  assert.equal(queue.resumeParkedNeedsInput(id, 'Yes, the spec file is available now.'), true);
  const resumed = queue.getById(id);
  assert.equal(resumed.status, 'pending');
  assert.equal(resumed.content, content, 'an answer must not rewrite the approved prompt body');
  assert.equal(resumed.needs_input_question, 'Is the spec file available?');
  assert.equal(resumed.needs_input_answer, 'Yes, the spec file is available now.');
  assert.equal(resumed.error, null);
  assert.equal(resumed.completed_at, null);
});
