import assert from 'node:assert/strict';
import test from 'node:test';

import { completionReportIntegrity } from '../src/completion-report-integrity.js';
import { resolvePromptCommitDisplay } from '../src/prompt-commit-display.js';

const REPORTED = '1f670bb';
const INTEGRATED = '41d3facd4fe2';

test('#6189 a resolved pre-integration commit is provenance, not an integrity warning', () => {
  const row = {
    status: 'completed',
    report_summary: 'Integrated the isolated-worktree change.',
    reported_commit_hash: REPORTED,
    commit_verified_hash: INTEGRATED,
    reported_commit_resolves: true,
    terminal_reason: { state: 'SHIPPED' },
  };

  const display = resolvePromptCommitDisplay(row);
  const integrity = completionReportIntegrity(row);

  assert.equal(display.hash, INTEGRATED);
  assert.deepEqual(display.provenance, {
    label: 'Pre-integration commit',
    hash: REPORTED,
    differsFromVerified: true,
    resolution: 'resolved',
  });
  assert.equal(integrity.commitMismatch, true);
  assert.equal(integrity.commitUnresolved, false);
  assert.equal(integrity.flagged, false);
  assert.equal(integrity.displayWarning, false);
  assert.deepEqual(integrity.issues, []);
});

test('#6189 a reported hash that git could not resolve still warns', () => {
  for (const reported_commit_hash of ['8a4b2c1d', 'abc1234']) {
    const integrity = completionReportIntegrity({
      status: 'completed',
      report_summary: 'A genuine summary.',
      reported_commit_hash,
      commit_verified_hash: INTEGRATED,
      terminal_reason: {
        state: 'REPORTED_COMMIT_NOT_FOUND',
        evidence: { source: 'reported_commit_adjudication', reportedCommit: reported_commit_hash },
      },
    });

    assert.equal(integrity.commitUnresolved, true);
    assert.equal(integrity.flagged, true);
    assert.equal(integrity.displayWarning, true);
    assert.deepEqual(integrity.issues.map(issue => issue.code), ['reported-commit-unresolved']);
  }
});

test('#6189 a matching reported and verified hash is unchanged', () => {
  const integrity = completionReportIntegrity({
    status: 'completed',
    report_summary: 'A genuine summary.',
    reported_commit_hash: INTEGRATED,
    commit_verified_hash: INTEGRATED,
    terminal_reason: { state: 'SHIPPED' },
  });

  assert.equal(integrity.commitMismatch, false);
  assert.equal(integrity.commitUnresolved, false);
  assert.equal(integrity.flagged, false);
});

test('#6189 hash abbreviation differences are not treated as rewritten commits', () => {
  const display = resolvePromptCommitDisplay({
    reported_commit_hash: '41d3fac',
    commit_verified_hash: INTEGRATED,
  });

  assert.equal(display.provenance.differsFromVerified, false);
  assert.equal(display.provenance.resolution, 'resolved');
});
