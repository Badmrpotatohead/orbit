// Corpus schema v2: a run's review outcome (goals verified/total, 0-100
// quality) reaches its contribution after the fact — whether the contribution
// is still awaiting the consent choice, queued, mid-flight, or already sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import {
  CORPUS_REVIEWED_SCHEMA_VERSION,
  validateCorpusContribution,
} from '../src/benchmark-corpus-schema.js';
import { createCorpusConsentService } from '../src/benchmark-corpus-consent.js';
import { createCorpusContributionOutbox } from '../src/benchmark-corpus-outbox.js';
import { createCorpusContributionDelivery } from '../src/benchmark-corpus-delivery.js';
import { corpusRunReviewOutcome } from '../src/benchmark-review.js';

const fixtureUrl = new URL('./fixtures/benchmark-corpus-v1.json', import.meta.url);
const clone = value => structuredClone(value);
const REVIEW = { goalsVerified: 2, goalsTotal: 3, quality: 81.5 };

async function v1Contribution(id = '00000001-e89b-42d3-a456-426614174000') {
  const fixture = JSON.parse(await readFile(fixtureUrl, 'utf8'));
  return { ...clone(fixture.entries[0]), id };
}

function memoryOutbox(initial = {
  version: 3, contributionDefault: true, pendingRemoteRevoke: null, remoteRevokeCompleted: false, entries: [], pendingConsent: [],
}) {
  let persisted = clone(initial);
  const outbox = createCorpusContributionOutbox({
    load: () => clone(persisted),
    save: next => { persisted = clone(next); },
  });
  return { outbox, persisted: () => clone(persisted) };
}

function response(status, body = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => null },
    json: async () => clone(body),
  };
}

// ── schema ────────────────────────────────────────────────────────────────

test('schema accepts v1, legacy v2, and v3 with explicit graded or ungraded reviews', async () => {
  const base = await v1Contribution();
  assert.doesNotThrow(() => validateCorpusContribution(base));
  assert.doesNotThrow(() => validateCorpusContribution({ ...base, schemaVersion: 2, review: REVIEW }));
  assert.doesNotThrow(() => validateCorpusContribution({
    ...base, schemaVersion: 2, review: { goalsVerified: null, goalsTotal: null, quality: 40 },
  }));
  assert.doesNotThrow(() => validateCorpusContribution({ ...base, schemaVersion: 2, review: null }));
  assert.doesNotThrow(() => validateCorpusContribution({ ...base, schemaVersion: 3, review: { gradeStatus: 'graded', ...REVIEW } }));
  assert.doesNotThrow(() => validateCorpusContribution({ ...base, schemaVersion: 3, review: { gradeStatus: 'ungraded', goalsVerified: null, goalsTotal: null, quality: null } }));

  const invalid = [
    { ...base, review: REVIEW },
    { ...base, schemaVersion: 2 },
    { ...base, schemaVersion: 3, review: null },
    { ...base, schemaVersion: 2, review: { ...REVIEW, goalsVerified: 4 } },
    { ...base, schemaVersion: 2, review: { ...REVIEW, goalsTotal: 0, goalsVerified: 0 } },
    { ...base, schemaVersion: 2, review: { ...REVIEW, goalsTotal: null } },
    { ...base, schemaVersion: 2, review: { ...REVIEW, quality: 100.5 } },
    { ...base, schemaVersion: 2, review: { goalsVerified: null, goalsTotal: null, quality: null } },
    { ...base, schemaVersion: 2, review: { ...REVIEW, notes: 'reviewer commentary never leaves' } },
  ];
  for (const candidate of invalid) {
    assert.throws(() => validateCorpusContribution(candidate), TypeError, JSON.stringify(candidate.review));
  }
});

// ── per-run review reduction ──────────────────────────────────────────────

test('a single judge card yields its verified goal count and quality', () => {
  const outcome = {
    runId: 7,
    scorecard: {
      quality: 72,
      goals: [
        { index: 0, status: 'full', note: 'never shared' },
        { index: 1, status: 'partial' },
        { index: 2, status: 'full' },
      ],
    },
  };
  assert.deepEqual(corpusRunReviewOutcome(outcome, { goalCount: 3 }), {
    gradeStatus: 'graded', goalsVerified: 2, goalsTotal: 3, quality: 72,
  });
});

