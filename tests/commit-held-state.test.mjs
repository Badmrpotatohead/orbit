// A run whose commit Orbit HELD because another live run owns the same file is not a
// failure. It finished its work, staged it, and has to wait its turn.
//
// Observed on BLC 2026-07-26. #1034, #1035 and #1038 each exited 0 with signal null and
// this in their result file:
//
//   commitGuard: { kind: "blocked", code: "STAGED_PATCH_BLOCKED_CONCURRENT",
//                  paths: [{ path: "www/app.js" }], worktreePreserved: true }
//
// All three were reported FAILED, with headlines scraped from whatever line came last —
// for #1035 its own "</completion_report>" tag, for #1034 a PASSING contrast measurement.
// Meanwhile 859 insertions sat uncommitted in the shared tree with nothing owning them.
//
// Two guard codes arrive at the same presenter and they are NOT the same situation:
//   STAGED_PATCH_BLOCKED_PREEXISTING — unrelated files staged alongside. Contaminated;
//       needs a selective commit. That is COMPLETED_NEEDS_SAFE_COMMIT.
//   STAGED_PATCH_BLOCKED_CONCURRENT — another live run owns the file. Nothing is wrong;
//       it clears itself. That is COMMIT_HELD.

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  TERMINAL_STATES,
  commitHeldReason,
  statusForTerminalState,
} from '../src/terminal-reason.js';
import { shouldRecheckTerminalRow } from '../src/completion-verdict-reconcile.js';

describe('the COMMIT_HELD state', () => {
  test('exists and is distinct from the contamination state', () => {
    assert.equal(TERMINAL_STATES.COMMIT_HELD, 'COMMIT_HELD');
    assert.notEqual(TERMINAL_STATES.COMMIT_HELD, TERMINAL_STATES.COMPLETED_NEEDS_SAFE_COMMIT);
  });

  test('maps to partial, so it can never self-heal into completed', () => {
    // No commit landed. Anything that resolves to 'completed' would claim work shipped
    // when nothing did.
    assert.equal(statusForTerminalState(TERMINAL_STATES.COMMIT_HELD), 'partial');
  });

  test('the name claims nothing about completion or verification', () => {
    // The sibling state's "verificationPassed" is only the absence of the word "failed"
    // from agent prose. This state must not inherit that overclaim.
    assert.doesNotMatch(TERMINAL_STATES.COMMIT_HELD, /COMPLETED|VERIF/i);
  });
});

