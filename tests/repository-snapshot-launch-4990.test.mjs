import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const server = readFileSync(join(process.cwd(), 'src', 'server.js'), 'utf8');
const spawnSource = readFileSync(join(process.cwd(), 'src', 'spawn', 'spawn-claude-code.js'), 'utf8');
const paths = readFileSync(join(process.cwd(), 'src', 'paths.js'), 'utf8');
const protectedLaunch = readFileSync(join(process.cwd(), 'src', 'protected-run-launch.js'), 'utf8');

test('root snapshot is captured and persisted before any coding process spawn', () => {
  const implStart = spawnSource.indexOf('async function _spawnClaudeCodeImpl');
  assert.notEqual(implStart, -1);
  const baseline = spawnSource.indexOf('provisionProtectedRunLaunch({', implStart);
  const firstAgentSpawn = Math.min(
    ...['spawnAntigravityHeadless', 'spawnAgentPtyAsChild({', 'runApiExecutor({']
      .map(marker => spawnSource.indexOf(marker, baseline))
      .filter(index => index >= 0),
  );
  assert.ok(baseline > implStart);
  assert.ok(firstAgentSpawn > baseline);
  assert.match(spawnSource.slice(baseline, firstAgentSpawn), /_launchSnapshot = provisioned\.rootSnapshot/);
  assert.match(protectedLaunch, /const \{ snapshot \} = await ensureSnapshot\(/);
  assert.match(protectedLaunch, /guardRetired: true/);
});

test('fallback snapshot failures are terminal and ordinary log cleanup does not own artifacts', () => {
  assert.match(spawnSource, /const outcome = snapshotFailureOutcome\(snapshotError\)/);
  assert.match(spawnSource, /failureEvidence: snapshotFailureEvidence\(snapshotError, 'provision-protected-run'\)/);
  assert.match(spawnSource, /queueSetTerminalReason\(row\.id, reason\)/);
  assert.match(spawnSource, /releaseLock\(sessionId\);\s*return _exitPreRegistration\('repository-snapshot'/);
  assert.match(paths, /repositorySnapshotsDir = join\(orbitDir, 'run-artifacts', 'repository-snapshots'\)/);
  assert.doesNotMatch(paths, /promptLogsDir\s*=\s*repositorySnapshotsDir/);
});