test('two judges use the verdict majority rule and the agreed quality', () => {
  const outcome = {
    scorecard: { quality: 60, goals: [{ index: 0, status: 'full' }, { index: 1, status: 'full' }] },
    secondScorecard: { quality: 90, goals: [{ index: 0, status: 'full' }, { index: 1, status: 'missed' }] },
    agreement: { quality: 75 },
  };
  // Goal 1: one full vs one missed -> full >= partial+missed -> verified (same as normalizeRunResult).
  assert.deepEqual(corpusRunReviewOutcome(outcome, { goalCount: 2 }), {
    gradeStatus: 'graded', goalsVerified: 2, goalsTotal: 2, quality: 75,
  });
  const noAgreement = { ...outcome, agreement: undefined };
  assert.equal(corpusRunReviewOutcome(noAgreement, { goalCount: 2 }).quality, 75);
  const split = {
    scorecard: { quality: 50, goals: [{ index: 0, status: 'partial' }] },
    secondScorecard: { quality: 50, goals: [{ index: 0, status: 'full' }] },
  };
  assert.equal(corpusRunReviewOutcome(split, { goalCount: 1 }).goalsVerified, 1);
  const lost = {
    scorecard: { quality: 50, goals: [{ index: 0, status: 'partial' }] },
    secondScorecard: { quality: 50, goals: [{ index: 0, status: 'missed' }] },
  };
  assert.equal(corpusRunReviewOutcome(lost, { goalCount: 1 }).goalsVerified, 0);
});

test('no goals (prose) shares quality only; an ungraded run is preserved explicitly', () => {
  assert.deepEqual(corpusRunReviewOutcome({ scorecard: { quality: 88 } }, { goalCount: 0 }), {
    gradeStatus: 'graded', goalsVerified: null, goalsTotal: null, quality: 88,
  });
  assert.deepEqual(corpusRunReviewOutcome({ scorecard: null, reviewError: 'timeout' }, { goalCount: 3 }), {
    gradeStatus: 'ungraded', goalsVerified: null, goalsTotal: null, quality: null,
  });
  assert.deepEqual(corpusRunReviewOutcome({ scorecard: { quality: null } }, { goalCount: 0 }), {
    gradeStatus: 'ungraded', goalsVerified: null, goalsTotal: null, quality: null,
  });
});

// ── consent service (review lands before the consent choice) ─────────────

test('a review that lands before the choice rides along when the user contributes', async () => {
  const written = [];
  const contribution = await v1Contribution();
  const sync = createCorpusConsentService({
    extractor: () => clone(contribution),
    outbox: {
      getContributionDefault: () => false,
      listPending: () => [],
      writeMany: (entries, options) => written.push({ entries: clone(entries), options: clone(options) }),
      attachReview: () => 0,
    },
  });
  sync.stageCompletedRun({}, { consentKey: '12', runId: 44 });
  assert.equal(sync.attachReview('12', 44, REVIEW), 1);
  assert.equal(sync.attachReview('12', 45, REVIEW), 0, 'other runs are untouched');
  sync.resolveConsent('12', 'contribute');

  assert.equal(written.length, 1);
  assert.equal(written[0].entries[0].schemaVersion, CORPUS_REVIEWED_SCHEMA_VERSION);
  assert.deepEqual(written[0].entries[0].review, { gradeStatus: 'graded', ...REVIEW });
  assert.deepEqual(written[0].options.localRefs, [{ jobId: '12', runId: '44' }]);
});

test('a declined run never receives a review and nothing is written', async () => {
  const contribution = await v1Contribution();
  const { outbox } = memoryOutbox();
  outbox.setContributionDefault(false);
  const service = createCorpusConsentService({
    extractor: () => clone(contribution),
    outbox: {
      getContributionDefault: () => outbox.getContributionDefault(),
      listPending: () => outbox.listPendingCorpusContributions(),
      writeMany: (entries, options) => outbox.writeCorpusContributions(entries, options),
      attachReview: options => outbox.attachReview(options),
    },
  });
  service.stageCompletedRun({}, { consentKey: '12', runId: 44 });
  service.resolveConsent('12', 'decline');
  assert.equal(service.attachReview('12', 44, REVIEW), 0);
  assert.equal(outbox.getState().entries.length, 0);
});

test('an ungraded run remains in the outgoing corpus contribution payload', async () => {
  const { outbox } = memoryOutbox();
  const contribution = await v1Contribution();
  outbox.writeCorpusContributions([contribution], { localRefs: [{ jobId: '15', runId: '81' }] });
  const review = corpusRunReviewOutcome({ scorecard: null, reviewError: 'evaluator unavailable' }, { goalCount: 2 });
  assert.equal(outbox.attachReview({ jobId: '15', runId: '81', review }), 1);
  const claim = outbox.claimPending({ attemptId: 'ungraded-payload' });
  assert.equal(claim.contribution.schemaVersion, 3);
  assert.deepEqual(claim.contribution.review, {
    gradeStatus: 'ungraded', goalsVerified: null, goalsTotal: null, quality: null,
  });
});

