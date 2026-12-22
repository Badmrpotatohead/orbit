import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

test('onboarding git bootstrap delegates to the shared project-settings handlers', () => {
  assert.match(dashboard, /async function _psmGitBootstrapDryRun\(slug, targetId = 'psm-git-bootstrap-result'\)/);
  assert.match(dashboard, /async function _psmGitBootstrapImport\(slug, dryRunToken, targetId = 'psm-git-bootstrap-result'\)/);
  assert.match(dashboard, /_psmGitBootstrapDryRun\(result\.slug, `ipw-git-bootstrap-\$\{result\.slug\}`\)/);
  assert.doesNotMatch(dashboard, /function _ipwBuildGitHistory\(/);
});

test('onboarding bootstrap presents the shared optional build and skip controls', () => {
  assert.match(dashboard, /This repo has \$\{result\.commit_count\} commits\. Build a history from them\?/);
  assert.match(dashboard, /Not much history here — nothing to build/);
  assert.match(dashboard, /Skip history setup/);
  assert.match(dashboard, /if \(_ipw\.imported\) void _ipwLoadGitHistoryPreviews\(_ipw\.importResults\)/);
});
