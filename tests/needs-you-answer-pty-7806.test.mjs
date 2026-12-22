// Prompt #7806 — Needs You answers, usage-block resumes, and provider
// fallback continuations must submit through the shared paste-then-Enter
// writer instead of writing text and '\r' in one chunk.
//
// The fake PTY below deliberately models the Codex failure the prompt names:
// it is strict, so a single write carrying text and the Enter key is stored as
// pasted data and NEVER submits. A permissive mock that treats "text\r" in one
// chunk as submitted cannot pass this file.

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

import {
  observePtyPasteEcho,
  submitPromptToLivePty,
} from '../src/prompt-amendments.js';

const BRACKETED_PASTE_START = '\u001b[200~';
const BRACKETED_PASTE_END = '\u001b[201~';

function createCodexStyleTui() {
  const writes = [];
  const submissions = [];
  let composer = '';
  let onOutput = null;
  const emit = (chunk) => { onOutput?.(chunk); };
  return {
    writes,
    submissions,
    get composer() { return composer; },
    setOutputHandler(handler) { onOutput = handler; },
    write(data) {
      const value = String(data);
      writes.push(value);
      if (value === '\r') {
        if (composer.length) submissions.push(composer);
        composer = '';
        emit('\r\n');
        return;
      }
      // A Codex-style TUI reads a whole chunk as pasted data: an embedded
      // carriage return never reaches the key handler, so "text\r" in one
      // write must not submit here.
      const pasted = value.startsWith(BRACKETED_PASTE_START) && value.endsWith(BRACKETED_PASTE_END)
        ? value.slice(BRACKETED_PASTE_START.length, -BRACKETED_PASTE_END.length)
        : value;
      composer += pasted;
      emit(pasted);
    },
  };
}

function liveEntry(tui) {
  const entry = {
    queueRowId: 12391,
    slug: 'orbit',
    exitCode: null,
    _awaitingInput: true,
    _child: { _ptyChild: tui },
  };
  tui.setOutputHandler((chunk) => observePtyPasteEcho(entry, chunk));
  return entry;
}

test('a Codex-style TUI submits a Needs You answer with a separate Enter', async () => {
  const tui = createCodexStyleTui();
  const entry = liveEntry(tui);
  await submitPromptToLivePty(entry, 'Use the existing Apollo route inventory.', {
    pty: tui,
    isSessionLive: () => entry._awaitingInput === true && entry.exitCode == null,
  });
  assert.equal(tui.writes.length, 2);
  assert.ok(tui.writes[0].startsWith(BRACKETED_PASTE_START));
  assert.ok(tui.writes[0].endsWith(BRACKETED_PASTE_END));
  assert.equal(tui.writes[1], '\r');
  assert.deepEqual(tui.submissions, ['Use the existing Apollo route inventory.']);
});

test('a multi-line answer is one paste and one submit, never extra submissions', async () => {
  const tui = createCodexStyleTui();
  const entry = liveEntry(tui);
  const answer = 'Keep the approved prompt.\n/second-line command';
  await submitPromptToLivePty(entry, answer, { pty: tui, isSessionLive: () => true });
  assert.equal(tui.writes.length, 2);
  assert.equal(tui.writes[1], '\r');
  assert.deepEqual(tui.submissions, [answer]);
});

test('the retired one-chunk answer write is pasted data, not a submission, on a Codex-style TUI', () => {
  const tui = createCodexStyleTui();
  tui.write('Use the existing Apollo route inventory.\r');
  assert.equal(tui.writes.length, 1);
  assert.deepEqual(tui.submissions, [], 'strict fake must reject the one-chunk text+Enter write');
  assert.equal(tui.composer, 'Use the existing Apollo route inventory.\r');
});

test('Windows submission does not depend on a literal paste echo', { skip: process.platform !== 'win32' }, async () => {
  const tui = createCodexStyleTui();
  const entry = liveEntry(tui);
  tui.setOutputHandler(() => {});
  await submitPromptToLivePty(entry, 'ConPTY renders cursor movements instead of literal spaces', {
    pty: tui,
    isSessionLive: () => true,
    timeoutMs: 5,
  });
  assert.equal(tui.writes.length, 2);
  assert.equal(tui.writes[0].endsWith(BRACKETED_PASTE_END), true);
  assert.deepEqual(tui.submissions, ['ConPTY renders cursor movements instead of literal spaces']);
});

test('a session that exits between the paste and the submit key gets no Enter', async () => {
  const tui = createCodexStyleTui();
  const entry = { exitCode: null, _awaitingInput: true, _child: { _ptyChild: tui } };
  tui.setOutputHandler((chunk) => {
    observePtyPasteEcho(entry, chunk);
    entry.exitCode = 1;
  });
  await assert.rejects(
    () => submitPromptToLivePty(entry, 'must not submit after exit', {
      pty: tui,
      isSessionLive: () => entry.exitCode == null,
    }),
    /exited before the submit key/,
  );
  assert.equal(tui.writes.length, 1);
  assert.deepEqual(tui.submissions, []);
});

test('the Needs You answer, resume-usage, and fallback continuation paths use the shared writer', () => {
  const server = readFileSync(resolve('src/server.js'), 'utf8');
  const answerStart = server.indexOf("app.post('/api/queue/:id/answer-input'");
  const resumeStart = server.indexOf("app.post('/api/queue/:id/resume-usage'", answerStart);
  assert.ok(answerStart > 0 && resumeStart > answerStart, 'both routes exist in order');
  const answerRoute = server.slice(answerStart, resumeStart);
  assert.match(answerRoute, /await submitPromptToLivePty\(entry, answer, \{/);
  assert.doesNotMatch(answerRoute, /pty\.write\(/);
  const resumeEnd = server.indexOf('const _liveMessageUpload', resumeStart);
  assert.ok(resumeEnd > resumeStart, 'resume-usage route boundary found');
  const resumeRoute = server.slice(resumeStart, resumeEnd);
  assert.match(resumeRoute, /await submitPromptToLivePty\(entry, continuation, \{/);
  assert.doesNotMatch(resumeRoute, /pty\.write\(/);
  const autoContinueStart = server.indexOf('async function _autoContinueLiveUsageFallback');
  assert.ok(autoContinueStart > 0, 'fallback continuation is async');
  const autoContinue = server.slice(autoContinueStart, autoContinueStart + 4000);
  assert.match(autoContinue, /await submitPromptToLivePty\(entry, continuation, \{/);
  assert.doesNotMatch(autoContinue, /pty\.write\(/);
});

test('prompt-amendments.js keeps one paste/submit implementation under the shared wrapper', () => {
  const source = readFileSync(resolve('src/prompt-amendments.js'), 'utf8');
  const ptyWrites = source.match(/pty\.write\(/g) || [];
  assert.equal(ptyWrites.length, 2, 'exactly the paste write and the submit write inside writePromptAmendmentToPty');
  assert.match(source, /export async function submitPromptToLivePty\(/);
  assert.match(source, /await writePromptAmendmentToPty\(pty, text, \{/);
});
