import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { buildQuarantineInvestigationBrief, decideCommitQuarantineVerdict, QUARANTINE_VERDICTS } from '../src/commit-quarantine-verdict.js';

test('bookkeeping-only quarantine owned by concurrent runs is safe to resume', () => {
  const decision = decideCommitQuarantineVerdict({
    rejectedPaths: ['COMPLETION_LOG.md'],
    classifications: [{ path: 'src/index-janitor.js', classification: 'CONCURRENT_CHANGED' }, { path: 'context/salvage/other.patch', classification: 'UNTRACKED_PREEXISTING' }],
    liveRunOwnership: { byPath: { 'src/index-janitor.js': [{ queueRowId: 42, prompt: 'Prompt #42' }] } },
  });
  assert.equal(decision.verdict, QUARANTINE_VERDICTS.SAFE_TO_RESUME);
});

test('Orbit queue churn is safe to resume only as an explicit churn-only rule', () => {
  const decision = decideCommitQuarantineVerdict({
    commitHash: '421e838',
    rejectedPaths: ['AGENTS.md', 'ORBIT.md', '.claude/settings.local.json'],
    classifications: [{ path: 'AGENTS.md', classification: 'CONCURRENT_CHANGED' }],
    commitPaths: ['scripts/bulk-drill-intake/match-trimmed-clips-1098.mjs'],
  });
  assert.equal(decision.verdict, QUARANTINE_VERDICTS.SAFE_TO_RESUME);
  assert.equal(decision.rule, 'queue-churn-only');
});

test('blank rejected-path evidence is a named diagnostic, not a safe contamination verdict', () => {
  const decision = decideCommitQuarantineVerdict({
    commitHash: '421e838',
    rejectedPaths: [],
    classifications: [],
    commitPaths: ['scripts/bulk-drill-intake/match-trimmed-clips-1098.mjs'],
  });
  assert.equal(decision.verdict, QUARANTINE_VERDICTS.CANNOT_TELL);
  assert.equal(decision.evidenceState, 'COMMIT_CONTAMINATION_EVIDENCE_MISSING');
  assert.equal(decision.rule, 'contamination-evidence-missing');
});

test('out-of-commit concurrent changes without a live owner prove the commit boundary held', () => {
  const decision = decideCommitQuarantineVerdict({
    commitPaths: [
      'src/completion-verdict-authority.js',
      'src/queue.js',
      'src/server.js',
      'tests/completion-finalization-5563.test.mjs',
    ],
    classifications: [
      { path: 'src/completion-verdict-authority.js', classification: 'RUN_MODIFIED' },
      { path: 'src/queue.js', classification: 'RUN_MODIFIED' },
      { path: 'src/server.js', classification: 'RUN_MODIFIED' },
      { path: 'tests/completion-finalization-5563.test.mjs', classification: 'RUN_MODIFIED' },
      { path: 'src/dashboard.html', classification: 'CONCURRENT_CHANGED' },
      { path: 'context/audits/audit-git-endpoint-latency-2026-07-22.md', classification: 'CONCURRENT_CHANGED' },
    ],
    liveRunOwnership: { byPath: {} },
  });

  assert.equal(decision.verdict, QUARANTINE_VERDICTS.SAFE_TO_RESUME);
  assert.deepEqual(decision.outOfCommitConcurrentPaths, [
    'src/dashboard.html',
    'context/audits/audit-git-endpoint-latency-2026-07-22.md',
  ]);
  assert.deepEqual(decision.missingOwners, []);
});

test('an in-commit concurrent change without a live owner still cannot be cleared', () => {
  const decision = decideCommitQuarantineVerdict({
    commitPaths: ['src/server.js'],
    classifications: [{ path: 'src/server.js', classification: 'CONCURRENT_CHANGED' }],
    liveRunOwnership: { byPath: {} },
  });

  assert.equal(decision.verdict, QUARANTINE_VERDICTS.CANNOT_TELL);
  assert.deepEqual(decision.missingOwners, ['src/server.js']);
});

test('missing concurrent-run ownership produces a self-contained investigation brief', () => {
  const evidence = { commitHash: 'abc123', rejectedPaths: ['src/server.js'], classifications: [{ path: 'src/server.js', classification: 'CONCURRENT_CHANGED' }] };
  const decision = decideCommitQuarantineVerdict({ ...evidence, liveRunOwnership: { byPath: {} } });
  const brief = buildQuarantineInvestigationBrief({ projectPath: 'C:\\Sivants Projects\\Orbit', evidence, decision });
  assert.equal(decision.verdict, QUARANTINE_VERDICTS.CANNOT_TELL);
  assert.match(brief, /abc123/);
  assert.match(brief, /C:\\Sivants Projects\\Orbit/);
  assert.match(brief, /src\/server\.js: CONCURRENT_CHANGED/);
  assert.match(brief, /is this commit safe to attribute and resume\?/);
});

test('quarantine dialog uses only verdict actions and never gives git homework', () => {
  const source = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const verdictStart = source.indexOf('function rpShowApolloQuarantineVerdict');
  const verdictSource = source.slice(verdictStart, source.indexOf('function _rpOptimisticallyClearCommitQuarantine', verdictStart));
  assert.match(verdictSource, /SAFE_TO_RESUME|Safe\. Nothing needs doing\./);
  assert.match(verdictSource, /Orbit kept them out of the commit/);
  assert.match(verdictSource, /owner is not identified/);
  assert.match(verdictSource, /Copy investigation brief/);
  assert.match(verdictSource, /rpConfirmCommitQuarantineRecovery/);
  assert.doesNotMatch(verdictSource, /\b(?:stash|reset|delete)\b/i);
});
