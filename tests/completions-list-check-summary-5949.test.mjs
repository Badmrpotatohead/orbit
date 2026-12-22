import assert from 'node:assert/strict';
import test from 'node:test';

import { completionListEntry } from '../src/completion-list-response.js';

test('#5949 list projection keeps compact focus-rail check summaries at every severity', () => {
  const list = completionListEntry({
    checks: {
      highFindings: 0,
      worstSeverity: 'medium',
      semantic_diff: {
        source: 'semantic_diff', status: 'findings', outcome: 'flagged',
        findingCount: 2, severity: 'medium', summary: 'detail-only', createdAt: 'detail-only',
      },
      presence_check: {
        source: 'presence_check', status: 'clean', outcome: 'clean',
        findingCount: 0, severity: null, summary: 'detail-only', createdAt: 'detail-only',
      },
    },
  });

  assert.deepEqual(list.checks.semantic_diff, {
    source: 'semantic_diff', status: 'findings', outcome: 'flagged',
    findingCount: 2, severity: 'medium', didNotRun: false, disabledInSettings: false,
  });
  assert.equal(list.checks.presence_check.status, 'clean');
  assert.equal('summary' in list.checks.semantic_diff, false);
  assert.equal('createdAt' in list.checks.presence_check, false);
});
