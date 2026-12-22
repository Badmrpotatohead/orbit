import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const dashboard = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function assertDetailFailure(type, payload) {
  const escapedPayload = payload.replace(/[.?]/g, '\\$&');
  assert.match(
    dashboard,
    new RegExp(`if \\(Array\\.isArray\\(${escapedPayload}\\)\\) \\{[\\s\\S]*?\\} else \\{\\s*detailFailures\\.push\\('${type}'\\);`),
  );
}

test('null log response sets a visible recent-commits refresh error', () => {
  assertDetailFailure('commits', 'logData?.commits');
  assert.match(dashboard, /commits: 'recent commits'/);
});

test('null branches response sets a visible branches refresh error', () => {
  assertDetailFailure('branches', 'branchData?.branches');
  assert.match(dashboard, /branches: 'git branches'/);
});

test('null stash response sets a visible stash refresh error', () => {
  assertDetailFailure('stashes', 'stashData?.stashes');
  assert.match(dashboard, /stashes: 'stash list'/);
});

test('present-but-malformed detail payloads use the same failure path', () => {
  assert.match(dashboard, /const detailFailures = \[\];/);
  assert.match(dashboard, /gs\.error = _gitDetailFailureMessage\(detailFailures\);/);
});

test('detail failures offer a retry that re-runs only the failed calls', () => {
  assert.match(dashboard, /onclick="_gitRetryDetails\('\$\{esc\(slug\)\}','\$\{domId\}'\)"/);
  assert.match(dashboard, /const failures = \[\.\.\.\(gs\.detailFailures \|\| \[\]\)\];/);
  assert.match(dashboard, /Promise\.all\(failures\.map\(type => requests\[type\]\(\)\)\)/);
});

test('local detail requests use a 15-second budget while status remains fast', () => {
  assert.match(dashboard, /const detailTimeoutMs = 15_000;/);
  assert.match(dashboard, /\/status`, seq\), 5000, fetchOpts\)/);
  assert.match(dashboard, /\/branches`, seq\), detailTimeoutMs, fetchOpts\)/);
  assert.match(dashboard, /stash-list`, seq\), detailTimeoutMs, fetchOpts\)/);
});
