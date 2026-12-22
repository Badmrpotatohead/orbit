// Prompt #6695 regression: identity cache expiry must never put Git or
// filesystem probes back on the server turn. Cold observations fail open,
// start one asynchronous hydration, and use the in-memory result afterward.
import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  PUBLICATION_SHADOW_EVENTS,
  _resetSerializationIdentityCacheForTests,
  createPublicationShadowRuntime,
  ensurePublicationShadowSchema,
  resolveRepositorySerializationIdentityAsync,
  resolveRepositorySerializationIdentityCached,
} from '../src/publication-shadow.js';

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

function hydratedResult(repositoryPath) {
  return {
    ok: true,
    status: 'resolved',
    repositoryPath,
    gitCommonDir: join(repositoryPath, '.git'),
    bare: false,
  };
}

function observation(repositoryPath, key) {
  return {
    adapter: 'normal-publication',
    sourceSite: 'finalization-publish:publication-requested',
    repositoryPath,
    project: 'orbit',
    queueRowId: 10,
    attemptId: 'attempt-1',
    candidateCommit: A,
    targetRemote: 'origin',
    targetRef: 'refs/heads/master',
    baselineCommit: B,
    eventType: PUBLICATION_SHADOW_EVENTS.PUBLICATION_REQUESTED,
    observationKey: key,
  };
}

test('#6695 cold shadow observation is cache-only and a repeated observation uses one async hydration', async () => {
  _resetSerializationIdentityCacheForTests();
  const repositoryPath = join(tmpdir(), 'orbit-6695-cache-only');
  const db = new DatabaseSync(':memory:');
  let hydrations = 0;
  try {
    ensurePublicationShadowSchema(db);
    const hydrateIdentity = input => resolveRepositorySerializationIdentityAsync({
      ...input,
      identityResolver: async ({ repositoryPath: root }) => {
        hydrations += 1;
        await new Promise(resolveWait => setImmediate(resolveWait));
        return hydratedResult(root);
      },
    });
    const runtime = createPublicationShadowRuntime({ db, enabled: true, hydrateIdentity });

    const cold = runtime.observe(observation(repositoryPath, 'cache:cold'));
    assert.equal(cold.observed, false);
    assert.equal(cold.reason, 'identity-unavailable');
    assert.equal(hydrations, 0, 'the cache-only observation must not run hydration inline');

    await hydrateIdentity({ repositoryPath });
    assert.equal(hydrations, 1, 'the explicit waiter must join the observation hydration');
    const warm = runtime.observe(observation(repositoryPath, 'cache:warm'));
    assert.equal(warm.observed, true);
    assert.equal(hydrations, 1);
  } finally {
    db.close();
    _resetSerializationIdentityCacheForTests();
  }
});

test('#6695 expiry is a pure cache miss and concurrent refreshes are single-flight', async () => {
  _resetSerializationIdentityCacheForTests();
  const repositoryPath = join(tmpdir(), 'orbit-6695-expiry');
  let clock = 1_000;
  let hydrations = 0;
  let releaseRefresh;
  const refreshGate = new Promise(resolveWait => { releaseRefresh = resolveWait; });
  const identityResolver = async ({ repositoryPath: root }) => {
    hydrations += 1;
    if (hydrations > 1) await refreshGate;
    return hydratedResult(root);
  };

  const initial = await resolveRepositorySerializationIdentityAsync({ repositoryPath, identityResolver, now: () => clock });
  assert.equal(initial.ok, true);
  assert.equal(hydrations, 1);
  assert.equal(resolveRepositorySerializationIdentityCached({ repositoryPath, now: clock + 1 }).ok, true);

  clock += 11 * 60_000;
  const expired = resolveRepositorySerializationIdentityCached({ repositoryPath, now: clock });
  assert.equal(expired.ok, false);
  assert.equal(expired.status, 'identity-unavailable');
  assert.equal(hydrations, 1, 'cache expiry itself must perform no I/O');

  const first = resolveRepositorySerializationIdentityAsync({ repositoryPath, identityResolver, now: () => clock });
  const second = resolveRepositorySerializationIdentityAsync({ repositoryPath, identityResolver, now: () => clock });
  await new Promise(resolveWait => setImmediate(resolveWait));
  assert.equal(hydrations, 2, 'concurrent refreshes must collapse onto one worker job');
  releaseRefresh();
  const [one, two] = await Promise.all([first, second]);
  assert.equal(one.repositoryIdentity, two.repositoryIdentity);
  assert.equal(hydrations, 2);
  _resetSerializationIdentityCacheForTests();
});

test('#6695 failed hydration is briefly cached to prevent an invalid-repository retry storm', async () => {
  _resetSerializationIdentityCacheForTests();
  const repositoryPath = join(tmpdir(), 'orbit-6695-negative-cache');
  let clock = 1_000;
  let hydrations = 0;
  const identityResolver = async ({ repositoryPath: root }) => {
    hydrations += 1;
    return { ok: false, status: 'invalid-repository', repositoryPath: root, reason: 'fixture failure' };
  };
  const first = await resolveRepositorySerializationIdentityAsync({ repositoryPath, identityResolver, now: () => clock });
  const second = await resolveRepositorySerializationIdentityAsync({ repositoryPath, identityResolver, now: () => clock });
  assert.equal(first.status, 'invalid-repository');
  assert.equal(second.status, 'invalid-repository');
  assert.equal(hydrations, 1);

  clock += 6_000;
  await resolveRepositorySerializationIdentityAsync({ repositoryPath, identityResolver, now: () => clock });
  assert.equal(hydrations, 2, 'negative cache expiry permits one bounded retry');
  _resetSerializationIdentityCacheForTests();
});