describe('the headline explains the hold', () => {
  test('#1035: names the file and says it clears on its own', () => {
    const reason = commitHeldReason({ paths: ['www/app.js'] });
    assert.equal(reason.state, 'COMMIT_HELD');
    assert.match(reason.headline, /^Holding —/);
    assert.match(reason.headline, /www\/app\.js/);
    assert.match(reason.headline, /staged/i);
    assert.match(reason.headline, /when that run finishes/i);
  });

  test('#1038: three held files are summarised, not dumped', () => {
    const reason = commitHeldReason({
      paths: ['www/app.js', 'www/index.html', 'www/styles/blc-components.css'],
    });
    assert.match(reason.headline, /www\/app\.js/);
    assert.match(reason.headline, /\+2 more/);
  });

  test('guard path objects are accepted as well as plain strings', () => {
    // commitGuard.paths is [{path, reasons}], not a string array.
    const reason = commitHeldReason({ paths: [{ path: 'www/app.js', reasons: ['STAGED_PATCH_BLOCKED_CONCURRENT'] }] });
    assert.match(reason.headline, /www\/app\.js/);
    assert.deepEqual(reason.evidence.heldPaths, ['www/app.js']);
  });

  test('an owner label is used when known', () => {
    const reason = commitHeldReason({ paths: ['www/app.js'], ownerLabel: '#1037' });
    assert.match(reason.headline, /#1037 owns/);
  });

  test('no paths still yields a sensible headline rather than "undefined"', () => {
    const reason = commitHeldReason({});
    assert.match(reason.headline, /Holding —/);
    assert.doesNotMatch(reason.headline, /undefined|null/);
  });
});

describe('the evidence records that work survived', () => {
  test('worktreePreserved and recoverable are asserted, commit is null', () => {
    const reason = commitHeldReason({ paths: ['www/app.js'], blockedAttempts: 2 });
    assert.equal(reason.evidence.commit, null, 'no commit landed');
    assert.equal(reason.evidence.worktreePreserved, true);
    assert.equal(reason.evidence.recoverable, true, 'a hold clears when the owner finishes');
    assert.equal(reason.evidence.blockedAttempts, 2);
  });

  test('held paths are carried so recovery knows what to retry', () => {
    const reason = commitHeldReason({ paths: ['www/app.js', 'www/index.html'] });
    assert.deepEqual(reason.evidence.heldPaths, ['www/app.js', 'www/index.html']);
  });

  test('parked evidence says the shared tree was cleaned and exposes recovery', () => {
    const parkedWork = {
      ref: 'refs/orbit/held/q47/attempt-0',
      manifestPath: '.orbit/salvage/commit-held/q47/attempt-0.json',
      paths: ['www/app.js'],
    };
    const reason = commitHeldReason({
      paths: parkedWork.paths,
      ownerLabel: 'Prompt #1037',
      parkedWork,
    });
    assert.equal(reason.evidence.worktreePreserved, false);
    assert.equal(reason.evidence.sharedTreeCleaned, true);
    assert.equal(reason.evidence.parkingLocation, parkedWork.manifestPath);
    assert.equal(reason.evidence.staleContentCommitted, false);
    assert.match(reason.headline, /Prompt #1037 owns/);
    assert.match(reason.headline, /\.orbit\/salvage\/commit-held/);
  });
});

describe('the two guard codes stay separate', () => {
  test('the concurrent code is registered as preserved work', async () => {
    // It was absent from PRESERVED_WORK_FAILURES, so a concurrency hold was not even
    // recognised as work-preserving despite worktreePreserved:true on the guard.
    const src = await import('node:fs').then(fs =>
      fs.readFileSync(new URL('../src/fallback-policy.js', import.meta.url), 'utf8'));
    assert.match(src, /STAGED_PATCH_BLOCKED_CONCURRENT/);
    assert.match(src, /STAGED_PATCH_BLOCKED_PREEXISTING/, 'the contamination code must remain');
  });
});

describe('a held row is never treated as settled', () => {
  // Nothing commits a held row on its own, so the commit-gated recheck branch can never
  // release it: currentCommit stays empty forever. Without an explicit rule the card
  // would read "Holding" permanently, even after the work landed by another route.
  const heldRow = (extra = {}) => ({
    id: 47, status: 'partial',
    terminal_reason: JSON.stringify({ state: 'COMMIT_HELD', evidence: { heldPaths: ['www/app.js'] } }),
    ...extra,
  });

  test('COMMIT_HELD is always recheckable, with or without a commit', () => {
    assert.equal(shouldRecheckTerminalRow(heldRow()), true, 'no commit yet — must still be revisited');
    assert.equal(shouldRecheckTerminalRow(heldRow({ commit_verified_hash: 'b94fa6233895' })), true);
  });

  test('a settled positive verdict is still left alone', () => {
    const shipped = { id: 1, status: 'completed', terminal_reason: JSON.stringify({ state: 'SHIPPED', evidence: { commit: 'abc1234' } }) };
    assert.equal(shouldRecheckTerminalRow(shipped), false, 'the rule must not make everything recheckable');
  });

  test('a manual verdict still wins over the held rule', () => {
    assert.equal(shouldRecheckTerminalRow(heldRow({ verdict_source: 'manual' })), false,
      'an operator decision is final');
  });

  test('COMMIT_HELD is registered in the recheckable set too', async () => {
    const src = await import('node:fs').then(fs =>
      fs.readFileSync(new URL('../src/completion-verdict-reconcile.js', import.meta.url), 'utf8'));
    assert.match(src, /'COMMIT_HELD',/);
  });
});
