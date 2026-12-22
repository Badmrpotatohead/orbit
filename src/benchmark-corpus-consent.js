// Consent precedence and revoke lifecycle for corpus Phase 1 (#6754).

import { extractCorpusContribution } from './benchmark-corpus-extractor.js';
import { extractEverydayContribution } from './benchmark-corpus-everyday.js';
import {
  CORPUS_REVIEWED_SCHEMA_VERSION,
  validateCorpusContribution,
  validateCorpusReview,
} from './benchmark-corpus-schema.js';
import {
  attachCorpusContributionReview,
  attachPendingConsentReview,
  beginCorpusContributionRemoteRevoke,
  getCorpusContributionDefault,
  getCorpusContributionOutboxStatus,
  getCorpusEverydayDefault,
  listPendingCorpusContributions,
  listPendingCorpusConsent,
  resolvePendingCorpusConsent,
  stagePendingCorpusConsent,
  setCorpusContributionDefault,
  setCorpusEverydayDefault,
  writeCorpusContributions,
  writeCorpusEverydayContribution,
} from './benchmark-corpus-outbox.js';
import { flushCorpusContributions } from './benchmark-corpus-delivery.js';

const DECISIONS = new Set(['contribute', 'decline', 'dismiss']);
const DEFAULT_OUTBOX = {
  getContributionDefault: getCorpusContributionDefault,
  getStatus: getCorpusContributionOutboxStatus,
  listPending: listPendingCorpusContributions,
  writeMany: writeCorpusContributions,
  setContributionDefault: setCorpusContributionDefault,
  getEverydayDefault: getCorpusEverydayDefault,
  setEverydayDefault: setCorpusEverydayDefault,
  writeEveryday: writeCorpusEverydayContribution,
  revoke: beginCorpusContributionRemoteRevoke,
  attachReview: attachCorpusContributionReview,
  stagePendingConsent: stagePendingCorpusConsent,
  listPendingConsent: listPendingCorpusConsent,
  attachPendingConsentReview,
  resolvePendingConsent: resolvePendingCorpusConsent,
};