test('pending consent and its later review survive an outbox restart', async () => {
  let persisted = {
    version: 3, contributionDefault: false, pendingRemoteRevoke: null,
    remoteRevokeCompleted: false, entries: [], pendingConsent: [],
  };
  const makeOutbox = () => createCorpusContributionOutbox({
    load: () => clone(persisted),
    save: next => { persisted = clone(next); },
  });
  const asConsentOutbox = outbox => ({
    getContributionDefault: () => outbox.getContributionDefault(),
    getStatus: () => outbox.getStatus(),
    listPending: () => outbox.listPendingCorpusContributions(),
    writeMany: (entries, options) => outbox.writeCorpusContributions(entries, options),
    setContributionDefault: enabled => outbox.setContributionDefault(enabled),
    revoke: () => outbox.revoke(),
    attachReview: options => outbox.attachReview(options),
    stagePendingConsent: options => outbox.stagePendingConsent(options),
    listPendingConsent: jobId => outbox.listPendingConsent(jobId),
    attachPendingConsentReview: options => outbox.attachPendingConsentReview(options),
    resolvePendingConsent: (jobId, options) => outbox.resolvePendingConsent(jobId, options),
  });
  const contribution = await v1Contribution();
  const firstOutbox = makeOutbox();
  const firstService = createCorpusConsentService({ extractor: () => clone(contribution), outbox: asConsentOutbox(firstOutbox) });
  firstService.stageCompletedRun({}, { consentKey: 'job-19', runId: 71 });
  assert.equal(persisted.pendingConsent.length, 1);
  assert.equal(firstService.getState('job-19').awaitingChoice, true);

  const restartedOutbox = makeOutbox();
  const restartedService = createCorpusConsentService({ extractor: () => clone(contribution), outbox: asConsentOutbox(restartedOutbox) });
  assert.equal(restartedService.attachReview('job-19', 71, REVIEW), 1);
  const decision = restartedService.resolveConsent('job-19', 'contribute');
  assert.equal(decision.contributed, true);
  assert.equal(restartedOutbox.getState().pendingConsent.length, 0);
  assert.equal(restartedOutbox.getState().entries[0].contribution.schemaVersion, 3);
  assert.deepEqual(restartedOutbox.getState().entries[0].contribution.review, { gradeStatus: 'graded', ...REVIEW });
});

test('contributionDefault queues a completed run immediately without a UI consent decision', async () => {
  const { outbox } = memoryOutbox();
  const contribution = await v1Contribution();
  outbox.setContributionDefault(true);
  const service = createCorpusConsentService({ extractor: () => clone(contribution), outbox: {
    getContributionDefault: () => outbox.getContributionDefault(),
    listPending: () => outbox.listPendingCorpusContributions(),
    writeMany: (entries, options) => outbox.writeCorpusContributions(entries, options),
    setContributionDefault: enabled => outbox.setContributionDefault(enabled),
    revoke: () => outbox.revoke(),
    attachReview: options => outbox.attachReview(options),
  } });
  service.stageCompletedRun({}, { consentKey: 'http-job', runId: 72 }, { idFactory: () => '323e4567-e89b-42d3-a456-426614174002', now: () => '2026-08-27T12:00:00.000Z' });
  assert.equal(outbox.listPendingCorpusContributions().length, 1);
  assert.equal(service.getState('http-job').awaitingChoice, false);
});

// ── outbox (review lands after the choice) ────────────────────────────────

test('a queued contribution is upgraded in place and its run ref never leaves the machine', async () => {
  const { outbox } = memoryOutbox();
  outbox.writeCorpusContributions([await v1Contribution()], { localRefs: [{ jobId: '12', runId: '44' }] });

  assert.equal(outbox.attachReview({ jobId: '12', runId: '44', review: REVIEW }), 1);
  const [entry] = outbox.getState().entries;
  assert.equal(entry.delivery.state, 'pending');
  assert.equal(entry.contribution.schemaVersion, 3);
  assert.deepEqual(entry.localRef, { jobId: '12', runId: '44' });

  const claim = outbox.claimPending({ attemptId: 'a1' });
  assert.equal(Object.hasOwn(claim.contribution, 'localRef'), false);
  assert.doesNotMatch(JSON.stringify(claim.contribution), /"jobId"|"runId"/);
});

test('a sent contribution goes back to pending so the server can attach the review', async () => {
  const { outbox } = memoryOutbox();
  const contribution = await v1Contribution();
  outbox.writeCorpusContributions([contribution], { localRefs: [{ jobId: '12', runId: '44' }] });
  outbox.claimPending({ attemptId: 'a1' });
  outbox.completeClaim({ contributionId: contribution.id, attemptId: 'a1' });
  assert.equal(outbox.getState().entries[0].delivery.state, 'sent');

  outbox.attachReview({ jobId: '12', runId: '44', review: REVIEW });
  const [entry] = outbox.getState().entries;
  assert.equal(entry.delivery.state, 'pending');
  assert.equal(entry.delivery.attempts, 0);
  assert.equal(entry.contribution.id, contribution.id, 'same id: the server upserts the review');
});

