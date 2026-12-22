import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from './helpers/sqlite.mjs';

import { buildNeedsYouEntries } from '../src/needs-you.js';
import {
  classifyProvisioningFailure,
  evaluateProvisioningFailureStreak,
  listIsolationTelemetry,
  listProvisioningQuarantineAlerts,
  recordIsolationTelemetry,
} from '../src/worktree-run-isolation.js';

const exactFailure = '_isoAssertPoolWorkerRuntimeCompatibility is not a function';

test('programming TypeErrors and deliberate safety refusals retain distinct provisioning reasons', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const programming = classifyProvisioningFailure('required', new TypeError('_isoAssertPoolWorkerRuntimeCompatibility is not a function'));
    const refusalError = Object.assign(new Error("configured 'node' but pool worker executes under 'electron'"), {
      code: 'POOL_WORKER_RUNTIME_SAFETY_REFUSAL',
      kind: 'safety_refusal',
    });
    const refusal = classifyProvisioningFailure('required', refusalError);
    recordIsolationTelemetry(db, {
      slug: 'reason-categories',
      eventType: 'provisioning-failure',
      severity: 'error',
      detail: programming.detail,
      metadata: { reasonCode: programming.reasonCode },
    });
    recordIsolationTelemetry(db, {
      slug: 'reason-categories',
      eventType: 'provisioning-failure',
      severity: 'error',
      detail: refusal.detail,
      metadata: { reasonCode: refusal.reasonCode },
    });
    const rows = listIsolationTelemetry(db, { slug: 'reason-categories' });
    assert.match(rows.find(row => row.metadata.reasonCode === 'programming-error').detail, /^programming-error: TypeError:/);
    assert.match(rows.find(row => row.metadata.reasonCode === 'safety-refusal').detail, /^safety-refusal:/);
  } finally {
    db.close();
  }
});

test('three pool failures surface an active Needs You card with verbatim evidence and occurrence bounds', () => {
  const db = new DatabaseSync(':memory:');
  try {
    let streak;
    for (let count = 1; count <= 3; count += 1) {
      streak = evaluateProvisioningFailureStreak(streak, { escalateAfter: 3 });
      const failure = recordIsolationTelemetry(db, {
        slug: 'scratch-quarantine',
        queueRowId: 6135,
        eventType: 'provisioning-failure',
        severity: 'error',
        detail: exactFailure,
        metadata: { dependencyMode: 'pool', stage: 'pool-warmup', consecutiveFailures: count },
      });
      db.prepare('UPDATE worktree_isolation_telemetry SET created_at = ? WHERE id = ?')
        .run(`2026-08-08T00:00:0${count}.000Z`, failure.id);
    }
    assert.equal(streak.justEscalated, true);
    const escalation = recordIsolationTelemetry(db, {
      slug: 'scratch-quarantine',
      queueRowId: 6135,
      eventType: 'provisioning-quarantine-escalated',
      severity: 'error',
      detail: `Worktree dependency-pool provisioning has failed 3 consecutive times. Last error: ${exactFailure}`,
      metadata: { dependencyMode: 'pool', stage: 'pool-warmup', consecutiveFailures: 3 },
    });
    db.prepare('UPDATE worktree_isolation_telemetry SET created_at = ? WHERE id = ?')
      .run('2026-08-08T00:00:04.000Z', escalation.id);

    const quarantines = listProvisioningQuarantineAlerts(db);
    assert.equal(quarantines.length, 1);
    assert.equal(quarantines[0].project, 'scratch-quarantine');
    assert.equal(quarantines[0].detail, exactFailure);
    assert.equal(quarantines[0].consecutiveFailures, 3);
    assert.equal(quarantines[0].firstOccurrenceAt, '2026-08-08T00:00:01.000Z');
    assert.equal(quarantines[0].lastOccurrenceAt, '2026-08-08T00:00:03.000Z');

    const entries = buildNeedsYouEntries({ provisioningQuarantines: quarantines });
    assert.equal(entries.length, 1);
    assert.equal(entries[0].kind, 'provisioning_quarantine');
    assert.equal(entries[0].reason, exactFailure);
    assert.equal(entries[0].metadata.consecutiveFailures, 3);

    recordIsolationTelemetry(db, {
      slug: 'scratch-quarantine',
      eventType: 'provisioning-quarantine-cleared',
      severity: 'info',
      detail: 'recovered',
    });
    assert.deepEqual(listProvisioningQuarantineAlerts(db), []);
  } finally {
    db.close();
  }
});

test('desktop dashboard renders quarantine evidence verbatim and canonical drift top paths', () => {
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.ok(dashboard.includes("item?.kind === 'provisioning_quarantine'"));
  assert.ok(dashboard.includes('data-needs-you-verbatim-detail'));
  assert.ok(dashboard.includes("esc(item.reason || '')"));
  assert.ok(dashboard.includes('Consecutive failures:'));
  assert.ok(dashboard.includes("item?.kind === 'canonical_worktree_drift'"));
  assert.ok(dashboard.includes('Top paths:'));
});