export function createCorpusConsentService({
  extractor = extractCorpusContribution,
  everydayExtractor = extractEverydayContribution,
  outbox = DEFAULT_OUTBOX,
  onQueued = outbox === DEFAULT_OUTBOX ? flushCorpusContributions : () => {},
} = {}) {
  // consentKey -> [{ contribution, runId }]. runId stays local; it lets a
  // review that finishes before the consent choice find its contribution.
  const pendingConsent = new Map();
  const contributionReceipts = staged => staged.map(({ contribution: entry }) => ({
    id: entry.id,
    models: (entry.modelConfigs || []).map((config) => config.model).filter(Boolean),
    mode: entry.mode,
    language: entry.language,
    category: entry.promptCategory,
  }));
  return {
    stageCompletedRun(record, context = {}, options = {}) {
      const consentKey = String(context.consentKey ?? '').trim();
      if (!consentKey) throw new TypeError('A local consent key is required');
      const contribution = extractor(record, context, options);
      const runId = context.runId ?? record?.benchmarkRunId;
      const stagedRun = { contribution, runId: runId == null ? null : String(runId) };
      if (outbox.getContributionDefault()) {
        outbox.writeMany([contribution], {
          localRefs: [stagedRun.runId ? { jobId: consentKey, runId: stagedRun.runId } : null],
        });
        try { void Promise.resolve(onQueued()).catch(() => {}); } catch { /* local save already succeeded */ }
        return contribution.id;
      }
      if (typeof outbox.stagePendingConsent === 'function') {
        outbox.stagePendingConsent({ jobId: consentKey, ...stagedRun });
        return contribution.id;
      }
      const current = pendingConsent.get(consentKey) || [];
      current.push(stagedRun);
      pendingConsent.set(consentKey, current);
      return contribution.id;
    },
    // The post-run review graded `runId` of job `consentKey`. Attach the
    // counts/score to that run's contribution wherever it is: still awaiting
    // the consent choice (in memory) or already queued/sent (outbox). A run the
    // user declined was never staged or queued, so nothing is attached.
    attachReview(consentKey, runId, review) {
      const key = String(consentKey ?? '').trim();
      const run = runId == null ? '' : String(runId).trim();
      if (!key || !run || review == null) return 0;
      const normalizedReview = Object.hasOwn(review, 'gradeStatus') ? review : {
        gradeStatus: review.goalsVerified !== null || review.quality !== null ? 'graded' : 'ungraded',
        ...review,
      };
      validateCorpusReview(normalizedReview);
      let updated = 0;
      if (typeof outbox.attachPendingConsentReview === 'function') {
        updated += outbox.attachPendingConsentReview({ jobId: key, runId: run, review: normalizedReview });
      }
      for (const staged of pendingConsent.get(key) || []) {
        if (staged.runId !== run) continue;
        const upgraded = { ...staged.contribution, schemaVersion: CORPUS_REVIEWED_SCHEMA_VERSION, review: { ...normalizedReview } };
        staged.contribution = validateCorpusContribution(upgraded);
        updated += 1;
      }
      if (typeof outbox.attachReview === 'function') {
        const queued = outbox.attachReview({ jobId: key, runId: run, review: normalizedReview });
        if (queued) {
          updated += queued;
          try { void Promise.resolve(onQueued()).catch(() => {}); } catch { /* retried by the delivery timer */ }
        }
      }
      return updated;
    },
    resolveConsent(consentKey, decision) {
      const key = String(consentKey ?? '').trim();
      if (!DECISIONS.has(decision)) throw new TypeError('Invalid corpus consent decision');
      const staged = typeof outbox.listPendingConsent === 'function'
        ? outbox.listPendingConsent(key)
        : (pendingConsent.get(key) || []);
      const entries = staged.map(({ contribution }) => contribution);
      const shouldContribute = decision === 'contribute'
        || (decision === 'dismiss' && outbox.getContributionDefault());
      if (typeof outbox.resolvePendingConsent === 'function') {
        const resolved = outbox.resolvePendingConsent(key, { contribute: shouldContribute });
        const resolvedEntries = resolved.entries || [];
        if (shouldContribute && resolved.count) {
          try { void Promise.resolve(onQueued()).catch(() => {}); } catch { /* local save already succeeded */ }
        }
        pendingConsent.delete(key);
        return {
          contributed: shouldContribute && resolved.count > 0,
          count: resolved.count || 0,
          contributions: shouldContribute ? contributionReceipts(resolvedEntries) : [],
          decision,
        };
      }
      if (shouldContribute && entries.length) {
        outbox.writeMany(entries, {
          localRefs: staged.map(({ runId }) => (runId ? { jobId: key, runId } : null)),
        });
        // Delivery is opportunistic. A failed network request must never turn a
        // successful consent action or completed benchmark into a failure.
        try { void Promise.resolve(onQueued()).catch(() => {}); } catch { /* local save already succeeded */ }
      }
      pendingConsent.delete(key);
      return {
        contributed: shouldContribute && entries.length > 0,
        count: shouldContribute ? entries.length : 0,
        contributions: shouldContribute ? contributionReceipts(staged) : [],
        decision,
      };
    },
    getState(consentKey = null) {
      const key = consentKey == null ? null : String(consentKey);
      const status = typeof outbox.getStatus === 'function'
        ? outbox.getStatus()
        : {
            contributionDefault: outbox.getContributionDefault(),
            savedCount: outbox.listPending().length,
            pendingCount: outbox.listPending().length,
            sentCount: 0,
            failedCount: 0,
            lastDeliveryError: null,
            pendingRemoteRevoke: null,
            remoteRevokeCompleted: false,
          };
      return {
        ...status,
        awaitingChoice: key === null ? false : (typeof outbox.listPendingConsent === 'function'
          ? outbox.listPendingConsent(key).length > 0
          : pendingConsent.has(key)),
        comparisonContexts: key === null ? [] : contributionReceipts(typeof outbox.listPendingConsent === 'function'
          ? outbox.listPendingConsent(key)
          : (pendingConsent.get(key) || [])),
      };
    },
    updateDefault(enabled) {
      return outbox.setContributionDefault(enabled);
    },
    // Everyday consent is its own question (#8587): benchmark consent never
    // implies it, and it never implies benchmark consent.
    updateEverydayDefault(enabled) {
      return outbox.setEverydayDefault(enabled);
    },
    // A finished run's rolled-up row. Checked against consent before anything
    // is extracted, and again inside the outbox write. Returns the row id when
    // queued, otherwise null (consent off, or this run is already queued).
    contributeEverydayRun(row, scorecard, options = {}) {
      if (typeof outbox.getEverydayDefault !== 'function' || !outbox.getEverydayDefault()) return null;
      const contribution = everydayExtractor(row, scorecard, options);
      if (!outbox.writeEveryday(contribution, row?.id)) return null;
      try { void Promise.resolve(onQueued()).catch(() => {}); } catch { /* local save already succeeded */ }
      return contribution.id;
    },
    revoke() {
      pendingConsent.clear();
      const removed = outbox.revoke();
      return { removed, contributionDefault: false };
    },
    clearPendingForTests() {
      pendingConsent.clear();
    },
  };
}

const defaultConsentService = createCorpusConsentService();

export const stageCompletedRunForCorpus = (...args) => defaultConsentService.stageCompletedRun(...args);
export const resolveCorpusContributionConsent = (...args) => defaultConsentService.resolveConsent(...args);
export const attachCorpusRunReview = (...args) => defaultConsentService.attachReview(...args);
export const getCorpusContributionState = (...args) => defaultConsentService.getState(...args);
export const updateCorpusContributionDefault = (...args) => defaultConsentService.updateDefault(...args);
export const updateCorpusEverydayDefault = (...args) => defaultConsentService.updateEverydayDefault(...args);
export const contributeEverydayRunToCorpus = (...args) => defaultConsentService.contributeEverydayRun(...args);
export const revokeCorpusContributions = (...args) => defaultConsentService.revoke(...args);
export const clearPendingCorpusConsentForTests = () => defaultConsentService.clearPendingForTests();
