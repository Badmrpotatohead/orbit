import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const fixtureRoot = resolve('.orbit', 'tmp', `prompt-amendment-6127-${randomUUID()}`);
mkdirSync(fixtureRoot, { recursive: true });
writeFileSync(resolve(fixtureRoot, 'config.json'), JSON.stringify({
  projectsRoot: fixtureRoot,
  projects: { orbit: { path: fixtureRoot } },
}));
process.env.ORBIT_CONFIG_DIR = fixtureRoot;

const queue = await import('../src/queue.js');
const { resetConfigCacheForTests } = await import('../src/config.js');
const {
  PROMPT_AMENDMENT_END,
  PROMPT_AMENDMENT_START,
  appendPromptAmendmentDisclosure,
  createPtyPasteEchoObserver,
  extractPromptAmendments,
  observePtyPasteEcho,
  waitForPtyPasteEcho,
  writePromptAmendmentToPty,
} = await import('../src/prompt-amendments.js');
const { createLiveAgentMessageService, LIVE_MESSAGE_STATES } = await import('../src/live-agent-messages.js');
await queue.initQueue();

test.after(() => {
  try { queue.getDb().close(); } catch { /* fixture cleanup */ }
  resetConfigCacheForTests();
  try {
    rmSync(fixtureRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  } catch (error) {
    if (error?.code !== 'EBUSY') throw error;
  }
});

test('PTY delivery yields to the event loop before writing Enter', async () => {
  const writes = [];
  let timerFired = false;
  const pty = { write(value) {
    writes.push(value);
    if (value !== '\r') setImmediate(() => {});
  } };
  setImmediate(() => { timerFired = true; });
  let observed = false;
  const delivery = writePromptAmendmentToPty(pty, 'yield before submit', {
    hasObservedPaste: () => observed,
    isSessionLive: () => true,
    waitForPaste: async ({ hasObservedPaste }) => {
      await new Promise((resolve) => setImmediate(resolve));
      observed = true;
      assert.equal(hasObservedPaste(), true);
    },
  });
  await delivery;
  assert.equal(timerFired, true);
  assert.equal(writes.length, 2);
  assert.equal(writes[1], '\r');
});

test('non-Windows paste receipt ignores unrelated output until the complete split paste is echoed', async () => {
  const echo = createPtyPasteEchoObserver('first line\nsecond line');
  const delivery = waitForPtyPasteEcho({
    isSessionLive: () => true,
    hasObservedPaste: echo.hasObservedPaste,
    waitForOutput: echo.waitForOutput,
    timeoutMs: 100,
  });
  echo.observe('spinner repaint');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(echo.hasObservedPaste(), false, 'unrelated output must not satisfy the receipt');
  echo.observe('first line\nsec');
  echo.observe('ond line');
  await delivery;
  assert.equal(echo.hasObservedPaste(), true);
});

test('PTY paste receipts preserve Unicode when the terminal splits a UTF-8 sequence', () => {
  const echo = createPtyPasteEchoObserver('prefix \u{1F680} suffix');
  const bytes = Buffer.from('prefix \u{1F680} suffix');
  echo.observe(bytes.subarray(0, 9));
  assert.equal(echo.hasObservedPaste(), false);
  echo.observe(bytes.subarray(9));
  assert.equal(echo.hasObservedPaste(), true);
});

test('non-Windows paste receipt reports an uncertain submission when no exact paste echo arrives', async () => {
  const echo = createPtyPasteEchoObserver('must remain unsent');
  await assert.rejects(
    () => waitForPtyPasteEcho({
      isSessionLive: () => true,
      hasObservedPaste: echo.hasObservedPaste,
      waitForOutput: echo.waitForOutput,
      timeoutMs: 1,
    }),
    /did not echo the complete pasted message/,
  );
});

function addRow(status, number) {
  const id = queue.enqueue('orbit', `[Orbit] Prompt #${number} — original assignment\n\nOriginal prompt body.`, null, status);
  queue.getDb().prepare('UPDATE prompts SET prompt_number = ? WHERE id = ?').run(String(number), id);
  return id;
}

function liveEntry(id, writes, onWrite = null) {
  const pty = {
    composer: '',
    write(value) {
      writes.push(value);
      onWrite?.(value);
      if (value !== '\r') {
        pty.composer = value.replace(/^\x1b\[200~/, '').replace(/\x1b\[201~$/, '');
        queueMicrotask(() => {
          entry._agentOutputSequence = Number(entry._agentOutputSequence || 0) + 1;
          observePtyPasteEcho(entry, pty.composer);
        });
        return;
      }
      pty.composer = '';
    },
  };
  const entry = {
    sessionId: `session-${id}`,
    queueRowId: id,
    slug: 'orbit',
    exitCode: null,
    logPath: resolve(fixtureRoot, `q${id}.log`),
    _child: { _ptyChild: pty },
  };
  return entry;
}

function amendmentService(entries, options = {}) {
  const sessions = new Map(entries.map(entry => [entry.sessionId, entry]));
  const service = createLiveAgentMessageService({
    sessions,
    getQueueRow: queue.getById,
    persistAmendment: options.persistAmendment || queue.appendRunningPromptAmendment,
    appendTranscript: options.appendTranscript || (() => {}),
    storageRoot: fixtureRoot,
    schedule() { return { unref() {} }; },
    cancelSchedule() {},
  });
  return { service, sessions };
}

test('running row amendment is delivered, durably appended, attributed, timestamped, and disclosed at completion', async () => {
  const id = addRow('running', 6127);
  const writes = [];
  const transcript = [];
  const entry = liveEntry(id, writes);
  const { service } = amendmentService([entry], {
    appendTranscript(_entry, text) { transcript.push(text); },
  });
  const result = await service.enqueueMessage({
    queueRowId: id,
    text: 'Keep the original API and add the addressed route.',
    actor: 'operator@example.test',
  });

  assert.equal(result.state, LIVE_MESSAGE_STATES.ACKNOWLEDGED);
  assert.equal(writes.length, 2);
  assert.ok(writes[0].startsWith('\x1b[200~'));
  assert.ok(writes[0].endsWith('\x1b[201~'));
  assert.equal(writes[1], '\r');
  assert.equal(transcript.length, 1);
  assert.match(transcript[0], /Orbit message submitted/);
  const row = queue.getById(id);
  assert.match(row.content, /Original prompt body\./);
  assert.match(row.content, new RegExp(PROMPT_AMENDMENT_START));
  assert.match(row.content, new RegExp(`Timestamp: ${result.createdAt.replaceAll('.', '\\.')}`));
  assert.match(row.content, /Sent by: operator@example\.test/);
  assert.match(row.content, /Keep the original API/);
  assert.match(row.content, new RegExp(PROMPT_AMENDMENT_END));
  assert.equal(row.metadata.promptAmendments[0].actor, 'operator@example.test');
  assert.equal(entry._promptContent, '[Orbit] Prompt #6127 — original assignment');
  assert.ok(entry._promptContent.length <= 160);

  const completion = appendPromptAmendmentDisclosure('Agent shipped the change.', row.content);
  assert.match(completion, /Prompt amended mid-run \(1 amendment\)/);
  assert.match(completion, /operator@example\.test/);
  assert.match(completion, /Keep the original API/);
  assert.equal(extractPromptAmendments(row.content).length, 1);
  service.dispose();
});

test('non-running and exited exact sessions refuse amendments without writes or durable changes', async () => {
  const pendingId = addRow('pending', 6128);
  const exitedId = addRow('running', 6129);
  const childExitedId = addRow('running', 6135);
  const writes = [];
  const entry = liveEntry(exitedId, writes);
  entry.exitCode = 0;
  const childExitedEntry = liveEntry(childExitedId, writes);
  childExitedEntry._child.exitCode = 0;
  let persistenceCalls = 0;
  const { service } = amendmentService([entry, childExitedEntry], {
    persistAmendment(...args) { persistenceCalls += 1; return queue.appendRunningPromptAmendment(...args); },
  });
  const pendingBefore = queue.getById(pendingId).content;
  const exitedBefore = queue.getById(exitedId).content;
  const childExitedBefore = queue.getById(childExitedId).content;

  await assert.rejects(() => service.enqueueMessage({ queueRowId: pendingId, text: 'do not write', actor: 'operator' }), { statusCode: 409 });
  await assert.rejects(() => service.enqueueMessage({ queueRowId: exitedId, text: 'do not drop', actor: 'operator' }), /exact live agent session.*exited/);
  await assert.rejects(() => service.enqueueMessage({ queueRowId: childExitedId, text: 'do not drop', actor: 'operator' }), /exact live agent session.*exited/);
  assert.equal(persistenceCalls, 0);
  assert.equal(writes.length, 0);
  assert.equal(queue.getById(pendingId).content, pendingBefore);
  assert.equal(queue.getById(exitedId).content, exitedBefore);
  assert.equal(queue.getById(childExitedId).content, childExitedBefore);
  service.dispose();
});

test('addressing row A cannot write row B and payload control sequences are neutralized', async () => {
  const rowA = addRow('running', 6130);
  const rowB = addRow('running', 6131);
  const writesA = [];
  const writesB = [];
  const { service } = amendmentService([liveEntry(rowA, writesA), liveEntry(rowB, writesB)]);
  const result = await service.enqueueMessage({ queueRowId: rowA, text: 'safe\u001b[2J text\u0003\nsecond line', actor: 'operator\u0007' });

  assert.equal(result.state, LIVE_MESSAGE_STATES.ACKNOWLEDGED);
  assert.equal(writesA.length, 2);
  assert.equal(writesA[1], '\r');
  assert.equal(writesB.length, 0);
  const userPayload = writesA[0].replace(/^\u001b\[200~/, '').replace(/\u001b\[201~$/, '');
  assert.doesNotMatch(userPayload, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/);
  assert.match(userPayload, /safe\[2J text/);
  assert.match(queue.getById(rowA).content, /safe\[2J text/);
  assert.doesNotMatch(queue.getById(rowB).content, /safe\[2J text/);
  service.dispose();
});

test('a PTY write failure rolls back the prompt-of-record mutation', async () => {
  const id = addRow('running', 6132);
  const before = queue.getById(id).content;
  const entry = liveEntry(id, []);
  entry._child._ptyChild.write = () => { throw new Error('PTY closed'); };
  const { service } = amendmentService([entry]);
  const result = await service.enqueueMessage({ queueRowId: id, text: 'must not become durable', actor: 'operator' });
  assert.equal(result.state, LIVE_MESSAGE_STATES.FAILED);
  assert.equal(queue.getById(id).content, before);
  assert.equal(queue.getById(id).metadata?.promptAmendments, undefined);
  service.dispose();
});

test('a PTY exit between paste and submit rolls back without reporting delivery', async () => {
  const id = addRow('running', 6133);
  const writes = [];
  const entry = liveEntry(id, writes, (value) => {
    if (value !== '\r') entry.exitCode = 1;
  });
  const before = queue.getById(id).content;
  const { service } = amendmentService([entry]);
  const result = await service.enqueueMessage({ queueRowId: id, text: 'must not submit after exit', actor: 'operator' });
  assert.equal(result.state, LIVE_MESSAGE_STATES.FAILED);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].endsWith('\x1b[201~'), true);
  assert.equal(queue.getById(id).content, before);
  assert.equal(queue.getById(id).metadata?.promptAmendments, undefined);
  service.dispose();
});

test('queued amendment becomes visibly undelivered when its exact session exits', async () => {
  const id = addRow('running', 6134);
  const writes = [];
  const entry = liveEntry(id, writes);
  entry._harnessInputState = 'slash-menu';
  const { service } = amendmentService([entry]);
  const before = queue.getById(id).content;
  const queued = await service.enqueueMessage({ queueRowId: id, text: 'queued correction', actor: 'operator' });
  assert.equal(queued.state, LIVE_MESSAGE_STATES.QUEUED);
  assert.equal(writes.length, 0);
  entry.exitCode = 0;
  const status = service.getStatus({ queueRowId: id, messageId: queued.id });
  const final = status.lastMessage;
  assert.equal(final.state, LIVE_MESSAGE_STATES.UNDELIVERED);
  assert.equal(status.statusReason, 'session-ended');
  assert.match(final.reason, /exact live agent session exited/);
  assert.equal(final.history.some(item => item.state === LIVE_MESSAGE_STATES.SUBMITTED), false);
  assert.equal(queue.getById(id).content, before);
  service.dispose();
});

test('HTTP and MCP amendment surfaces are authenticated and use the shared delivery service', () => {
  const server = readFileSync(resolve('src/server.js'), 'utf8');
  const mcp = readFileSync(resolve('src/mcp-server.js'), 'utf8');
  assert.match(server, /app\.post\('\/api\/queue\/:id\/amend', requireLocalhostOrToken/);
  assert.match(server, /const liveAgentMessages = createLiveAgentMessageService/);
  assert.match(server, /const injectPromptAmendment = async \(\{ queueRowId, text, actor, clientMessageId, attachmentIds/);
  assert.match(mcp, /name: 'orbit_amend_prompt'/);
  assert.match(mcp, /if \(name === 'orbit_amend_prompt'\)[\s\S]*?injectPromptAmendment\(/);
  assert.match(mcp, /amended: result\.delivered, delivered: result\.delivered/);
  assert.doesNotMatch(readFileSync(resolve('src/prompt-amendments.js'), 'utf8'), /createPromptAmendmentInjector/);
});

