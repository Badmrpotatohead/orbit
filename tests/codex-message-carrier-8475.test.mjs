// Prompt #8475 — recover the #8401 run-owned file carrier (f305e32bd, 549470ad5)
// onto the #8426 post-Enter observation. The observer judges the short
// reference actually written to the terminal, and a Codex "[Pasted Content ...]"
// composer reads as not-submitted so the existing single retry Enter fires.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  classifyPtySubmitObservation,
  observePtyPasteEcho,
  submitPromptToLivePty,
  writePromptAmendmentToPty,
} from '../src/prompt-amendments.js';

const unwrap = data => String(data).replace(/^\x1b\[200~/, '').replace(/\x1b\[201~$/, '');

function codexEntry(root, { releaseOnEnter = 1, composerFor = unwrap } = {}) {
  const writes = [];
  let enters = 0;
  const pty = {
    composer: '',
    write(data) {
      writes.push(data);
      if (data === '\r') {
        enters += 1;
        if (enters >= releaseOnEnter) pty.composer = '';
        return;
      }
      pty.composer = composerFor(data);
      observePtyPasteEcho(entry, unwrap(data));
    },
  };
  const entry = { runner: 'codex', _executionRoot: root, _child: { _ptyChild: pty } };
  return { entry, pty, writes, enters: () => enters };
}

test('#8401 the shared queued Codex answer/continuation writer uses a file carrier; CLI controls stay literal', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-input-8475-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const h = codexEntry(root);
  await submitPromptToLivePty(h.entry, '/usage', { controlInput: true });
  assert.equal(h.writes[0], '\x1b[200~/usage\x1b[201~');
  assert.equal(existsSync(join(root, '.orbit')), false);
  h.writes.length = 0;
  const answer = 'A complete operator answer with source details. '.repeat(50);
  const result = await submitPromptToLivePty(h.entry, answer);
  const path = /^Read (\.orbit\/tmp\/messages\/[a-f0-9-]+\.md)\.$/.exec(unwrap(h.writes[0]))?.[1];
  assert.ok(path, 'the central answer path sends only a short literal reference');
  assert.equal(readFileSync(join(root, path), 'utf8'), `${answer.trim()}\n`);
  assert.equal(h.writes[1], '\r');
  assert.equal(result.outcome, 'acknowledged');
  const before = h.writes.length;
  await assert.rejects(submitPromptToLivePty(h.entry, ''), /empty/);
  assert.equal(h.writes.length, before);
});

test('#8475 a non-Codex entry keeps the full text and writes no scratch file', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-input-8475-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const h = codexEntry(root);
  h.entry.runner = 'claude';
  const text = 'A long answer for another harness. '.repeat(30).trim();
  await submitPromptToLivePty(h.entry, text);
  assert.equal(unwrap(h.writes[0]), text);
  assert.equal(existsSync(join(root, '.orbit')), false);
});

test('#8475 the submit observer judges the short reference actually written, and retries once', async t => {
  const root = mkdtempSync(join(tmpdir(), 'codex-input-8475-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const h = codexEntry(root, { releaseOnEnter: 2 });
  const text = `FINAL DELIVERY ${'Write the completion report. '.repeat(40)}`.trim();
  assert.ok(text.length > 900 && !text.includes('\n'));
  const result = await submitPromptToLivePty(h.entry, text);
  assert.ok(/^Read \.orbit\/tmp\/messages\//.test(unwrap(h.writes[0])));
  assert.equal(result.outcome, 'acknowledged');
  assert.equal(result.attempts, 2, 'the held short reference reads as not-submitted, not pending');
  assert.equal(h.enters(), 2);
});

test('#8475 a composer showing "[Pasted Content 900 chars]" after Enter is not-submitted and gets exactly one retry Enter', async () => {
  const text = `FINAL DELIVERY ${'Write the completion report. '.repeat(40)}`.trim();
  assert.equal(classifyPtySubmitObservation({
    text,
    beforeText: '› [Pasted Content 900 chars]',
    afterText: '› [Pasted Content 900 chars]',
    outputSinceSubmit: 'spinner repaint',
  }), 'not-submitted');
  assert.equal(classifyPtySubmitObservation({
    text,
    beforeText: '› [Pasted Content 900 chars]',
    afterText: '› ',
    outputSinceSubmit: 'turn.started',
  }), 'acknowledged');

  for (const releaseOnEnter of [2, 99]) {
    let enters = 0;
    const writes = [];
    const pty = {
      composer: '',
      write(data) {
        writes.push(data);
        if (data === '\r') { enters += 1; if (enters >= releaseOnEnter) pty.composer = ''; return; }
        pty.composer = '[Pasted Content 900 chars]';
      },
    };
    const result = await writePromptAmendmentToPty(pty, text, {
      isSessionLive: () => true,
      hasObservedPaste: () => true,
      readSubmissionSurface: async () => ({ text: pty.composer ? `› ${pty.composer}` : '› ', status: null }),
    });
    assert.equal(enters, 2, 'one first Enter and exactly one retry, never a blind extra');
    assert.equal(result.attempts, 2);
    assert.equal(result.outcome, releaseOnEnter === 2 ? 'acknowledged' : 'undelivered');
  }
});

test('#8475 Codex 0.167.0 "• Working (0s • esc to interrupt)" is turn evidence; a held composer is still judged first', () => {
  const text = 'Read .orbit/tmp/messages/ab6b63ad-b2f8-42c3-b66a-5345f97b4783.md.';
  assert.equal(classifyPtySubmitObservation({
    text, beforeText: '› ', afterText: '› Ask Codex to do anything',
    outputSinceSubmit: '\x1b[1m•\x1b[0m Working\x1b[1C(0s\x1b[1C•\x1b[1Cesc\x1b[1Cto\x1b[1Cinterrupt)',
  }), 'acknowledged');
  assert.equal(classifyPtySubmitObservation({
    text, beforeText: '› ', afterText: '› Ask Codex to do anything', outputSinceSubmit: 'spinner repaint',
  }), 'pending');
  assert.equal(classifyPtySubmitObservation({
    text, beforeText: `› ${text}`, afterText: `› ${text}`, outputSinceSubmit: '• Working (3s • esc to interrupt)',
  }), 'not-submitted');
});
