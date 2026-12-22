// Durable, restart-safe candidate store for reference curation (#7156).
//
// The previous implementation kept its dispositions inside `config.settings`
// and coordinated concurrency with a process-local Map. Neither survives a
// restart mid-run, and neither notices a second writer. This store is a single
// per-project JSON document written atomically, carrying:
//
//   * every candidate and its attributed disposition history,
//   * the schedule/progress state the periodic job resumes from,
//   * a lease that makes "one writer per project" enforceable rather than
//     merely hoped for.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';

import {
  CURATION_STATES,
  REFERENCE_CURATION_VERSION,
  normalizeCurationCandidate,
  summarizeCurationAccounting,
} from './reference-curation.js';

export const CURATION_LEASE_TTL_MS = 15 * 60 * 1000;
const MAX_DISPOSITION_HISTORY = 12;
const MAX_REVIEW_LOG = 50;

export function referenceCurationStorePath(baseDir, projectSlug) {
  const slug = String(projectSlug || '').trim().toLowerCase().replace(/[^a-z0-9-]/g, '') || 'project';
  return join(String(baseDir || '.'), 'reference-curation', `${slug}.json`);
}

export function emptyReferenceCurationStore(projectSlug = '') {
  return {
    version: REFERENCE_CURATION_VERSION,
    projectSlug: String(projectSlug || '').trim().toLowerCase(),
    candidates: {},
    schedule: {
      lastRunAt: null,
      lastSuccessAt: null,
      lastInputsChangedAt: null,
      lastReviewModel: null,
      lastError: null,
      pendingTrigger: null,
      runCount: 0,
    },
    reviews: [],
    lease: null,
  };
}

export function loadReferenceCurationStore(path, projectSlug = '') {
  try {
    if (!existsSync(path)) return emptyReferenceCurationStore(projectSlug);
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return emptyReferenceCurationStore(projectSlug);
    const base = emptyReferenceCurationStore(projectSlug);
    return {
      ...base,
      ...parsed,
      candidates: parsed.candidates && typeof parsed.candidates === 'object' && !Array.isArray(parsed.candidates)
        ? parsed.candidates : {},
      schedule: { ...base.schedule, ...(parsed.schedule && typeof parsed.schedule === 'object' ? parsed.schedule : {}) },
      reviews: Array.isArray(parsed.reviews) ? parsed.reviews : [],
      lease: parsed.lease && typeof parsed.lease === 'object' ? parsed.lease : null,
    };
  } catch {
    // A corrupt store must not take the subsystem down; it restarts empty and
    // re-imports from the delta and the queue on the next intake.
    return emptyReferenceCurationStore(projectSlug);
  }
}

export function saveReferenceCurationStore(path, store) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(temporary, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
  try {
    renameSync(temporary, path);
  } catch (err) {
    try { unlinkSync(temporary); } catch { /* best effort */ }
    throw err;
  }
  return path;
}

/**
 * Intake. New candidates land as `provisional`; a candidate whose inputs have
 * changed since its last completed review is reopened rather than left frozen
 * on stale evidence. An unchanged candidate is untouched, which keeps repeat
 * intake free.
 */
export function upsertCurationCandidates(store, incoming, { now = new Date().toISOString() } = {}) {
  const result = { added: 0, reopened: 0, unchanged: 0, updated: 0 };
  for (const raw of Array.isArray(incoming) ? incoming : []) {
    const candidate = normalizeCurationCandidate({ ...raw, projectSlug: raw?.projectSlug || store.projectSlug }, { now });
    const existing = store.candidates[candidate.candidateId];
    if (!existing) {
      store.candidates[candidate.candidateId] = candidate;
      result.added += 1;
      continue;
    }
    if (existing.inputHash === candidate.inputHash) {
      result.unchanged += 1;
      continue;
    }
    const reopen = ['rejected', 'published', 'flagged_removal', 'accepted_new', 'accepted_merge']
      .includes(existing.state);
    store.candidates[candidate.candidateId] = {
      ...existing,
      title: candidate.title,
      summary: candidate.summary,
      promptNumber: candidate.promptNumber || existing.promptNumber,
      evidence: candidate.evidence,
      inputHash: candidate.inputHash,
      publishedBlock: existing.publishedBlock === true || candidate.publishedBlock === true,
      updatedAt: now,
      state: reopen ? 'provisional' : existing.state,
      reopenedAt: reopen ? now : existing.reopenedAt || null,
      reopenReason: reopen ? 'inputs_changed' : existing.reopenReason || null,
    };
    if (reopen) result.reopened += 1; else result.updated += 1;
  }
  return result;
}

export function listCurationCandidates(store) {
  return Object.values(store?.candidates || {}).filter(candidate => candidate?.candidateId);
}

