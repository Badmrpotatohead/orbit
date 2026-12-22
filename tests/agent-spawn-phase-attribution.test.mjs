import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const spawnSource = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

test('spawn phases update both the global watchdog phase and the owning causal breadcrumb', () => {
  assert.match(spawnSource, /const _globalLaunchPhase = typeof dependencies\._setLaunchPhase/);
  assert.match(spawnSource, /_globalLaunchPhase\(label\);\s*claim\.markSpawnPhase\?\.\(label\);/);
  assert.match(spawnSource, /_launchPhase\(`launch:run-context:\$\{slug\}`\);/);
  assert.match(spawnSource, /const _enterLaunchStage = \(stage, options\) => \{\s*_launchPhase\(`launch:\$\{stage\}:\$\{slug\}`\);/);
  assert.match(spawnSource, /const _runLaunchStage = \(stage, operation, options\) => \{\s*_launchPhase\(`launch:\$\{stage\}:\$\{slug\}`\);/);
  assert.match(spawnSource, /launchStageTimings: \{\s*launchAttemptId: claim\.launchAttemptId,\s*stages:/);
});

test('server attributes spawn phases without changing the stable I/O ownership label', () => {
  assert.match(serverSource, /claim\.heavyOpLabel = heavyOpLabel;\s*claim\.markSpawnPhase = \(phaseLabel\) => \{/);
  assert.match(serverSource, /launchContext\?\.setPhase\?\.\(`\$\{phase\}#\$\{claim\.rowId \|\| targetRowId \|\| '\?'\}`\);/);
  assert.match(serverSource, /\(\{ setPhase \}\) => spawnClaudeCode\(slug, 'queue-runner', row\.id, \{ setPhase \}\)/);
  assert.match(serverSource, /updateHeavyOpLabel\(op, `\$\{heavyOpLabel\}:\$\{phase\}`, \{ phaseKind \}\);/);
  assert.match(serverSource, /claim\.runGit = bindRunGitToHeavyOp\(_isoDefaultRunGitAsync, heavyOpLabel\);/);
});
