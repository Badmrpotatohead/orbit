import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

test('queue runner awaits project-scoped launch supervision instead of an outer global deadline', async () => {
  const source = await readFile(path.join(root, 'src', 'server.js'), 'utf8');
  assert.doesNotMatch(source, /withDeadline\(spawnClaudeCode\(/);
  assert.match(source, /const autoFixResult = await launch\([\s\S]*?spawnClaudeCode\(slug, 'queue-runner', autoFixEntry\.id, \{ setPhase \}\)/);
  assert.match(source, /const spawnResult = await launch\([\s\S]*?spawnClaudeCode\(slug, 'queue-runner', row\.id, \{ setPhase \}\)/);
  assert.doesNotMatch(source, /for \(const slug of \[\]\)/);
});

test('PROMPT #5906 shared-checkout launch inspection skips redundant Git work for a parallel owner', async () => {
  const source = await readFile(path.join(root, 'src', 'spawn', 'spawn-claude-code.js'), 'utf8');
  assert.match(source, /const _claimedIsolatedExecution = Boolean\(/);
  assert.match(source, /_dedicatedExecutionRoot && !_claimedIsolatedExecution\) \{[\s\S]*?runIsolatedPrePromptSync/);
  assert.match(source, /_dedicatedExecutionRoot && !_claimedIsolatedExecution\) \{[\s\S]*?runGitPreflightDirtyCheck/);
});

test('PROMPT #7403 all repository launch stages use the central deadline table', async () => {
  const source = await readFile(path.join(root, 'src', 'spawn', 'spawn-claude-code.js'), 'utf8');
  assert.doesNotMatch(source, /deadline\s*:\s*false/);
  for (const stage of ['pre_pull_sync', 'repository_status', 'repository_snapshot']) {
    assert.match(source, new RegExp(`_runLaunchStage\\(\\s*'${stage}'`), `missing ${stage} launch stage`);
  }
});
