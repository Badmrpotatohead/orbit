import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const testDir = join(tmpdir(), `orbit-codex-hooks-review-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
writeFileSync(
  join(testDir, 'config.json'),
  JSON.stringify({ projectsRoot: testDir, projects: {}, settings: {} }),
);
process.env.ORBIT_CONFIG_DIR = testDir;

const server = await import('../src/server.js');
const queue = await import('../src/queue.js');
const { createIncrementalPtyScanner } = await import('../src/pty-stream-scan-core.js');
await queue.initQueue();

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch { /* best effort */ }
});

const {
  classifyInteractivePtyStallTail,
  isCodexHooksReviewPrompt,
  stripAgentPtyPromptNoise,
} = server;

function interactivePromptEvents(scanner, chunks) {
  return chunks.flatMap((chunk, index) => scanner.push(chunk, index + 1))
    .filter((event) => event.metadata?.kind === 'interactive_prompt');
}

function mountParkPtyAwaitingInput({ activeCodeProcesses, sessionId, queueRowId, wrapped, logs }) {
  const start = serverSource.indexOf('var _parkPtyAwaitingInput =');
  const end = serverSource.indexOf('\n      /**', start);
  assert.ok(start >= 0 && end > start, 'park implementation must remain discoverable in the live PTY path');
  const declaration = serverSource.slice(start, end);
  return Function(
    'activeCodeProcesses',
    'sessionId',
    'queueRowId',
    'wrapped',
    '_lastAnsweredQuestion',
    'queueGetById',
    'queueMarkAwaitingInput',
    'queueClearAwaitingInput',
    'isProcessAlive',
    'log',
    'broadcastDeployEvent',
    `${declaration}\nreturn _parkPtyAwaitingInput;`,
  )(
    activeCodeProcesses,
    sessionId,
    queueRowId,
    wrapped,
    null,
    queue.getById,
    queue.markAwaitingInput,
    queue.clearAwaitingInput,
    () => true,
    (message) => logs.push(message),
    () => {},
  );
}

function codexHooksReviewFixture() {
  return [
    '\x1b[?25l\x1b[2K\rHooks need review\r\n',
    '\x1b[2K\r2 hooks are new or changed\r\n',
    '\x1b[2K\r› 1. Review hooks\r\n',
    '\x1b[2K\r  2. Trust all and continue\r\n',
    '\x1b[2K\r  3. Continue without trusting\r\n',
    '\x1b[5A\x1b[2K\rHooks need review\r\n',
    '\x1b[2K\r2 hooks are new or changed\r\n',
    '\x1b[2K\r› 1. Review hooks\r\n',
    '\x1b[2K\r  2. Trust all and continue\r\n',
    '\x1b[2K\r  3. Continue without trusting\r\n\x1b[?25h',
  ];
}

function codexArrowHooksReviewFixture() {
  return [
    '  Hooks need review\r\n',
    '  2 hooks are new or changed.\r\n',
    '  Hooks can run outside the sandbox after you trust them.\r\n\r\n',
    '❯ 1. Review hooks\r\n',
    '  2. Trust all and continue\r\n',
    "  3. Continue without trusting (hooks won't run)\r\n\r\n",
    '  Press enter to confirm or esc to go back\r\n',
  ];
}

test('Codex hooks-review PTY menu emits the generic auto-answer marker exactly once across redraws', () => {
  const scanner = createIncrementalPtyScanner({ sessionId: 'hooks-redraw', agentLabel: 'codex' });
  const events = interactivePromptEvents(scanner, codexHooksReviewFixture());
  const fired = new Set();
  const sent = [];
  for (const event of events) {
    const { label, once, response } = event.metadata;
    if (once && fired.has(label)) continue;
    fired.add(label);
    sent.push(response);
  }

  assert.deepEqual(sent, ['\x1b[B\r']);
  assert.equal(events.at(-1).metadata.label, 'codex-hooks-review-menu');
  assert.equal(isCodexHooksReviewPrompt(stripAgentPtyPromptNoise(scanner.tail.toString('utf8'))), true);
  assert.doesNotMatch(serverSource, /consumeCodexHooksReviewAutoResponse|createCodexHooksReviewAutoResponderState|_codexHooksReviewAutoState/);
});

test('Codex 0.152.1 arrow hooks-review menu uses Down then Enter, never a numeric response', () => {
  const tail = codexArrowHooksReviewFixture().join('');
  const scanner = createIncrementalPtyScanner({ sessionId: 'hooks-arrow', agentLabel: 'codex' });
  const [match] = interactivePromptEvents(scanner, [tail]).map((event) => event.metadata);
  assert.equal(isCodexHooksReviewPrompt(stripAgentPtyPromptNoise(tail)), true);
  assert.equal(match.response, '\x1b[B\r');
  assert.doesNotMatch(match.response, /^2/);
  assert.equal(classifyInteractivePtyStallTail(tail).kind, 'codex-hooks-review');
});

test('Codex hooks-review matcher is narrow and ignores unknown interactive prompts', () => {
  const unknownPrompt = [
    '\x1b[2K\rTool approval needed\r\n',
    '1. Allow once\r\n',
    '2. Deny\r\n',
    '3. Explain\r\n',
  ].join('');
  const incompleteHooksPrompt = [
    'Hooks need review\n',
    '2 hooks are new or changed\n',
    '1. Review hooks\n',
    '2. Trust all and continue\n',
  ].join('');

  const unknownEvents = interactivePromptEvents(
    createIncrementalPtyScanner({ sessionId: 'unknown', agentLabel: 'codex' }),
    [unknownPrompt],
  );
  const incompleteEvents = interactivePromptEvents(
    createIncrementalPtyScanner({ sessionId: 'incomplete', agentLabel: 'codex' }),
    [incompleteHooksPrompt],
  );
  assert.equal(unknownEvents.length, 0);
  assert.equal(incompleteEvents.length, 0);
  assert.equal(isCodexHooksReviewPrompt(stripAgentPtyPromptNoise(unknownPrompt)), false);

  const classified = classifyInteractivePtyStallTail(unknownPrompt);
  assert.equal(classified.kind, 'unknown-interactive-prompt');
  assert.match(classified.note, /interactive numbered prompt/);
});

test('suppressed hooks auto-answer still parks the PTY and stores needs_input_question', (t) => {
  const project = `orbit-test-${randomUUID()}`;
  const sessionId = `${project}--hooks`;
  const content = `[Orbit] Prompt #5011 - Hooks fallback\ncomplexity: medium\n\nTrigger hooks review.`;
  const enqueued = queue.assignAndEnqueue(project, content, null, 'pending', null, { candidateFactory: () => '5011' });
  const claim = queue.claimPromptForRunner(enqueued.id, { source: 'codex-hooks-review-test' });
  assert.equal(claim.ok, true, JSON.stringify(claim));
  assert.equal(queue.markLaunchRunning(enqueued.id, { pid: 1234, sessionId, runner: 'codex', launchAttemptId: claim.row.launch_attempt_id }), true);

  const fixture = codexArrowHooksReviewFixture().join('').replace(/\r/g, '');
  const scanner = createIncrementalPtyScanner({ sessionId, agentLabel: 'codex' });
  const events = scanner.push(fixture, 1);
  const pending = events.find((event) => event.metadata?.kind === 'menu_pending');
  assert.ok(pending, 'the exact hooks menu must retain the delayed Needs You fallback');
  assert.ok(events.some((event) => event.metadata?.kind === 'interactive_prompt'), 'the auto-answer remains available but is deliberately suppressed in this fixture');

  const wrapped = {};
  const entry = { exitCode: null, _ptyMode: true, _child: wrapped, queueRowId: enqueued.id, pid: 1234, slug: project };
  const logs = [];
  const park = mountParkPtyAwaitingInput({
    activeCodeProcesses: new Map([[sessionId, entry]]),
    sessionId,
    queueRowId: enqueued.id,
    wrapped,
    logs,
  });
  assert.equal(park(pending.metadata.question, fixture, pending.metadata.source), true);
  const parked = queue.getById(enqueued.id);
  assert.equal(parked.status, 'awaiting_input');
  assert.equal(parked.needs_input_question, pending.metadata.question);

  const declinedLogs = [];
  const decline = mountParkPtyAwaitingInput({
    activeCodeProcesses: new Map(),
    sessionId,
    queueRowId: enqueued.id,
    wrapped,
    logs: declinedLogs,
  });
  assert.equal(decline(pending.metadata.question, fixture, pending.metadata.source), false);
  assert.equal(declinedLogs[0], `[agent-pty] q${enqueued.id} session=${sessionId}: park declined predicate=active-entry-present`);
  t.diagnostic(declinedLogs[0]);
});