test('a review landing mid-flight triggers exactly one follow-up send', async () => {
  const { outbox } = memoryOutbox();
  const contribution = await v1Contribution();
  outbox.writeCorpusContributions([contribution], { localRefs: [{ jobId: '12', runId: '44' }] });
  const claim = outbox.claimPending({ attemptId: 'a1' });
  assert.equal(claim.contribution.schemaVersion, 1);

  outbox.attachReview({ jobId: '12', runId: '44', review: REVIEW });
  assert.equal(outbox.getState().entries[0].delivery.resendAfterSend, true);
  outbox.completeClaim({ contributionId: contribution.id, attemptId: 'a1' });

  let [entry] = outbox.getState().entries;
  assert.equal(entry.delivery.state, 'pending');
  assert.equal(Object.hasOwn(entry.delivery, 'resendAfterSend'), false);
  const next = outbox.claimPending({ attemptId: 'a2' });
  assert.equal(next.contribution.schemaVersion, 3);
  outbox.completeClaim({ contributionId: contribution.id, attemptId: 'a2' });
  [entry] = outbox.getState().entries;
  assert.equal(entry.delivery.state, 'sent');
});

test('schema-rejected, unreferenced, and revoke-fenced contributions are left alone', async () => {
  const { outbox } = memoryOutbox();
  const failed = await v1Contribution('00000001-e89b-42d3-a456-426614174000');
  const legacy = await v1Contribution('00000002-e89b-42d3-a456-426614174000');
  outbox.writeCorpusContributions([failed], { localRefs: [{ jobId: '12', runId: '44' }] });
  outbox.writeCorpusContributions([legacy]);
  outbox.claimPending({ attemptId: 'a1' });
  outbox.releaseClaim({ contributionId: failed.id, attemptId: 'a1', state: 'failed', lastError: { code: 'schema' } });

  assert.equal(outbox.attachReview({ jobId: '12', runId: '44', review: REVIEW }), 0);
  assert.equal(outbox.getState().entries.every(entry => entry.contribution.schemaVersion === 1), true);

  outbox.writeCorpusContributions([await v1Contribution('00000003-e89b-42d3-a456-426614174000')],
    { localRefs: [{ jobId: '13', runId: '1' }] });
  outbox.beginRemoteRevoke();
  assert.equal(outbox.attachReview({ jobId: '13', runId: '1', review: REVIEW }), 0);
});

test('an outbox saved before v2 (no localRef, no review) still loads', async () => {
  const { outbox } = memoryOutbox({
    version: 2, contributionDefault: false, pendingRemoteRevoke: null, remoteRevokeCompleted: false,
    entries: [{
      contribution: await v1Contribution(),
      delivery: { state: 'sent', attempts: 1, nextAttemptAt: null, lastError: null, attemptId: null },
    }],
  });
  assert.equal(outbox.getState().entries.length, 1);
});

// ── delivery against a server that predates schema v2 ────────────────────

test('an old server rejecting v3 keeps the contribution pending instead of failing it', async () => {
  const { outbox } = memoryOutbox();
  const contribution = await v1Contribution();
  outbox.writeCorpusContributions([contribution], { localRefs: [{ jobId: '12', runId: '44' }] });
  outbox.attachReview({ jobId: '12', runId: '44', review: REVIEW });

  const delivery = createCorpusContributionDelivery({
    outbox,
    fetchImpl: async () => response(400, {
      error: 'invalid_corpus_contribution',
      message: 'Invalid corpus contribution at contribution.review: unknown key',
    }),
    getApiKey: async () => 'sk_test',
    idFactory: () => 'a1',
    setTimer: () => ({ unref() {} }),
    logFn: () => {},
  });
  await delivery.flush();
  const [entry] = outbox.getState().entries;
  assert.equal(entry.delivery.state, 'pending');
  assert.equal(entry.delivery.lastError.code, 'deployment_mismatch');
  assert.ok(entry.delivery.nextAttemptAt);
});

test('a genuine v3 schema rejection still fails closed', async () => {
  const { outbox } = memoryOutbox();
  const contribution = await v1Contribution();
  outbox.writeCorpusContributions([contribution], { localRefs: [{ jobId: '12', runId: '44' }] });
  outbox.attachReview({ jobId: '12', runId: '44', review: REVIEW });
  const delivery = createCorpusContributionDelivery({
    outbox,
    fetchImpl: async () => response(400, {
      error: 'invalid_corpus_contribution',
      message: 'Invalid corpus contribution at contribution.review.quality: expected 0-100',
    }),
    getApiKey: async () => 'sk_test',
    idFactory: () => 'a1',
    setTimer: () => ({ unref() {} }),
    logFn: () => {},
  });
  await delivery.flush();
  assert.equal(outbox.getState().entries[0].delivery.state, 'failed');
});
