// #7961 HX — measured 2026-10-06: under machine load the writer gate's startup
// identity hydration for a configured project timed out ("git task:
// resolve-repository-serialization-identity ... timed out after 30000ms"). The
// gate recorded that as `identity_contradiction`, so the first shipped verdict
// for the repository ~60s later was refused, and the operator's
// /reverify-settle answered ok:true while the row stayed `failed`. A resolver
// that could not answer is an unavailability, not a contradiction: the gate
// must answer with the awaitable deferral, and only a definitive answer may be
// reported as a contradiction.
import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from './helpers/sqlite.mjs';
import {
  authorizePublicationMutation,
  awaitDeferredPublicationWriterIdentity,
  configurePublicationWriterGateRuntime,
  resetPublicationWriterGateRuntimeForTests,
  waitForPublicationWriterGateHydration,
  WRITER_GATE_RESULTS,
} from '../src/publication-writer-gate.js';

afterEach(() => resetPublicationWriterGateRuntimeForTests());

mkdirSync('.orbit/tmp', { recursive: true });
const repo = resolve(mkdtempSync(join('.orbit/tmp', 'writer-gate-7961-')));
const resolved = {
  ok: true,
  status: 'resolved',
  repositoryPath: repo,
  repositoryIdentity: `git-common-dir:${createHash('sha256').update(repo).digest('hex')}`,
  comparisonKey: join(repo, '.git').toLowerCase(),
  gitCommonDir: join(repo, '.git'),
  bare: false,
};

function configureWith(answers) {
  const calls = [];
  const db = new DatabaseSync(':memory:');
  configurePublicationWriterGateRuntime({
    db,
    projects: { fixture: { path: repo } },
    identityResolver: async request => { calls.push(request); return answers.shift() || resolved; },
  });
  return { db, calls };
}

test('a timed-out identity hydration defers authorization and the same gate permits after the re-hydration', async () => {
  const { db, calls } = configureWith([{ ok: false, status: 'identity-unavailable', repositoryPath: repo,
    reason: 'git task:resolve-repository-serialization-identity timed out after 30000ms' }]);
  try {
    await waitForPublicationWriterGateHydration();
    const first = authorizePublicationMutation({ repositoryPath: repo, writerSite: 'queue:setVerdict:shipped' });
    assert.equal(first.result, WRITER_GATE_RESULTS.AUTHORITY_UNAVAILABLE, JSON.stringify(first));
    assert.equal(first.deferred, true);
    assert.equal(first.reason, 'repository identity hydration pending');
    assert.match(first.previousHydrationFailure, /timed out/);

    const awaited = await awaitDeferredPublicationWriterIdentity({ repositoryPath: repo });
    assert.equal(awaited.ok, true, JSON.stringify(awaited));
    const second = authorizePublicationMutation({ repositoryPath: repo, writerSite: 'queue:setVerdict:shipped' });
    assert.equal(second.result, WRITER_GATE_RESULTS.LEGACY_PERMIT, JSON.stringify(second));
    assert.equal(calls.length, 2, 'exactly one startup hydration and one re-hydration');
  } finally { db.close(); }
});

test('a definitive identity answer is still a contradiction and is not deferred', async () => {
  const { db } = configureWith([
    { ok: false, status: 'invalid-repository', repositoryPath: repo, reason: 'not a git repository' },
    { ok: false, status: 'invalid-repository', repositoryPath: repo, reason: 'not a git repository' },
  ]);
  try {
    await waitForPublicationWriterGateHydration();
    const refused = authorizePublicationMutation({ repositoryPath: repo, writerSite: 'queue:setVerdict:shipped' });
    assert.equal(refused.result, WRITER_GATE_RESULTS.IDENTITY_CONTRADICTION, JSON.stringify(refused));
    assert.equal(refused.deferred, false);
  } finally { db.close(); }
});
