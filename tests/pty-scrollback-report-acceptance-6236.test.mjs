import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

import { acceptPtyScrollbackCompletionReport } from '../src/pty-scrollback-report-acceptance.js';

const OPEN = '<completion' + '_report>';
const CLOSE = '</completion' + '_report>';

function reportBlock(commit) {
  return [
    OPEN,
    'STATUS: Shipped',
    'SUMMARY: Scrollback candidate.',
    `COMMIT: ${commit}`,
    'FILES: src/example.js',
    CLOSE,
  ].join('\n');
}

function report(commit) {
  return { status: 'Shipped', summary: 'Scrollback candidate.', commit };
}

test('deep scrollback report is rejected before it can be ingested', async () => {
  const logs = [];
  const decision = await acceptPtyScrollbackCompletionReport({
    scrollback: reportBlock('not-a-commit') + '\n' + 'working output\n'.repeat(4096),
    report: report('not-a-commit'),
    finalRegionBytes: 256,
    log: line => logs.push(line),
  });

  assert.equal(decision.ok, false);
  assert.equal(decision.rule, 'scrollback-final-region');
  assert.match(logs.join('\n'), /rule=scrollback-final-region/);
});

test('final-region report with an unresolvable commit is rejected without a durable commit write', async () => {
  const logs = [];
  const durableRow = { reported_commit_hash: null };
  const decision = await acceptPtyScrollbackCompletionReport({
    scrollback: 'final output\n' + reportBlock('not-a-commit'),
    report: report('not-a-commit'),
    log: line => logs.push(line),
  });
  if (decision.ok) durableRow.reported_commit_hash = decision.report.commit;

  assert.equal(decision.ok, false);
  assert.equal(decision.rule, 'commit-unresolvable');
  assert.equal(durableRow.reported_commit_hash, null);
  assert.match(logs.join('\n'), /rule=commit-unresolvable/);
});

test('a genuine final report with a repository commit remains accepted', async () => {
  const resolvedCommit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const decision = await acceptPtyScrollbackCompletionReport({
    scrollback: 'final output\n' + reportBlock(resolvedCommit),
    report: report(resolvedCommit),
    isCommitResolvable: async commit => {
      try {
        execFileSync('git', ['cat-file', '-e', `${commit}^{commit}`], { stdio: 'ignore' });
        return true;
      } catch {
        return false;
      }
    },
  });

  assert.equal(decision.ok, true);
  assert.equal(decision.report.commit, resolvedCommit);
});
