// A failure headline is built from the LAST line of terminal output. The last line is
// almost always completion-report scaffolding, not an explanation — so runs that ended
// perfectly cleanly were labelled with whatever punctuation happened to come last.
//
// Observed on BLC 2026-07-26, all three with exitCode 0 and signal null:
//   #1035  "Failed: [15:16:38] </completion_report>"   ← the report's own closing tag
//   #1034  "Failed: [15:20:49] - notes: Placeholder text is legible; computed
//           placeholder is rgb(196, 199, 199)"          ← a PASSING measurement
//   #1038  "Failed: [15:32:50] - notes: Glossary and flashcard flows could not be…"
//
// #1035's report said, four lines above the tag: "Orbit blocked the commit because
// another active run owns www/app.js. Staged task changes were left intact." That is
// the explanation, and it was thrown away in favour of "</completion_report>".

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  sanitizeTerminalHeadlineLine,
  isNonExplanatoryHeadlineLine,
  lastExplanatoryLine,
} from '../src/terminal-headline.js';

// The real tail from #1035, trimmed to its final lines.
const TAIL_1035 = [
  '[15:16:38]   FILES CHANGED: www/app.js, scripts/qa/qa-booking-1035.mjs',
  '[15:16:38]   COMMIT: none',
  '[15:16:38]   NOTES: Orbit blocked the commit because another active run owns www/app.js. Staged task changes were left intact; no completion log or push was performed.',
  '[15:16:38]   TOKENS: unknown',
  '[15:16:38]   </completion_report>',
].join('\n');

describe('report scaffolding is never an explanation', () => {
  test('the closing tag that became #1035’s verdict', () => {
    assert.equal(isNonExplanatoryHeadlineLine('[15:16:38]   </completion_report>'), true);
    assert.equal(isNonExplanatoryHeadlineLine('</completion_report>'), true);
    assert.equal(isNonExplanatoryHeadlineLine('<completion_report>'), true);
  });

  test('label/value bookkeeping fields are scaffolding', () => {
    for (const line of [
      '[15:16:38]   COMMIT: none',
      '[15:16:38]   TOKENS: unknown',
      'STATUS: Shipped',
      'FILES CHANGED: www/app.js',
      'MODEL: claude-opus-5',
      'QUEUE ROW ID: q47',
    ]) {
      assert.equal(isNonExplanatoryHeadlineLine(line), true, `${line} must not become a failure headline`);
    }
  });

  test('NOTES and SUMMARY are NOT filtered — they carry the prose', () => {
    // Filtering these was my first attempt and it discarded #1035's entire explanation,
    // leaving nothing to report. They are the only report fields that say WHY.
    for (const line of [
      '[15:16:38]   NOTES: Orbit blocked the commit because another active run owns www/app.js.',
      'SUMMARY: could not reach the database',
    ]) {
      assert.equal(isNonExplanatoryHeadlineLine(line), false, `${line} explains the run and must survive`);
    }
  });

  test('blank, rule and bullet-only lines carry nothing', () => {
    for (const line of ['', '   ', '---', '===', '  *  ', '[15:16:38]   ']) {
      assert.equal(isNonExplanatoryHeadlineLine(line), true);
    }
  });

  test('a real error line IS explanatory', () => {
    for (const line of [
      'Error: ENOENT: no such file or directory',
      '[15:16:38] TypeError: cannot read properties of undefined',
      'npm ERR! code ELIFECYCLE',
      'fatal: not a git repository',
    ]) {
      assert.equal(isNonExplanatoryHeadlineLine(line), false, `${line} must be usable`);
    }
  });
});

describe('walking back to the explanation', () => {
  test('#1035: skips the tag and finds the actual reason', () => {
    const line = lastExplanatoryLine(TAIL_1035);
    assert.match(line, /Orbit blocked the commit/,
      'the NOTES line explains the run; the closing tag does not');
  });

  test('the resulting headline names the cause instead of a tag', () => {
    const headline = sanitizeTerminalHeadlineLine(lastExplanatoryLine(TAIL_1035));
    assert.doesNotMatch(headline, /completion_report/);
    assert.match(headline, /blocked the commit/);
  });

  test('a tail that is only scaffolding yields nothing, so the caller can be honest', () => {
    const tail = ['<completion_report>', 'COMMIT: none', '</completion_report>'].join('\n');
    assert.equal(lastExplanatoryLine(tail), '', 'better to report the exit code than quote a tag');
  });

  test('an empty tail is handled', () => {
    assert.equal(lastExplanatoryLine(''), '');
    assert.equal(lastExplanatoryLine(null), '');
    assert.equal(lastExplanatoryLine(undefined), '');
  });

  test('a genuine crash still surfaces its own last line', () => {
    const tail = ['building...', 'Error: connect ECONNREFUSED 127.0.0.1:5432'].join('\n');
    assert.match(lastExplanatoryLine(tail), /ECONNREFUSED/);
  });
});

describe('the timestamp prefix is log furniture', () => {
  test('it is stripped rather than spending the headline budget', () => {
    const headline = sanitizeTerminalHeadlineLine('[15:16:38] Error: something broke');
    assert.equal(headline, 'Error: something broke');
    assert.doesNotMatch(headline, /15:16:38/);
  });

  test('a bracketed source tag after the timestamp is stripped too', () => {
    assert.equal(sanitizeTerminalHeadlineLine('[15:16:38] [qa] Error: boom'), 'Error: boom');
  });

  test('a line with no prefix is unchanged', () => {
    assert.equal(sanitizeTerminalHeadlineLine('Error: plain'), 'Error: plain');
  });

  test('existing JSON handling is untouched', () => {
    assert.equal(sanitizeTerminalHeadlineLine('{"type":"message_stop"}'), 'Claude message completed');
    assert.match(sanitizeTerminalHeadlineLine('{"type":"turn.failed","error":{"message":"boom"}}'), /Codex turn failed: boom/);
  });
});
