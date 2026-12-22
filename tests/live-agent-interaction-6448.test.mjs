import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { formatPromptAmendment } from '../src/prompt-amendments.js';

import {
  LIVE_MESSAGE_STATES,
  createLiveAgentMessageService,
  harnessCapabilities,
  inspectHarnessInput,
  sanitizeAttachmentFilename,
} from '../src/live-agent-messages.js';

function createHarness(name, options = {}) {
  const writes = [];
  const pty = {
    composer: '',
    write(data) {
      if (options.failWrite) throw new Error('PTY exited');
      writes.push(data);
      options.onWrite?.(data);
      if (data !== '\r') {
        const echo = data.replace(/^\x1b\[200~/, '').replace(/\x1b\[201~$/, '');
        pty.composer = echo;
        queueMicrotask(() => {
          entry._agentOutputSequence = Number(entry._agentOutputSequence || 0) + 1;
          if (!options.splitEcho) {
            entry._onPtyOutput?.(echo);
            return;
          }
          const splitAt = Math.max(1, Math.floor(echo.length / 2));
          entry._onPtyOutput?.(echo.slice(0, splitAt));
          queueMicrotask(() => entry._onPtyOutput?.(echo.slice(splitAt)));
        });
        return;
      }
      if (options.swallowEnter) {
        entry._onPtyOutput?.('spinner repaint');
        return;
      }
      pty.composer = '';
    },
  };
  const entry = {
    sessionId: `${name}-session`,
    queueRowId: 6448,
    slug: 'orbit',
    harness: name,
    exitCode: null,
    _harnessInputState: options.inputState || 'working',
    _child: { _ptyChild: pty },
  };
  return { entry, writes };
}

function createFixture(name = 'codex', options = {}) {
  const storageRoot = resolve(tmpdir(), `orbit-live-message-6448-${process.pid}-${Math.random().toString(16).slice(2)}`);
  mkdirSync(storageRoot, { recursive: true });
  const harness = createHarness(name, options);
  const sessions = new Map([[harness.entry.sessionId, harness.entry]]);
  const row = { id: 6448, project: 'orbit', status: 'running', content: 'original' };
  const records = [];
  const broadcasts = [];
  const submittedEventWriteCounts = [];
  const service = createLiveAgentMessageService({
    sessions,
    getQueueRow(id) { return Number(id) === row.id ? row : null; },
    async persistAmendment(id, record, { onRecorded }) {
      const content = `${row.content}\n${record.text}`;
      await onRecorded({ block: options.attributedBlock ? formatPromptAmendment(record) : record.text, content });
      row.content = content;
      records.push(record);
      return { ok: true, content };
    },
    appendTranscript() {},
    broadcast(event) {
      broadcasts.push(event);
      if (event?.message?.state === LIVE_MESSAGE_STATES.ACKNOWLEDGED) submittedEventWriteCounts.push(harness.writes.length);
    },
    storageRoot,
    schedule() { return { unref() {} }; },
    cancelSchedule() {},
  });
  harness.entry._onPtyOutput = (output) => service.observeAgentOutput({ entry: harness.entry, output });
  return { ...harness, sessions, row, records, broadcasts, submittedEventWriteCounts, service, storageRoot };
}

test('#8401 queued Codex delivers full attributed text through a short run-owned file reference', async () => {
  const f = createFixture('codex', { attributedBlock: true });
  f.entry._executionRoot = f.storageRoot;
  try {
    const text = 'Full immutable recovery details. '.repeat(60);
    const m = await f.service.enqueueMessage({ queueRowId: f.row.id, text, actor: 'operator' });
    assert.equal(m.state, LIVE_MESSAGE_STATES.ACKNOWLEDGED);
    const pasted = f.writes[0].replace(/^\x1b\[200~/, '').replace(/\x1b\[201~$/, '');
    assert.equal(pasted, `Read .orbit/tmp/messages/${m.id}.md.`);
    const body = readFileSync(resolve(f.storageRoot, '.orbit/tmp/messages', `${m.id}.md`), 'utf8');
    assert.ok(body.includes(text.trim()));
    assert.match(body, /Sent by: operator/);
    assert.match(body, /Queue row: q6448/);
    assert.equal(f.records[0].text, text.trim(), 'prompt of record retains complete text, not a pointer');
    assert.equal(f.writes[1], '\r', 'Enter follows the exact short-reference echo');
  } finally { f.service.dispose(); rmSync(f.storageRoot, { recursive: true, force: true }); }
});

test('#8475 a ~900-char single-line idle-finish message to a Codex entry writes a short reference, not the full text', async () => {
  const f = createFixture('codex', { attributedBlock: true });
  f.entry._executionRoot = f.storageRoot;
  try {
    const text = `FINAL DELIVERY ${'Write the completion report and deliver it. '.repeat(21)}`.trim();
    assert.ok(text.length >= 900 && !text.includes('\n'));
    const m = await f.service.enqueueMessage({ queueRowId: f.row.id, text, actor: 'Orbit idle finish' });
    assert.equal(m.state, LIVE_MESSAGE_STATES.ACKNOWLEDGED);
    const pasted = f.writes[0].replace(/^\x1b\[200~/, '').replace(/\x1b\[201~$/, '');
    assert.equal(pasted, `Read .orbit/tmp/messages/${m.id}.md.`);
    assert.ok(pasted.length < 100);
    assert.ok(!f.writes.some(value => value.includes('FINAL DELIVERY')), 'the long text never reaches the terminal');
    assert.ok(readFileSync(resolve(f.storageRoot, '.orbit/tmp/messages', `${m.id}.md`), 'utf8').includes(text));
    assert.equal(f.writes.filter(value => value === '\r').length, 1);
  } finally { f.service.dispose(); rmSync(f.storageRoot, { recursive: true, force: true }); }
});

test('#8401 queued Codex refuses linked message scratch before pasting or writing outside its root', async () => {
  const f = createFixture('codex');
  const outside = `${f.storageRoot}-outside`;
  f.entry._executionRoot = f.storageRoot;
  mkdirSync(outside);
  mkdirSync(resolve(f.storageRoot, '.orbit'));
  symlinkSync(outside, resolve(f.storageRoot, '.orbit/tmp'), process.platform === 'win32' ? 'junction' : 'dir');
  try {
    const m = await f.service.enqueueMessage({ queueRowId: f.row.id, text: 'unchanged', actor: 'operator' });
    assert.equal(m.state, LIVE_MESSAGE_STATES.FAILED);
    assert.match(m.reason, /without links/);
    assert.deepEqual(f.writes, []);
    assert.equal(existsSync(resolve(outside, 'messages')), false);
  } finally {
    f.service.dispose(); rmSync(f.storageRoot, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

for (const harnessName of ['CodeWhale', 'Grok', 'Claude', 'Codex', 'OpenCode']) {
  test(`${harnessName} fake PTY submits multiline bracketed paste and acknowledges attributable output`, async () => {
    const fixture = createFixture(harnessName);
    try {
      const message = await fixture.service.enqueueMessage({
        queueRowId: 6448,
        text: 'first line\n/second-line command',
        actor: 'operator',
        clientMessageId: `matrix-${harnessName}`,
      });
      assert.equal(message.state, LIVE_MESSAGE_STATES.ACKNOWLEDGED);
      assert.equal(fixture.writes.length, 2);
      assert.ok(fixture.writes[0].startsWith('\x1b[200~'));
      assert.ok(fixture.writes[0].endsWith('\x1b[201~'));
      assert.equal(fixture.writes[1], '\r');
      assert.doesNotMatch(fixture.writes[0], /\x1b\[201~\r/);
      assert.match(fixture.writes[0], /first line\n\/second-line command/);
      assert.deepEqual(fixture.submittedEventWriteCounts, [2], 'acknowledged state is broadcast only after the submit write');
      assert.equal(fixture.service.observeAgentOutput({ entry: fixture.entry, at: Date.now() + 1, acknowledgement: 'harness response' }).length, 0);
      assert.equal(fixture.service.getStatus({ queueRowId: 6448 }).lastMessage.state, LIVE_MESSAGE_STATES.ACKNOWLEDGED);
    } finally { fixture.service.dispose(); rmSync(fixture.storageRoot, { recursive: true, force: true }); }
  });
}

test('unsafe modal and slash-menu states queue without sending Enter, then flush exactly once at a safe boundary', async () => {
  const fixture = createFixture('codex', { inputState: 'slash-menu' });
  try {
    const first = await fixture.service.enqueueMessage({ queueRowId: 6448, text: 'do not hit the menu', clientMessageId: 'safe-boundary' });
    assert.equal(first.state, LIVE_MESSAGE_STATES.QUEUED);
    assert.equal(fixture.writes.length, 0);
    fixture.entry._harnessInputState = 'working';
    await fixture.service.flushQueued(6448);
    await fixture.service.flushQueued(6448);
    assert.equal(fixture.writes.length, 2);
    assert.equal(fixture.writes[1], '\r');
    assert.equal(fixture.service.getStatus({ queueRowId: 6448 }).lastMessage.state, LIVE_MESSAGE_STATES.ACKNOWLEDGED);
  } finally { fixture.service.dispose(); rmSync(fixture.storageRoot, { recursive: true, force: true }); }
});

test('client message IDs prevent duplicate submission across reconnect retries', async () => {
  const fixture = createFixture('claude');
  try {
    const one = await fixture.service.enqueueMessage({ queueRowId: 6448, text: 'once', clientMessageId: 'stable-id' });
    const two = await fixture.service.enqueueMessage({ queueRowId: 6448, text: 'once', clientMessageId: 'stable-id' });
    assert.equal(one.id, two.id);
    assert.equal(fixture.writes.length, 2);
    assert.equal(fixture.writes[1], '\r');
    assert.equal(fixture.records.length, 1);
  } finally { fixture.service.dispose(); rmSync(fixture.storageRoot, { recursive: true, force: true }); }
});

test('spinner output while the input line still holds the text is not acknowledgement', async () => {
  const fixture = createFixture('codex', { swallowEnter: true });
  try {
    const message = await fixture.service.enqueueMessage({ queueRowId: 6448, text: 'wait for protocol evidence', clientMessageId: 'no-false-ack' });
    assert.equal(message.state, LIVE_MESSAGE_STATES.UNDELIVERED);
    assert.notEqual(message.state, LIVE_MESSAGE_STATES.SUBMITTED);
    assert.equal(fixture.writes.filter(value => value === '\r').length, 2);
    assert.equal(fixture.service.observeAgentOutput({ entry: fixture.entry, output: 'spinner repaint', at: Date.now() + 1 }).length, 0);
    assert.equal(fixture.service.getStatus({ queueRowId: 6448 }).lastMessage.state, LIVE_MESSAGE_STATES.UNDELIVERED);
  } finally { fixture.service.dispose(); rmSync(fixture.storageRoot, { recursive: true, force: true }); }
});

test('concurrent sends serialize complete paste-and-Enter pairs in message order', async () => {
  const fixture = createFixture('codex');
  try {
    const sent = await Promise.all([
      fixture.service.enqueueMessage({ queueRowId: 6448, text: 'first long\nmessage', clientMessageId: 'ordered-1' }),
      fixture.service.enqueueMessage({ queueRowId: 6448, text: 'second \u{1F680} message', clientMessageId: 'ordered-2' }),
      fixture.service.enqueueMessage({ queueRowId: 6448, text: 'third message', clientMessageId: 'ordered-3' }),
    ]);
    assert.deepEqual(sent.map(message => message.state), [LIVE_MESSAGE_STATES.ACKNOWLEDGED, LIVE_MESSAGE_STATES.ACKNOWLEDGED, LIVE_MESSAGE_STATES.ACKNOWLEDGED]);
    assert.deepEqual(fixture.writes.map(value => value === '\r' ? value : value.replace(/^\x1b\[200~/, '').replace(/\x1b\[201~$/, '')), [
      'first long\nmessage', '\r', 'second \u{1F680} message', '\r', 'third message', '\r',
    ]);
    assert.deepEqual(fixture.records.map(record => record.text), ['first long\nmessage', 'second \u{1F680} message', 'third message']);
  } finally { fixture.service.dispose(); rmSync(fixture.storageRoot, { recursive: true, force: true }); }
});

test('a roughly incident-sized Unicode multiline paste submits only after its split echo is complete', async () => {
  const fixture = createFixture('codex', { splitEcho: true });
  const longMessage = Array.from({ length: 25 }, (_, index) => `line ${index + 1}: coordinate \u{1F680} delivery without losing order`).join('\n');
  try {
    const message = await fixture.service.enqueueMessage({ queueRowId: 6448, text: longMessage, clientMessageId: 'long-split-echo' });
    assert.ok(longMessage.length > 1_000 && longMessage.length < 1_500, 'fixture matches the observed amendment scale');
    assert.equal(message.state, LIVE_MESSAGE_STATES.ACKNOWLEDGED);
    assert.equal(fixture.writes.length, 2);
    assert.match(fixture.writes[0], /line 1: coordinate \u{1F680}/u);
    assert.equal(fixture.writes[1], '\r');
  } finally { fixture.service.dispose(); rmSync(fixture.storageRoot, { recursive: true, force: true }); }
});

test('session replacement after a paste write fails without Enter or an automatic retry', async () => {
  let fixture;
  fixture = createFixture('codex', {
    onWrite(data) {
      if (data === '\r') return;
      const replacement = { ...fixture.entry, sessionId: 'replacement-session' };
      fixture.sessions.set(fixture.entry.sessionId, replacement);
    },
  });
  try {
    const message = await fixture.service.enqueueMessage({ queueRowId: 6448, text: 'do not duplicate after replacement', clientMessageId: 'replaced' });
    assert.equal(message.state, LIVE_MESSAGE_STATES.FAILED);
    assert.equal(fixture.writes.length, 1);
    assert.notEqual(fixture.writes[0], '\r');
    assert.equal(fixture.records.length, 0);
    assert.match(message.reason, /session exited before the submit key|replaced/i);
  } finally { fixture.service.dispose(); rmSync(fixture.storageRoot, { recursive: true, force: true }); }
});

test('harness exit during delivery fails without recording a false delivered state', async () => {
  const fixture = createFixture('opencode', { failWrite: true });
  try {
    const message = await fixture.service.enqueueMessage({ queueRowId: 6448, text: 'will fail', clientMessageId: 'exit' });
    assert.equal(message.state, LIVE_MESSAGE_STATES.FAILED);
    assert.equal(fixture.records.length, 0);
    assert.match(message.reason, /PTY exited/);
    assert.equal(message.history.some(item => item.state === LIVE_MESSAGE_STATES.DELIVERED), false);
  } finally { fixture.service.dispose(); rmSync(fixture.storageRoot, { recursive: true, force: true }); }
});

test('harness exit between paste and submit fails without claiming submission', async () => {
  const fixture = createFixture('opencode', {
    onWrite(data) {
      if (data !== '\r') fixture.entry.exitCode = 1;
    },
  });
  try {
    const message = await fixture.service.enqueueMessage({ queueRowId: 6448, text: 'exit after paste', clientMessageId: 'exit-between-writes' });
    assert.equal(message.state, LIVE_MESSAGE_STATES.FAILED);
    assert.equal(fixture.writes.length, 1);
    assert.ok(fixture.writes[0].endsWith('\x1b[201~'));
    assert.equal(fixture.records.length, 0);
    assert.match(message.reason, /exited before the submit key/);
    assert.equal(message.history.some(item => item.state === LIVE_MESSAGE_STATES.SUBMITTED), false);
    assert.deepEqual(fixture.submittedEventWriteCounts, []);
  } finally { fixture.service.dispose(); rmSync(fixture.storageRoot, { recursive: true, force: true }); }
});

test('attachments stay in a bounded managed directory, sanitize names, carry metadata, and clean up', async () => {
  const fixture = createFixture('claude');
  try {
    const attachment = fixture.service.storeAttachment({
      queueRowId: 6448, sessionId: '../claude-session', originalName: '../../unsafe:name.txt', mimeType: 'text/plain', buffer: Buffer.from('hello'),
    });
    assert.equal(attachment.originalName, 'unsafe_name.txt');
    assert.ok(attachment.path.startsWith(fixture.storageRoot));
    assert.ok(existsSync(attachment.path));
    const message = await fixture.service.enqueueMessage({ queueRowId: 6448, text: 'read this', attachmentIds: [attachment.id], clientMessageId: 'attachment' });
    assert.equal(message.state, LIVE_MESSAGE_STATES.ACKNOWLEDGED);
    assert.match(fixture.writes[0], /Attachments \(managed local paths/);
    assert.match(fixture.writes[0], /text\/plain, 5 bytes/);
    assert.doesNotMatch(fixture.writes[0], /aGVsbG8=/);
    assert.equal(fixture.service.cleanupAttachments(Date.now() + 1), 1);
    assert.equal(existsSync(attachment.path), false);
    assert.equal(sanitizeAttachmentFilename('..\\bad?.png'), 'bad_.png');
  } finally { fixture.service.dispose(); rmSync(fixture.storageRoot, { recursive: true, force: true }); }
});

test('unsupported images are rejected before PTY submission instead of silently discarded', async () => {
  const fixture = createFixture('grok');
  try {
    const image = fixture.service.storeAttachment({ queueRowId: 6448, sessionId: fixture.entry.sessionId, originalName: 'screen.png', mimeType: 'image/png', buffer: Buffer.from('png') });
    await assert.rejects(() => fixture.service.enqueueMessage({ queueRowId: 6448, text: 'inspect', attachmentIds: [image.id] }), /cannot consume image/);
    assert.equal(fixture.writes.length, 0);
    assert.equal(harnessCapabilities('grok').images, false);
    assert.equal(harnessCapabilities('codex').images, true);
  } finally { fixture.service.dispose(); rmSync(fixture.storageRoot, { recursive: true, force: true }); }
});

test('permissions use a dedicated adapter action and locked policy reports restart requirement', () => {
  const fixture = createFixture('claude');
  try {
    const actions = [];
    fixture.entry._awaitingPermission = true;
    fixture.entry._permissionAction = action => actions.push(action);
    assert.equal(inspectHarnessInput(fixture.entry).accepting, false);
    assert.equal(fixture.service.permissionAction({ queueRowId: 6448, action: 'approve' }).ok, true);
    assert.deepEqual(actions, ['approve']);
    fixture.entry._awaitingPermission = true;
    fixture.entry._permissionRestartRequired = true;
    const locked = fixture.service.permissionAction({ queueRowId: 6448, action: 'approve' });
    assert.equal(locked.restartRequired, true);
    assert.match(locked.error, /runtime policy is locked/i);
  } finally { fixture.service.dispose(); rmSync(fixture.storageRoot, { recursive: true, force: true }); }
});

test('desktop CLI statically exposes transcript, reset, diagnostics, attachments, direct input, and stable resize contracts', () => {
  const dashboard = readFileSync(resolve('src/dashboard.html'), 'utf8');
  const css = readFileSync(resolve('src/dashboard.css'), 'utf8');
  const server = readFileSync(resolve('src/server.js'), 'utf8');
  assert.match(dashboard, />Interactive Terminal</);
  assert.match(dashboard, />Transcript</);
  assert.match(dashboard, />Reset display</);
  assert.match(dashboard, /Message Agent/);
  assert.match(dashboard, /ondrop="_pdCliDropAttachments/);
  assert.match(dashboard, /onpaste="_pdCliPasteAttachment/);
  assert.match(dashboard, /if \(!text\) event\.preventDefault\(\)/);
  assert.match(dashboard, /entry\.term\.onData\(\(data\)/);
  assert.match(dashboard, /type: 'input', data/);
  assert.match(dashboard, /type: 'input-state', data: \{ state \}/);
  assert.match(dashboard, /slash-menu/);
  assert.match(dashboard, /new ResizeObserver/);
  assert.match(dashboard, /proposeDimensions/);
  assert.match(dashboard, /type: 'resize', data: \{ cols, rows \}/);
  assert.match(dashboard, /offsetParent === null/);
  assert.match(dashboard, /\?1000l.*\?2004l.*\?1049l/);
  assert.match(dashboard, /Terminal connection/);
  assert.match(dashboard, /Harness acknowledgement/);
  assert.match(css, /\.pd-cli-transcript/);
  assert.match(css, /\.pw-cli-terminal-host:focus-within/);
  assert.match(server, /live-message-attachments/);
  assert.match(server, /live-message-status/);
  assert.match(server, /live-permission/);
  assert.match(server, /live-permission-restart/);
  assert.match(server, /msg\.type === 'input-state'/);
});
