import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const dashboard = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');

test('Git panel gives detail reads enough time to survive worker-pool pressure', () => {
  assert.match(dashboard, /const detailTimeoutMs = 15_000;/);
  assert.match(
    dashboard,
    /\/log\?limit=\$\{commitLimit\}&offset=0`, seq\), detailTimeoutMs, fetchOpts\)/,
  );
  assert.match(
    dashboard,
    /\/branches`, seq\), detailTimeoutMs, fetchOpts\)/,
  );
  assert.match(
    dashboard,
    /gitLoadMoreCommits[\s\S]*?\/log\?limit=10&offset=\$\{gs\.loadOffset\}`[\s\S]*?15_000,/,
  );
});

test('Git panel distinguishes unavailable detail requests from real empty history', () => {
  assert.match(
    dashboard,
    /gs\.historyUnavailable = !Array\.isArray\(logData\?\.commits\) \|\| logData\?\.unavailable === true;/,
  );
  assert.match(
    dashboard,
    /gs\.branchesUnavailable = !Array\.isArray\(branchData\?\.branches\) \|\| branchData\?\.unavailable === true;/,
  );
  assert.match(dashboard, /Commit history temporarily unavailable\./);
  assert.match(dashboard, /Could not refresh commit history\. Showing the last successful result\./);
  assert.match(dashboard, /Remote tracking temporarily unavailable/);
  assert.match(
    dashboard,
    /const emptyHistory = !gs\.historyUnavailable && !commitRows[\s\S]*?No commits yet\./,
  );
});

test('Load-more timeout preserves the existing commit list and retryability', () => {
  assert.match(
    dashboard,
    /if \(!Array\.isArray\(more\?\.commits\) \|\| more\?\.unavailable === true\) \{\s*gs\.historyUnavailable = true;\s*\} else if \(more\.commits\.length\)/,
  );
  assert.match(
    dashboard,
    /const loadMoreBtn = !gs\.historyUnavailable && !gs\.loadedAll/,
  );
});