/**
 * Apply a batch's dispositions. Every disposition is recorded with its
 * attribution and appended to a bounded per-candidate history, so "why is this
 * candidate in this state" is always answerable.
 */
export function applyCurationDispositions(store, dispositions, { now = new Date().toISOString() } = {}) {
  const applied = { updated: 0, unknown: [] };
  for (const disposition of Array.isArray(dispositions) ? dispositions : []) {
    const candidate = store.candidates[disposition?.candidateId];
    if (!candidate) {
      applied.unknown.push(disposition?.candidateId || '(missing)');
      continue;
    }
    const state = CURATION_STATES.includes(disposition.state) ? disposition.state : 'deferred';
    const record = {
      state,
      decision: disposition.decision,
      reason: disposition.reason,
      retryable: disposition.retryable === true,
      decidedBy: disposition.decidedBy,
      reviewModel: disposition.reviewModel,
      reviewId: disposition.reviewId,
      reviewedAt: disposition.reviewedAt || now,
    };
    const history = Array.isArray(candidate.dispositionHistory) ? candidate.dispositionHistory : [];
    store.candidates[candidate.candidateId] = {
      ...candidate,
      state,
      decision: disposition.decision,
      reason: disposition.reason,
      retryable: disposition.retryable === true,
      decidedBy: disposition.decidedBy,
      mergeTarget: disposition.mergeTarget || null,
      entry: disposition.entry || candidate.entry || null,
      reviewModel: disposition.reviewModel || null,
      reviewId: disposition.reviewId || null,
      reviewedAt: disposition.reviewedAt || now,
      // Null on a machinery deferral by construction, so the candidate stays in
      // the review queue instead of looking settled.
      reviewedInputHash: disposition.reviewedInputHash || null,
      // Recorded on every disposition regardless of outcome — including a
      // retryable deferral, where `reviewedInputHash` above is always null.
      // This is what `selectCurationReviewQueue`'s deferred-cap escape hatch
      // reads to tell "attempted since this evidence arrived" apart from
      // "never looked at again".
      attemptedInputHash: disposition.attemptedInputHash || null,
      attempts: Number(candidate.attempts || 0) + 1,
      updatedAt: now,
      dispositionHistory: [...history, record].slice(-MAX_DISPOSITION_HISTORY),
    };
    applied.updated += 1;
  }
  return applied;
}

export function markCurationPublished(store, publications, { now = new Date().toISOString() } = {}) {
  let updated = 0;
  for (const publication of Array.isArray(publications) ? publications : []) {
    const candidate = store.candidates[publication?.candidateId];
    if (!candidate) continue;
    store.candidates[candidate.candidateId] = {
      ...candidate,
      state: 'published',
      publishedBlock: true,
      publishedAt: now,
      publishedRevision: publication.revision || null,
      updatedAt: now,
    };
    updated += 1;
  }
  return updated;
}

export function recordCurationReview(store, review, { now = new Date().toISOString() } = {}) {
  store.reviews = [...(Array.isArray(store.reviews) ? store.reviews : []), { ...review, at: now }]
    .slice(-MAX_REVIEW_LOG);
  return store.reviews.at(-1);
}

// ── Single-writer lease ───────────────────────────────────────────────────

export function acquireCurationLease(store, { owner, now = Date.now(), ttlMs = CURATION_LEASE_TTL_MS } = {}) {
  const lease = store.lease;
  if (lease && Number(lease.expiresAt || 0) > now && lease.owner !== owner) {
    return { ok: false, reason: 'writer_busy', heldBy: lease.owner, expiresAt: lease.expiresAt };
  }
  store.lease = { owner, acquiredAt: new Date(now).toISOString(), expiresAt: now + Math.max(60_000, Number(ttlMs) || CURATION_LEASE_TTL_MS) };
  return { ok: true, lease: store.lease };
}

export function releaseCurationLease(store, owner) {
  if (store.lease && store.lease.owner === owner) store.lease = null;
  return store.lease;
}

export function curationStoreStatus(store) {
  const candidates = listCurationCandidates(store);
  const accounting = summarizeCurationAccounting(candidates);
  const deferredReasons = {};
  for (const candidate of candidates) {
    if (candidate.state !== 'deferred') continue;
    deferredReasons[candidate.reason || 'unknown'] = (deferredReasons[candidate.reason || 'unknown'] || 0) + 1;
  }
  return {
    version: store?.version || REFERENCE_CURATION_VERSION,
    projectSlug: store?.projectSlug || '',
    accounting,
    unreviewed: accounting.provisional + accounting.deferred,
    deferredReasons,
    schedule: store?.schedule || {},
    lastReview: (store?.reviews || []).at(-1) || null,
    lease: store?.lease || null,
  };
}
