import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from './helpers/sqlite.mjs';

import { ensureRunLifecycleSchema } from '../src/worktree-run-isolation.js';
import { ensureIntegrationTransactionSchema } from '../src/worktree-run-integration.js';
import { runSettlementJanitor } from '../src/worktree-recovery-spine.js';

const serverSource = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const recoverySource = readFileSync(new URL('../src/worktree-recovery-spine.js', import.meta.url), 'utf8');

test('latency-sensitive janitor mode performs ownership recovery without Git history checks', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE prompts (
      id INTEGER PRIMARY KEY, project TEXT, status TEXT, metadata TEXT,
      prompt_number TEXT, content TEXT, terminal_reason TEXT, owner_pid INTEGER
    )`);
    ensureRunLifecycleSchema(db);
    ensureIntegrationTransactionSchema(db);
    db.prepare(`INSERT INTO prompts
      (id, project, status, metadata, integrated_commit_hash, integration_push_state)
      VALUES (6181, 'orbit', 'completed', '{}', ?, 'integrated-awaiting-push')`)
      .run('a'.repeat(40));
    let gitCalls = 0;

    const result = await runSettlementJanitor({
      db,
      checkCompletedIntegrationReachability: false,
      runGit: async () => {
        gitCalls += 1;
        throw new Error('Git history check escaped latency-sensitive mode');
      },
    });

    assert.equal(gitCalls, 0);
    assert.deepEqual(result.completedIntegrationReachability, []);
  } finally {
    db.close();
  }
});

test('startup and queue polling never run settlement maintenance', () => {
  const pollStart = serverSource.indexOf('async function _pollOutsideBootContext()');
  const pollEnd = serverSource.indexOf('const queueRunnerWatchdogInterval', pollStart);
  const maintenanceStart = serverSource.indexOf('const _runSettlementMaintenance = async');
  const maintenanceEnd = serverSource.indexOf('// Phase 2 startup repair', maintenanceStart);

  assert.ok(pollStart >= 0 && pollEnd > pollStart, 'queue poll block must exist');
  assert.ok(maintenanceStart >= 0 && maintenanceEnd > maintenanceStart, 'deferred maintenance block must exist');
  assert.doesNotMatch(serverSource.slice(pollStart, pollEnd), /_runSettlementJanitor\(/);
  assert.match(serverSource.slice(maintenanceStart, maintenanceEnd), /checkCompletedIntegrationReachability:\s*false/);
  assert.match(serverSource, /_settlementStartupTimer = setTimeout\([\s\S]*?5 \* 60 \* 1000/);
  assert.match(
    recoverySource,
    /const completedIntegrationReachability = checkCompletedIntegrationReachability\s*\? await inspectCompletedIntegrationReachability/,
  );
});

test('historical audits stay off the automatic path and integration fallback is slow-cadence only', () => {
  const mounted = serverSource.indexOf('_bindFirstApp.use(app);');
  const retrySweep = serverSource.slice(
    serverSource.indexOf('const _runRetryableIntegrationSweep = async'),
    serverSource.indexOf('resetStuck();', serverSource.indexOf('const _runRetryableIntegrationSweep = async')),
  );

  assert.ok(mounted >= 0, 'full application mount must exist');
  assert.doesNotMatch(serverSource, /_requestRetryableIntegrationSweep\('startup'\)/);
  assert.doesNotMatch(serverSource, /['"]completed integration reachability audit['"]/);
  assert.match(serverSource.slice(mounted), /_isoRetryIntegrationTimer = setInterval\([\s\S]*?15 \* 60_000/);
  assert.match(serverSource, /defaultRunGitAsync as _isoDefaultRunGitAsync/);
  assert.match(retrySweep, /readGit:\s*_isoDefaultRunGitAsync/);
});
