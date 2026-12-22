// Prompt #8426 — after Enter, observe the rendered input line. A swallowed
// first Enter gets exactly one more '\r'. The message then settles as
// acknowledged or undelivered, never left at submitted_to_harness.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createLiveAgentMessageService, LIVE_MESSAGE_STATES } from '../src/live-agent-messages.js';
import {
  classifyPtySubmitObservation,
  writePromptAmendmentToPty,
} from '../src/prompt-amendments.js';

function composerPty({ releaseOnAttempt = 1, placeholder = false } = {}) {
  const writes = [];
  let enters = 0;
  const pty = {
    composer: '',
    write(data) {
      writes.push(data);
      if (data === '\r') {
        enters += 1;
        if (enters >= releaseOnAttempt) pty.composer = '';
        return;
      }
      pty.composer = placeholder
        ? '[Pasted ~40 lines]'
        : String(data).replace(/^\x1b\[200~/, '').replace(/\x1b\[201~$/, '');
    },
  };
  return { pty, writes, enters: () => enters };
}

function observedWrite(pty, text, extra = {}) {
  return writePromptAmendmentToPty(pty, text, {
    isSessionLive: () => true,
    hasObservedPaste: () => true,
    readSubmissionSurface: async () => ({
      text: pty.composer ? `› ${pty.composer}` : '› ',
      status: null,
    }),
    ...extra,
  });
}

test('a cleared composer is acknowledged and a still-holding line is not submitted', () => {
  const text = 'Remind the agent to deliver the report';
  assert.equal(classifyPtySubmitObservation({
    text,
    beforeText: `› ${text}`,
    afterText: `older › ${text}\n› `,
  }), 'acknowledged');
  assert.equal(classifyPtySubmitObservation({
    text,
    beforeText: `› ${text}`,
    afterText: `› ${text}`,
    outputSinceSubmit: 'spinner repaint',
  }), 'not-submitted');
  assert.equal(classifyPtySubmitObservation({
    text: 'line one\nline two stays in the paste placeholder',
    beforeText: '[Pasted ~40 lines]',
    afterText: '[Pasted ~40 lines]',
    outputSinceSubmit: 'spinner repaint',
  }), 'not-submitted');
  assert.equal(classifyPtySubmitObservation({
    text,
    beforeText: '',
    afterText: '',
    outputSinceSubmit: 'spinner repaint',
  }), 'pending');
  assert.equal(classifyPtySubmitObservation({
    text,
    beforeText: `› ${text}`,
    afterText: '› ',
    outputSinceSubmit: 'turn.started',
  }), 'acknowledged');
  assert.equal(classifyPtySubmitObservation({
    text,
    beforeText: '',
    afterText: '',
    statusBefore: 'composing',
    statusAfter: 'working',
  }), 'acknowledged');
});

test('a normal answer acknowledges on the first Enter', async () => {
  const harness = composerPty({ releaseOnAttempt: 1 });
  const result = await observedWrite(harness.pty, 'The agent answers on the first Enter');
  assert.equal(result.outcome, 'acknowledged');
  assert.equal(result.attempts, 1);
  assert.equal(harness.enters(), 1);
  assert.equal(harness.writes.filter(value => value === '\r').length, 1);
});

test('a swallowed first Enter is retried once and then acknowledged', async () => {
  const harness = composerPty({ releaseOnAttempt: 2 });
  const started = Date.now();
  const result = await observedWrite(harness.pty, 'The first Enter was swallowed');
  assert.equal(result.outcome, 'acknowledged');
  assert.equal(result.attempts, 2);
  assert.equal(harness.enters(), 2);
  assert.ok(Date.now() - started < 5_000, 'the retry settles inside the observation bound');
});

test('a swallowed Enter that never leaves the input settles undelivered', async () => {
  const harness = composerPty({ releaseOnAttempt: 99 });
  const started = Date.now();
  const result = await observedWrite(harness.pty, 'Still sitting in the composer');
  assert.equal(result.outcome, 'undelivered');
  assert.equal(result.attempts, 2);
  assert.equal(harness.writes.filter(value => value === '\r').length, 2);
  assert.ok(Date.now() - started < 5_000);
});

test('a long multiline paste and an OpenCode placeholder settle from the rendered line', async () => {
  const lines = Array.from({ length: 40 }, (_, index) => `line ${index + 1} keeps its spaces and wraps`);
  const text = lines.join('\n');
  assert.ok(text.length > 900);
  const placeholder = composerPty({ releaseOnAttempt: 2, placeholder: true });
  const held = await observedWrite(placeholder.pty, text);
  assert.equal(held.outcome, 'acknowledged');
  assert.equal(held.attempts, 2);
  const accepted = composerPty({ releaseOnAttempt: 1 });
  const normal = await observedWrite(accepted.pty, text);
  assert.equal(normal.outcome, 'acknowledged');
  assert.equal(normal.attempts, 1);
});

test('an unreadable screen does not send a second Enter', async () => {
  const writes = [];
  const pty = { write(value) { writes.push(value); } };
  const result = await writePromptAmendmentToPty(pty, 'do not guess', {
    isSessionLive: () => true,
    hasObservedPaste: () => true,
    timeoutMs: 40,
    readSubmissionSurface: async () => ({ text: '', status: null }),
  });
  assert.equal(result.outcome, 'undelivered');
  assert.equal(result.attempts, 1);
  assert.equal(writes.filter(value => value === '\r').length, 1);
});

test('live delivery settles acknowledged or undelivered and never rests at submitted', async () => {
  const storageRoot = mkdtempSync(join(tmpdir(), 'orbit-8426-'));
  const swallowed = composerPty({ releaseOnAttempt: 99 });
  const accepted = composerPty({ releaseOnAttempt: 1 });
  const make = (pty) => {
    const entry = {
      sessionId: `session-${pty === swallowed.pty ? 'held' : 'ok'}`,
      queueRowId: 8426,
      slug: 'orbit',
      exitCode: null,
      _harnessInputState: 'working',
      _child: { _ptyChild: pty },
    };
    const service = createLiveAgentMessageService({
      sessions: new Map([[entry.sessionId, entry]]),
      getQueueRow: () => ({ id: 8426, project: 'orbit', status: 'running', content: 'original' }),
      async persistAmendment(_id, _record, { onRecorded }) {
        await onRecorded({ block: 'block', content: 'content' });
        return { ok: true };
      },
      appendTranscript() {},
      storageRoot,
      schedule: () => ({ unref() {} }),
      cancelSchedule() {},
    });
    return { entry, service };
  };
  const held = make(swallowed.pty);
  const ok = make(accepted.pty);
  try {
    const stuck = await held.service.enqueueMessage({ queueRowId: 8426, text: 'finish message still in the box', clientMessageId: 'held' });
    assert.equal(stuck.state, LIVE_MESSAGE_STATES.UNDELIVERED);
    assert.equal(stuck.history.some(item => item.state === LIVE_MESSAGE_STATES.SUBMITTED), false);
    assert.equal(swallowed.enters(), 2);
    const answered = await ok.service.enqueueMessage({ queueRowId: 8426, text: 'finish message the agent accepted', clientMessageId: 'ok' });
    assert.equal(answered.state, LIVE_MESSAGE_STATES.ACKNOWLEDGED);
    assert.equal(answered.history.some(item => item.state === LIVE_MESSAGE_STATES.SUBMITTED), false);
    assert.equal(accepted.enters(), 1);
  } finally {
    held.service.dispose();
    ok.service.dispose();
    rmSync(storageRoot, { recursive: true, force: true });
  }
});
