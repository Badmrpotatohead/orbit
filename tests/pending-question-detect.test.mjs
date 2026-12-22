// Category 7 of the terminal-verdict audit: an agent blocking on its own question is
// invisible to Orbit. See context/audits/terminal-verdict-finalization.md.
//
// The live fixture is BLC #1008 (row 20), which asked whether to delete a row it had
// accidentally written to a PRODUCTION database and was killed at 180 s with
// `needsInput: {pending: false, question: null}`.
//
// Skips cleanly when the ~11 MB fixture set is absent, as the rest of the arc's tests do.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { detectPendingQuestion } from '../src/pending-question-detect.js';
import { renderTerminalScreen } from '../src/terminal-screen-render.js';

const FX = join(homedir(), '.orbit', 'audit-fixtures', 'terminal-verdict');
const skip = existsSync(FX) ? false : 'audit fixtures not present on this node';

const RUNS = {
  q14: '1003-blc--q14',
  q16: '1004-blc--q16',
  q17: '1005-blc--q17',
  q20: '1008-blc--q20',
  q23: '1011-blc--q23',
};

const renderTail = async (key, bytes = 256 * 1024) => {
  const text = readFileSync(join(FX, `${RUNS[key]}.log.pty.raw`), 'utf8');
  return renderTerminalScreen(text.slice(-bytes));
};

describe('category 7 — a blocking question must be visible to the idle path', { skip }, () => {
  test('#1008: the question Orbit destroyed is recoverable from the rendered screen', async () => {
    const pending = detectPendingQuestion(await renderTail('q20'));
    assert.ok(pending, 'the run WAS blocked on a question — this is the whole defect');
    assert.match(pending.question, /dev-bypass-user/);
    assert.match(pending.question, /PRODUCTION/);
    assert.ok(pending.options.length >= 3, `expected the choice list, got ${pending.options.length}`);
    assert.match(pending.options[0].label, /Delete it fully/);
    assert.equal(pending.selected, 1, 'the highlighted default is captured too');
  });

  // The dangerous direction. A false positive parks a FINISHED run in needs_input waiting
  // for an answer nobody will give — worse than the failure being fixed. Every other
  // fixture is a run that was not blocked, including two that died for other reasons.
  for (const key of ['q14', 'q16', 'q17', 'q23']) {
    test(`${key}: a run that was never blocked does not report a pending question`, async () => {
      assert.equal(detectPendingQuestion(await renderTail(key)), null);
    });
  }
});

describe('the detector refuses anything short of a live selector', () => {
  const FOOTER = 'Enter to select · Tab/Arrow keys to navigate · Esc to cancel';

  test('a complete selector is detected', () => {
    const pending = detectPendingQuestion([
      'Some earlier output',
      '',
      'How should I handle the production rows?',
      '',
      '❯ 1. Delete it fully',
      '  2. Leave it alone',
      '',
      FOOTER,
    ].join('\n'));
    assert.equal(pending?.question, 'How should I handle the production rows?');
    assert.equal(pending.options.length, 2);
    assert.equal(pending.selected, 1);
  });

  test('no footer, no detection — numbered prose is not a prompt', () => {
    assert.equal(detectPendingQuestion([
      'I considered several options:',
      '  1. Delete it fully',
      '  2. Leave it alone',
      'and went with the first.',
    ].join('\n')), null);
  });

  test('a single option is a statement, not a choice', () => {
    assert.equal(detectPendingQuestion([
      'Proceed?', '', '❯ 1. Yes', '', FOOTER,
    ].join('\n')), null);
  });

  test('a footer scrolled up into history is a question already answered', () => {
    // The agent chose an option and moved on. Resurrecting it would block the run on a
    // decision that has already been made.
    const stale = [
      'Pick one:', '', '❯ 1. Alpha', '  2. Beta', '', FOOTER,
      ...Array.from({ length: 20 }, (_, i) => `subsequent work line ${i}`),
    ].join('\n');
    assert.equal(detectPendingQuestion(stale), null);
  });

  test('half a footer is not a footer', () => {
    assert.equal(detectPendingQuestion([
      'Pick one:', '', '❯ 1. Alpha', '  2. Beta', '', 'Press Enter to select the highlighted row.',
    ].join('\n')), null);
  });

  test('options with no question above them yield nothing to ask', () => {
    assert.equal(detectPendingQuestion(['❯ 1. Alpha', '  2. Beta', '', FOOTER].join('\n')), null);
  });

  test('empty and non-string input never throws', () => {
    for (const input of [null, undefined, '', 0, {}]) {
      assert.equal(detectPendingQuestion(input), null);
    }
  });
});
