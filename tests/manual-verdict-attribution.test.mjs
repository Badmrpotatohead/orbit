// Marking a row shipped by hand recorded the verdict but never the commit, and manual
// verdicts are terminal — shouldRecheckTerminalRow returns false for verdict_source
// 'manual' ahead of every other rule, so the row could never self-attribute afterwards.
// It showed notes and no commit permanently.
//
// Observed on BLC 2026-07-26: #1034, #1035, #1037 and #1038 were marked shipped after
// their work had been committed. All four commits existed, were reachable from HEAD, and
// named their own prompt number. Nothing needed inferring; the link was never written.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseCommitLines,
  subjectNamesPrompt,
  selectCommitForPrompt,
} from '../src/manual-verdict-attribution.js';

// The real log from blc-app.
const LOG = `951b3a31e65a72f93e91f8d8b13fc1b92e3fc836 [BLC] Prompt #1034 — Improve systemic contrast
707527223f020eaef0ddfb3209b58b37e9cd2905 [BLC] Prompt #1035 — Show actual available booking dates
2d086adf65af53dffcc493aacb8e7a4dd21ca0ba [BLC] Prompt #1037 — Add glossary pillar assignment
aaf0b49783f6b00d3ae11c37b46feefcd03308d0 [BLC] Prompt #1038 — Remove fabricated glossary mastery
68bb3f9aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa chore: reconcile completion records for prompts #1034 #1035 #1037 #1038`;

describe('parsing git log', () => {
  test('the real four are parsed', () => {
    const commits = parseCommitLines(LOG);
    assert.equal(commits.length, 5);
    assert.equal(commits[0].hash, '951b3a31e65a72f93e91f8d8b13fc1b92e3fc836');
    assert.match(commits[0].subject, /Prompt #1034/);
  });

  test('empty and malformed input yields nothing rather than throwing', () => {
    for (const value of ['', '   ', null, undefined, 'notahash some subject']) {
      assert.deepEqual(parseCommitLines(value), []);
    }
  });
});

describe('matching a prompt number exactly', () => {
  test('#1034 matches its own commit', () => {
    assert.equal(subjectNamesPrompt('[BLC] Prompt #1034 — Improve systemic contrast', '1034'), true);
  });

  test('a prefix does NOT match a longer number', () => {
    // The whole reason for the boundary: #103 must never claim #1034's commit.
    assert.equal(subjectNamesPrompt('[BLC] Prompt #1034 — Improve systemic contrast', '103'), false);
    assert.equal(subjectNamesPrompt('[BLC] Prompt #103 — something', '1034'), false);
  });

  test('a suffixed prompt number is distinct', () => {
    assert.equal(subjectNamesPrompt('[BLC] Prompt #1034a — retry', '1034'), false);
    assert.equal(subjectNamesPrompt('[BLC] Prompt #1034a — retry', '1034a'), true);
  });

  test('spacing and case vary in practice', () => {
    assert.equal(subjectNamesPrompt('prompt #1034 — x', '1034'), true);
    assert.equal(subjectNamesPrompt('Prompt#1034 — x', '1034'), true);
    assert.equal(subjectNamesPrompt('PROMPT  #1034 — x', '1034'), true);
  });

  test('nonsense prompt numbers never match', () => {
    for (const n of ['', null, undefined, 'abc', '../etc', '*']) {
      assert.equal(subjectNamesPrompt('[BLC] Prompt #1034 — x', n), false);
    }
  });
});

describe('choosing the commit to attribute', () => {
  const commits = parseCommitLines(LOG);

  test('the four real rows each resolve to their own commit', () => {
    const expected = {
      1034: '951b3a31e65a72f93e91f8d8b13fc1b92e3fc836',
      1035: '707527223f020eaef0ddfb3209b58b37e9cd2905',
      1037: '2d086adf65af53dffcc493aacb8e7a4dd21ca0ba',
      1038: 'aaf0b49783f6b00d3ae11c37b46feefcd03308d0',
    };
    for (const [num, hash] of Object.entries(expected)) {
      assert.equal(selectCommitForPrompt(commits, num)?.hash, hash, `#${num}`);
    }
  });

  test('a bookkeeping commit is never attributed', () => {
    // "chore: reconcile completion records for prompts #1034 #1035..." names four
    // prompts and is the implementation of none of them.
    const bookkeepingOnly = parseCommitLines(
      'aaaaaaa1111111111111111111111111111111111 chore: completion log for prompt #1029 [orbit-auto]',
    );
    assert.equal(selectCommitForPrompt(bookkeepingOnly, '1029'), null);
  });

  test('docs commits are excluded too', () => {
    const docs = parseCommitLines('bbbbbbb2222222222222222222222222222222222 docs(orbit): PROMPT #5864 record verdict');
    assert.equal(selectCommitForPrompt(docs, '5864'), null);
  });

  test('two implementation commits for one prompt is ambiguous — refuse', () => {
    // A re-run, a revert, or a split. Picking one would make a guess look verified.
    const twin = parseCommitLines(`ccccccc3333333333333333333333333333333333 [BLC] Prompt #1034 — first attempt
ddddddd4444444444444444444444444444444444 [BLC] Prompt #1034 — second attempt`);
    assert.equal(selectCommitForPrompt(twin, '1034'), null);
  });

  test('the same commit listed twice is not ambiguous', () => {
    const dup = parseCommitLines(`951b3a31e65a72f93e91f8d8b13fc1b92e3fc836 [BLC] Prompt #1034 — x
951b3a31e65a72f93e91f8d8b13fc1b92e3fc836 [BLC] Prompt #1034 — x`);
    assert.equal(selectCommitForPrompt(dup, '1034')?.hash, '951b3a31e65a72f93e91f8d8b13fc1b92e3fc836');
  });

  test('no matching commit yields null, not a guess', () => {
    assert.equal(selectCommitForPrompt(commits, '9999'), null);
    assert.equal(selectCommitForPrompt([], '1034'), null);
    assert.equal(selectCommitForPrompt(null, '1034'), null);
  });

  test('a sibling prompt in the same log is not borrowed', () => {
    assert.notEqual(selectCommitForPrompt(commits, '1035').hash, selectCommitForPrompt(commits, '1034').hash);
  });
});
