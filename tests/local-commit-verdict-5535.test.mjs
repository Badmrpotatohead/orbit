import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import {
  buildCanonicalVerdictResult,
  isExactReachableAttributedCommit,
  resolveLocalCommitReachability,
} from '../src/local-commit-verdict.js';
import { buildTerminalCardCopy } from '../src/completion-summary-resolver.js';
import { resolveCompletionVerdictAuthority } from '../src/completion-verdict-authority.js';
import { pillKindForTerminalState, statusForTerminalState } from '../src/terminal-reason.js';

const full = 'a'.repeat(40);

test('commit-resolution infrastructure failure is unknown, never definitively unreachable', async () => {
  const result = await resolveLocalCommitReachability({
    registeredRoot: 'registered-primary',
    candidates: [{ hash: full, attributed: true, source: 'row.commit_verified_hash' }],
    runGit: async (args) => {
      if (args[0] === 'rev-parse' && args[2] === 'HEAD^{commit}') return { status: 0, stdout: `${'b'.repeat(40)}\n` };
      return { status: -1, error: { code: 'ETIMEDOUT' }, stderr: 'timed out' };
    },
  });
  assert.equal(result.reachable, 'unknown');
  assert.equal(result.attributed, false);
  assert.equal(result.uncertainty, 'git-timeout');
  assert.equal(result.authoritativeRef, 'registered-primary-checkout:HEAD');
});

test('only a resolved full exact attributed reachable hash satisfies ship evidence', () => {
  assert.equal(isExactReachableAttributedCommit({ hash: full, attributed: true, reachable: true }), true);
  assert.equal(isExactReachableAttributedCommit({ hash: full.slice(0, 12), attributed: true, reachable: true }), false);
  assert.equal(isExactReachableAttributedCommit({ hash: full, attributed: false, reachable: true }), false);
  assert.equal(isExactReachableAttributedCommit({ hash: full, attributed: true, reachable: 'unknown' }), false);
});

test('completion-log authority preserves suffix identity and cannot share 123 with 123a', () => {
  const entries = [
    { number: '123', status: 'Partial', commit: 'b'.repeat(40), queueRowId: 10 },
    { number: '123a', status: 'Shipped', commit: 'c'.repeat(40), queueRowId: 11 },
  ];
  const base = resolveCompletionVerdictAuthority({
    row: { id: 10, prompt_number: '123', authoritative_prompt_number: '123' },
    entries,
  });
  const suffixed = resolveCompletionVerdictAuthority({
    row: { id: 11, prompt_number: '123a', authoritative_prompt_number: '123a' },
    entries,
  });
  assert.equal(base.entry.commit, 'b'.repeat(40));
  assert.equal(suffixed.entry.commit, 'c'.repeat(40));
  assert.equal(base.promptIdentifier, '123');
  assert.equal(suffixed.promptIdentifier, '123a');
});

test('presentation reads the canonical verdict object, not a legacy publish enum', () => {
  const legacyOnly = buildTerminalCardCopy({ state: 'COMMITTED_NOT_PUSHED', attributedCommit: full });
  assert.notEqual(legacyOnly.primary, 'Shipped');
  assert.equal(statusForTerminalState('COMMITTED_NOT_PUSHED'), 'partial');
  assert.equal(pillKindForTerminalState('COMMITTED_NOT_PUSHED'), 'uncommitted');

  const canonical = buildCanonicalVerdictResult({
    terminalState: 'SHIPPED',
    commitEvidence: {
      hash: full,
      attributed: true,
      reachable: true,
      authoritativeRef: 'configured-canonical-branch:refs/heads/main',
    },
    publishEvidence: 'COMMITTED_NOT_PUSHED',
  });
  const copy = buildTerminalCardCopy({ canonicalVerdict: canonical });
  assert.match(copy.primary, /^Integrated, not published/);
  assert.equal(copy.secondary, 'The work is on the canonical branch and is awaiting remote publication.');
});

test('server persistence has no prompt-message promotion path and enables bounded upward healing', () => {
  const source = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const queueSource = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /function _terminalCommitCheck\s*\(/);
  const persistStart = source.indexOf('function _persistTerminalReason(');
  const persistEnd = source.indexOf('function _persistTerminalReasonNow(', persistStart);
  assert.ok(persistStart > 0 && persistEnd > persistStart);
  assert.doesNotMatch(source.slice(persistStart, persistEnd), /_promptCommitMessageRegex|git[^\n]*log[^\n]*--all/i);
  assert.match(source, /allowLocalReachabilityPromotion:\s*completionAuthority\.verdictLabel !== 'shipped'/);
  assert.match(source, /isExactReachableAttributedCommit\(reachability\)/);
  assert.match(source, /localReachabilityCache\s*=\s*new Map\(\)/);
  assert.match(source, /runCompletionVerdictReconcileRows\(\{/);
  assert.match(queueSource, /export function setCanonicalPublishState\s*\(/);
  assert.match(queueSource, /commitEvidence\?\.reachable === true/);
  assert.doesNotMatch(queueSource, /const originVerified\s*=/);
});
