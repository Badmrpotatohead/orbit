import assert from 'node:assert/strict';
import test from 'node:test';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  ISOLATION_TELEMETRY_EVENTS,
  POOL_PLAIN_WORKTREE_FALLBACK_TELEMETRY_EVENT,
  listIsolationTelemetry,
  recordIsolationTelemetry,
} from '../src/worktree-run-isolation.js';

test('#6329 plain-worktree fallback is accepted and persisted as isolation telemetry', () => {
  const db = new DatabaseSync(':memory:');
  assert.equal(POOL_PLAIN_WORKTREE_FALLBACK_TELEMETRY_EVENT, 'pool-plain-worktree-fallback');
  assert.ok(ISOLATION_TELEMETRY_EVENTS.includes(POOL_PLAIN_WORKTREE_FALLBACK_TELEMETRY_EVENT));

  const recorded = recordIsolationTelemetry(db, {
    slug: 'orbit',
    queueRowId: 6325,
    eventType: POOL_PLAIN_WORKTREE_FALLBACK_TELEMETRY_EVENT,
    severity: 'warning',
    detail: 'dependency-pool preparation failed',
    metadata: {
      stage: 'pool-warmup',
      fallbackDependencyMode: 'none',
      sharedCanonicalCheckout: false,
    },
  });

  assert.equal(recorded.eventType, POOL_PLAIN_WORKTREE_FALLBACK_TELEMETRY_EVENT);
  const [persisted] = listIsolationTelemetry(db, { slug: 'orbit' });
  assert.equal(persisted.queueRowId, 6325);
  assert.equal(persisted.eventType, POOL_PLAIN_WORKTREE_FALLBACK_TELEMETRY_EVENT);
  assert.equal(persisted.metadata.stage, 'pool-warmup');
  assert.equal(persisted.metadata.sharedCanonicalCheckout, false);
  db.close();
});

test('#6329 unknown telemetry events remain rejected', () => {
  const db = new DatabaseSync(':memory:');
  assert.throws(
    () => recordIsolationTelemetry(db, {
      slug: 'orbit',
      eventType: 'not-a-real-isolation-event',
      detail: 'fixture',
    }),
    /unknown isolation telemetry event/,
  );
  db.close();
});
