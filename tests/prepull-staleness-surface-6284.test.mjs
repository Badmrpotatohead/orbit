import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const spawnSource = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
const pipelineSource = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
const launchStageSource = readFileSync(new URL('../src/launch-stage-deadline.js', import.meta.url), 'utf8');
const prePullSource = serverSource.slice(
  serverSource.indexOf('async function runPrePromptPullDance'),
  serverSource.indexOf('async function runGitPreflightDirtyCheck'),
);

test('every stale pre-pull continuation is centralized and already-up-to-date is a quiet success', () => {
  assert.doesNotMatch(prePullSource, /return \{ ok: true, skipped: true \}/);
  assert.match(prePullSource, /if \(_behindCount <= 0\) \{[\s\S]{0,220}return \{ ok: true, alreadyUpToDate: true, behindCount: 0 \}/);
  const upToDateBranch = prePullSource.match(/if \(_behindCount <= 0\) \{[\s\S]{0,220}\}/)?.[0] || '';
  assert.doesNotMatch(upToDateBranch, /log\(|handlePrePullSkip|skipped/);
});

test('isolated launch sync replaces canonical launch contention handling', () => {
  assert.match(serverSource, /_skip\('queue_churn_shelve_failed'/);
  assert.match(serverSource, /async function runIsolatedPrePromptSync\(slug, row, executionRoot\)/);
  assert.match(spawnSource, /runIsolatedPrePromptSync\(slug, row, _executionRoot/);
  assert.doesNotMatch(spawnSource, /runPrePromptPullDance\(slug, row, projectRoot/);
  assert.match(spawnSource, /runGitIndexPreflight\(_executionRoot/);
  assert.match(spawnSource, /runGitPreflightDirtyCheck\(slug, row, _executionRoot\)/);
  assert.match(serverSource, /'--no-write-fetch-head'[\s\S]{0,180}temporaryRef/);
  assert.match(launchStageSource, /'runner_selected'/);
  assert.match(spawnSource, /_enterLaunchStage\('runner_selected'/);
});

test('staleness metadata is rendered on pipeline cards', () => {
  assert.match(serverSource, /queueMergeMetadata\(row\.id, \{ prePullStaleness: staleness \}\)/);
  assert.match(pipelineSource, /item\?\.metadata\?\.prePullStaleness/);
  assert.match(pipelineSource, /data-rp-pre-pull-stale/);
});

test('runtime pre-pull lines cannot emit unresolved question-mark attribution', () => {
  assert.doesNotMatch(serverSource, /Pre-pull #\$\{[^}]+\}/);
  assert.doesNotMatch(serverSource, /Pre-pull #\?/);
  assert.doesNotMatch(spawnSource, /Pre-pull #\?/);
});
