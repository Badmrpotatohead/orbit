// Durable local corpus contribution outbox (#7420).

import { dirname } from 'node:path';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { benchmarkCorpusStatePath } from './paths.js';
import {
  CORPUS_REVIEWED_SCHEMA_VERSION,
  isEverydayContribution,
  validateAnyCorpusContribution,
  validateCorpusContribution,
  validateCorpusReview,
  validateEverydayContribution,
} from './benchmark-corpus-schema.js';

export const CORPUS_OUTBOX_VERSION = 3;
export const CORPUS_SENT_RETENTION_LIMIT = 100;

const DELIVERY_STATES = new Set(['pending', 'sending', 'sent', 'failed']);
// Everyday rows (#8587) are queued under this local ref, one per run. It is
// local-only like every localRef: delivery posts `entry.contribution` alone.
export const EVERYDAY_LOCAL_REF_JOB = 'everyday';

const OUTBOX_KEYS = [
  'version',
  'contributionDefault',
  'everydayDefault',
  'pendingRemoteRevoke',
  'remoteRevokeCompleted',
  'entries',
  'pendingConsent',
];

function emptyState() {
  return {
    version: CORPUS_OUTBOX_VERSION,
    contributionDefault: false,
    everydayDefault: false,
    pendingRemoteRevoke: null,
    remoteRevokeCompleted: false,
    entries: [],
    pendingConsent: [],
  };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function pendingDelivery() {
  return {
    state: 'pending',
    attempts: 0,
    nextAttemptAt: null,
    lastError: null,
    attemptId: null,
  };
}

function assertNullableTimestamp(value, path) {
  if (value === null) return;
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) {
    throw new TypeError(`Invalid local corpus contribution state at ${path}`);
  }
}

function validateDelivery(delivery) {
  if (!delivery || typeof delivery !== 'object' || Array.isArray(delivery)) {
    throw new TypeError('Invalid local corpus contribution delivery metadata');
  }
  const allowed = ['state', 'attempts', 'nextAttemptAt', 'lastError', 'attemptId', 'resendAfterSend'];
  for (const key of Object.keys(delivery)) {
    if (!allowed.includes(key)) throw new TypeError('Unknown local corpus contribution delivery key: ' + key);
  }
  if (Object.hasOwn(delivery, 'resendAfterSend') && typeof delivery.resendAfterSend !== 'boolean') {
    throw new TypeError('Invalid local corpus contribution resend flag');
  }
  if (!DELIVERY_STATES.has(delivery.state)
      || !Number.isInteger(delivery.attempts) || delivery.attempts < 0) {
    throw new TypeError('Invalid local corpus contribution delivery shape');
  }
  assertNullableTimestamp(delivery.nextAttemptAt, 'delivery.nextAttemptAt');
  if (delivery.attemptId !== null && typeof delivery.attemptId !== 'string') {
    throw new TypeError('Invalid local corpus contribution attempt identity');
  }
  if (delivery.lastError !== null
      && (!delivery.lastError || typeof delivery.lastError !== 'object' || Array.isArray(delivery.lastError))) {
    throw new TypeError('Invalid local corpus contribution delivery error');
  }
}

// Local-only link from an outbox entry back to the benchmark run it came from,
// so a review that finishes later can find its contribution. Never sent: the
// delivery path posts `entry.contribution` alone.
function validateLocalRef(localRef) {
  if (localRef === undefined) return;
  if (!localRef || typeof localRef !== 'object' || Array.isArray(localRef)
      || Object.keys(localRef).some(key => !['jobId', 'runId'].includes(key))
      || typeof localRef.jobId !== 'string' || !localRef.jobId
      || typeof localRef.runId !== 'string' || !localRef.runId) {
    throw new TypeError('Invalid local corpus contribution run reference');
  }
}

function normalizeLocalRef(value) {
  if (!value || value.jobId == null || value.runId == null) return undefined;
  const jobId = String(value.jobId).trim();
  const runId = String(value.runId).trim();
  return jobId && runId ? { jobId, runId } : undefined;
}

function normalizeReview(review) {
  const normalized = Object.hasOwn(review, 'gradeStatus') ? review : {
    gradeStatus: review.goalsVerified !== null || review.quality !== null ? 'graded' : 'ungraded',
    ...review,
  };
  validateCorpusReview(normalized);
  return normalized;
}

function validateRevokeTombstone(value) {
  if (value === null) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)
      || value.required !== true || !Number.isInteger(value.attempts) || value.attempts < 0) {
    throw new TypeError('Invalid local corpus contribution revoke tombstone');
  }
  const allowed = ['required', 'attemptedAt', 'nextAttemptAt', 'attempts', 'lastError'];
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new TypeError('Unknown local corpus contribution revoke key: ' + key);
  }
  assertNullableTimestamp(value.attemptedAt, 'pendingRemoteRevoke.attemptedAt');
  assertNullableTimestamp(value.nextAttemptAt, 'pendingRemoteRevoke.nextAttemptAt');
  if (value.lastError !== null
      && (!value.lastError || typeof value.lastError !== 'object' || Array.isArray(value.lastError))) {
    throw new TypeError('Invalid local corpus contribution revoke error');
  }
}

function validateOutboxState(state) {
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw new TypeError('Invalid local corpus contribution state');
  }
  for (const key of Object.keys(state)) {
    if (!OUTBOX_KEYS.includes(key)) throw new TypeError('Unknown local corpus contribution state key: ' + key);
  }
  if (state.version !== CORPUS_OUTBOX_VERSION
      || typeof state.contributionDefault !== 'boolean'
      || (Object.hasOwn(state, 'everydayDefault') && typeof state.everydayDefault !== 'boolean')
      || typeof state.remoteRevokeCompleted !== 'boolean'
      || !Array.isArray(state.entries)
      || !Array.isArray(state.pendingConsent)) {
    throw new TypeError('Invalid local corpus contribution state shape');
  }
  validateRevokeTombstone(state.pendingRemoteRevoke);
  for (const entry of state.entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
        || !Object.hasOwn(entry, 'contribution') || !Object.hasOwn(entry, 'delivery')) {
      throw new TypeError('Invalid local corpus contribution outbox entry');
    }
    for (const key of Object.keys(entry)) {
      if (!['contribution', 'delivery', 'localRef'].includes(key)) {
        throw new TypeError('Unknown local corpus contribution entry key: ' + key);
      }
    }
    validateAnyCorpusContribution(entry.contribution);
    validateDelivery(entry.delivery);
    validateLocalRef(entry.localRef);
  }
  for (const entry of state.pendingConsent) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
        || Object.keys(entry).some(key => !['jobId', 'runId', 'contribution'].includes(key))
        || typeof entry.jobId !== 'string' || !entry.jobId
        || (entry.runId !== null && (typeof entry.runId !== 'string' || !entry.runId))) {
      throw new TypeError('Invalid pending corpus consent entry');
    }
    validateCorpusContribution(entry.contribution);
  }
  return state;
}

function migrateLoadedState(raw) {
  if (Array.isArray(raw)) {
    for (const contribution of raw) validateCorpusContribution(contribution);
    return {
      migrated: true,
      state: {
        ...emptyState(),
        entries: raw.map(contribution => ({ contribution: clone(contribution), delivery: pendingDelivery() })),
      },
    };
  }
  if (!raw || typeof raw !== 'object') throw new TypeError('Invalid local corpus contribution state');
  if (raw.version === 1) {
    const allowed = ['version', 'contributionDefault', 'entries'];
    for (const key of Object.keys(raw)) {
      if (!allowed.includes(key)) throw new TypeError('Unknown local corpus contribution state key: ' + key);
    }
    if (typeof raw.contributionDefault !== 'boolean' || !Array.isArray(raw.entries)) {
      throw new TypeError('Invalid local corpus contribution state shape');
    }
    for (const contribution of raw.entries) validateCorpusContribution(contribution);
    return {
      migrated: true,
      state: {
        ...emptyState(),
        contributionDefault: raw.contributionDefault,
        entries: raw.entries.map(contribution => ({
          contribution: clone(contribution),
          delivery: pendingDelivery(),
        })),
      },
    };
  }
  if (raw.version === 2) {
    const allowed = ['version', 'contributionDefault', 'pendingRemoteRevoke', 'remoteRevokeCompleted', 'entries'];
    for (const key of Object.keys(raw)) {
      if (!allowed.includes(key)) throw new TypeError('Unknown local corpus contribution state key: ' + key);
    }
    if (typeof raw.contributionDefault !== 'boolean' || !Array.isArray(raw.entries)) {
      throw new TypeError('Invalid local corpus contribution state shape');
    }
    const state = { ...emptyState(), ...clone(raw), version: CORPUS_OUTBOX_VERSION };
    validateOutboxState(state);
    return { migrated: true, state };
  }
  const state = clone(raw);
  if (!Object.hasOwn(state, 'remoteRevokeCompleted')) state.remoteRevokeCompleted = false;
  validateOutboxState(state);
  return { migrated: !Object.hasOwn(raw, 'remoteRevokeCompleted'), state };
}

function readDiskState(filePath) {
  if (!existsSync(filePath)) return emptyState();
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function diskRevision(filePath) {
  try {
    const stat = statSync(filePath, { bigint: true });
    return `${stat.mtimeNs}:${stat.size}`;
  } catch (error) {
    if (error?.code === 'ENOENT') return 'missing';
    throw error;
  }
}

// Every process that imports this module writes the same state file at load.
// A shared fixed '.tmp' name let two processes (concurrent test files, or a
// test beside the live app) rename the other's temp file away, and the loser
// crashed at import with ENOENT; that failed the 2.163.77 Windows release gate.
// Each write now owns its temp file, and a destination briefly held open by
// another writer on Windows is retried rather than fatal.
let tempSequence = 0;
function writeDiskState(filePath, state) {
  mkdirSync(dirname(filePath), { recursive: true });
  tempSequence += 1;
  const tempPath = `${filePath}.${process.pid}.${tempSequence}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tempPath, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
  for (let attempt = 1; ; attempt += 1) {
    try {
      renameSync(tempPath, filePath);
      return;
    } catch (error) {
      if (attempt < 5 && (error?.code === 'EPERM' || error?.code === 'EBUSY' || error?.code === 'EACCES')) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * attempt);
        continue;
      }
      try { rmSync(tempPath, { force: true }); } catch {}
      throw error;
    }
  }
}

function dueAt(value, nowMs) {
  return value === null || Date.parse(value) <= nowMs;
}

function pruneSentEntries(state) {
  const sentIndexes = state.entries
    .map((entry, index) => entry.delivery.state === 'sent' ? index : -1)
    .filter(index => index >= 0);
  const removeCount = Math.max(0, sentIndexes.length - CORPUS_SENT_RETENTION_LIMIT);
  if (!removeCount) return;
  const removals = new Set(sentIndexes.slice(0, removeCount));
  state.entries = state.entries.filter((_entry, index) => !removals.has(index));
}

export function createCorpusContributionOutbox(options = {}) {
  const filePath = options.filePath || benchmarkCorpusStatePath;
  const load = options.load || (() => readDiskState(filePath));
  const save = options.save || (state => writeDiskState(filePath, state));
  const revision = options.revision
    || ((!options.load && !options.save) ? (() => diskRevision(filePath)) : null);
  let cachedState = null;
  let cachedRevision = null;

  const persist = (state) => {
    save(state);
    cachedState = state;
    cachedRevision = revision?.() ?? null;
  };

  // Migrate and recover eagerly at construction so ordinary status reads stay
  // side-effect free on the GET /corpus/state request path.
  const initialize = () => {
    const { state, migrated } = migrateLoadedState(load());
    let changed = migrated;
    for (const entry of state.entries) {
      if (entry.delivery.state !== 'sending') continue;
      entry.delivery.state = 'pending';
      entry.delivery.attemptId = null;
      entry.delivery.nextAttemptAt = null;
      entry.delivery.lastError = { code: 'crash_recovery', reason: 'Previous delivery did not finish.' };
      changed = true;
    }
    validateOutboxState(state);
    if (changed) persist(clone(state));
    else {
      cachedState = state;
      cachedRevision = revision?.() ?? null;
    }
  };
  initialize();

  const read = () => {
    const currentRevision = revision?.() ?? null;
    if (cachedState && (!revision || currentRevision === cachedRevision)) return cachedState;
    const { state } = migrateLoadedState(load());
    validateOutboxState(state);
    cachedState = state;
    cachedRevision = currentRevision;
    return state;
  };

  // Clone only before a write. Read-only status requests can safely share the
  // validated snapshot until this process writes or the file revision changes.
  const writable = () => clone(read());

  const writeEntries = (candidates, localRefs = []) => {
    if (!Array.isArray(candidates)) throw new TypeError('Corpus contribution batch must be an array');
    for (const candidate of candidates) validateCorpusContribution(candidate);
    const state = writable();
    // A separately-consented future contribution may be queued while an older
    // remote revoke is owed, but delivery remains fenced until that DELETE wins.
    state.entries.push(...candidates.map((contribution, index) => {
      const localRef = normalizeLocalRef(localRefs[index]);
      return {
        contribution: clone(contribution),
        delivery: pendingDelivery(),
        ...(localRef ? { localRef } : {}),
      };
    }));
    persist(state);
    return candidates.length;
  };

  const pendingForJob = (state, jobId) => state.pendingConsent.filter(entry => entry.jobId === String(jobId));

  const queuePending = (state, entries) => {
    state.entries.push(...entries.map(entry => ({
      contribution: clone(entry.contribution),
      delivery: pendingDelivery(),
      ...(entry.runId ? { localRef: { jobId: entry.jobId, runId: entry.runId } } : {}),
    })));
  };

  return {
    stagePendingConsent({ jobId, runId = null, contribution }) {
      const key = String(jobId ?? '').trim();
      if (!key) throw new TypeError('Pending corpus consent requires a job id');
      validateCorpusContribution(contribution);
      const state = writable();
      state.pendingConsent.push({ jobId: key, runId: runId == null ? null : String(runId), contribution: clone(contribution) });
      persist(state);
      return clone(contribution);
    },
    listPendingConsent(jobId) {
      return pendingForJob(read(), jobId).map(clone);
    },
    attachPendingConsentReview({ jobId, runId, review }) {
      const ref = normalizeLocalRef({ jobId, runId });
      if (!ref || review === null || review === undefined) return 0;
      const normalizedReview = normalizeReview(review);
      const state = writable();
      let updated = 0;
      for (const entry of pendingForJob(state, ref.jobId)) {
        if (entry.runId !== ref.runId) continue;
        const upgraded = { ...entry.contribution, schemaVersion: CORPUS_REVIEWED_SCHEMA_VERSION, review: clone(normalizedReview) };
        validateCorpusContribution(upgraded);
        entry.contribution = upgraded;
        updated += 1;
      }
      if (updated) persist(state);
      return updated;
    },
    resolvePendingConsent(jobId, { contribute = false } = {}) {
      const key = String(jobId ?? '').trim();
      if (!key) return { entries: [], count: 0 };
      const state = writable();
      const staged = pendingForJob(state, key).map(clone);
      state.pendingConsent = state.pendingConsent.filter(entry => entry.jobId !== key);
      if (contribute && staged.length) queuePending(state, staged);
      if (staged.length) persist(state);
      return { entries: staged, count: contribute ? staged.length : 0 };
    },
    writeCorpusContribution(candidate, localRef = null) {
      writeEntries([candidate], [localRef]);
      return clone(candidate);
    },
    writeCorpusContributions(candidates, { localRefs = [] } = {}) {
      return writeEntries(candidates, localRefs);
    },
    // A run's review finished after its contribution was queued (or sent).
    // Upgrade that contribution to v3 in place. A delivered one goes back to
    // pending so the server can attach the review to the row it already has;
    // one mid-flight is re-sent once the in-flight POST completes.
    attachReview({ jobId, runId, review }) {
      const ref = normalizeLocalRef({ jobId, runId });
      if (!ref || review === null || review === undefined) return 0;
      const normalizedReview = normalizeReview(review);
      const state = writable();
      if (state.pendingRemoteRevoke?.required === true) return 0;
      let updated = 0;
      for (const entry of state.entries) {
        if (entry.localRef?.jobId !== ref.jobId || entry.localRef?.runId !== ref.runId) continue;
        // Everyday rows have no review to attach.
        if (isEverydayContribution(entry.contribution)) continue;
        // A schema-rejected contribution never reached the corpus, so there is
        // no row for a review to attach to.
        if (entry.delivery.state === 'failed') continue;
        const upgraded = {
          ...entry.contribution,
          schemaVersion: CORPUS_REVIEWED_SCHEMA_VERSION,
          review: clone(normalizedReview),
        };
        validateCorpusContribution(upgraded);
        entry.contribution = upgraded;
        if (entry.delivery.state === 'sending') {
          entry.delivery.resendAfterSend = true;
        } else if (entry.delivery.state === 'sent') {
          entry.delivery = pendingDelivery();
        }
        updated += 1;
      }
      if (updated) persist(state);
      return updated;
    },
    getEverydayDefault() {
      return read().everydayDefault === true;
    },
    setEverydayDefault(enabled) {
      if (typeof enabled !== 'boolean') throw new TypeError('Everyday contribution default must be boolean');
      const state = writable();
      state.everydayDefault = enabled;
      // Everyday consent is a standing choice, not a per-run one: turning it off
      // withdraws everyday rows that have not left this machine yet. Rows already
      // sent are removed only by the remote revoke.
      if (!enabled) {
        state.entries = state.entries.filter(entry => !(isEverydayContribution(entry.contribution)
          && ['pending', 'failed'].includes(entry.delivery.state)));
      }
      persist(state);
      return enabled;
    },
    // The consent gate lives here as well as in the caller: nothing enters the
    // outbox (and so nothing can be delivered) unless everyday consent is on.
    // One row per run — a run already queued or sent is not queued again.
    // Returns 1 when queued, 0 when refused or already present.
    writeEverydayContribution(candidate, runId) {
      const run = runId == null ? '' : String(runId).trim();
      if (!run) throw new TypeError('An everyday contribution needs its run id');
      validateEverydayContribution(candidate);
      const state = writable();
      if (state.everydayDefault !== true) return 0;
      const exists = state.entries.some(entry => entry.localRef?.jobId === EVERYDAY_LOCAL_REF_JOB
        && entry.localRef?.runId === run);
      if (exists) return 0;
      state.entries.push({
        contribution: clone(candidate),
        delivery: pendingDelivery(),
        localRef: { jobId: EVERYDAY_LOCAL_REF_JOB, runId: run },
      });
      persist(state);
      return 1;
    },
    listPendingCorpusContributions() {
      return read().entries
        .filter(entry => entry.delivery.state === 'pending')
        .map(entry => clone(entry.contribution));
    },
    getContributionDefault() {
      return read().contributionDefault === true;
    },
    setContributionDefault(enabled) {
      if (typeof enabled !== 'boolean') throw new TypeError('Contribution default must be boolean');
      const state = writable();
      state.contributionDefault = enabled;
      persist(state);
      return enabled;
    },
    getState() {
      return clone(read());
    },
    getStatus() {
      const state = read();
      const count = deliveryState => state.entries.filter(entry => entry.delivery.state === deliveryState).length;
      const lastDeliveryError = state.pendingRemoteRevoke?.lastError
        || state.entries.find(entry => entry.delivery.lastError)?.delivery.lastError
        || null;
      return {
        contributionDefault: state.contributionDefault,
        everydayDefault: state.everydayDefault === true,
        savedCount: state.entries.length,
        pendingCount: count('pending') + count('sending'),
        sentCount: count('sent'),
        failedCount: count('failed'),
        lastDeliveryError: clone(lastDeliveryError),
        pendingRemoteRevoke: clone(state.pendingRemoteRevoke),
        remoteRevokeCompleted: state.remoteRevokeCompleted,
      };
    },
    claimPending({ attemptId, now = new Date().toISOString() } = {}) {
      if (typeof attemptId !== 'string' || !attemptId) throw new TypeError('Corpus claim attempt identity required');
      const state = writable();
      if (state.pendingRemoteRevoke?.required === true) return null;
      const nowMs = Date.parse(now);
      const entry = state.entries.find(candidate => candidate.delivery.state === 'pending'
        && dueAt(candidate.delivery.nextAttemptAt, nowMs));
      if (!entry) return null;
      const priorAttempts = entry.delivery.attempts;
      entry.delivery.state = 'sending';
      entry.delivery.attemptId = attemptId;
      entry.delivery.attempts += 1;
      entry.delivery.nextAttemptAt = null;
      persist(state);
      return {
        contribution: clone(entry.contribution),
        attemptId,
        priorAttempts,
        lastError: clone(entry.delivery.lastError),
      };
    },
    completeClaim({ contributionId, attemptId }) {
      const state = writable();
      if (state.pendingRemoteRevoke?.required === true) return false;
      const entry = state.entries.find(candidate => candidate.contribution.id === contributionId
        && candidate.delivery.state === 'sending' && candidate.delivery.attemptId === attemptId);
      if (!entry) return false;
      // A review landed while this POST was in flight; the server has the
      // older payload, so send the upgraded one next.
      entry.delivery.state = entry.delivery.resendAfterSend ? 'pending' : 'sent';
      entry.delivery.attemptId = null;
      entry.delivery.nextAttemptAt = null;
      entry.delivery.lastError = null;
      delete entry.delivery.resendAfterSend;
      pruneSentEntries(state);
      persist(state);
      return true;
    },
    releaseClaim({ contributionId, attemptId, state: nextState = 'pending', nextAttemptAt = null,
      lastError = null, restoreAttempt = false } = {}) {
      if (!['pending', 'failed'].includes(nextState)) throw new TypeError('Invalid corpus claim release state');
      const outboxState = writable();
      const entry = outboxState.entries.find(candidate => candidate.contribution.id === contributionId
        && candidate.delivery.state === 'sending' && candidate.delivery.attemptId === attemptId);
      if (!entry) return false;
      entry.delivery.state = nextState;
      entry.delivery.attemptId = null;
      entry.delivery.nextAttemptAt = nextAttemptAt;
      entry.delivery.lastError = clone(lastError);
      // The next attempt (if any) re-reads the entry, upgraded payload included.
      delete entry.delivery.resendAfterSend;
      if (restoreAttempt) entry.delivery.attempts = Math.max(0, entry.delivery.attempts - 1);
      persist(outboxState);
      return true;
    },
    beginRemoteRevoke(now = new Date().toISOString()) {
      const state = writable();
      const removed = state.entries.length;
      state.contributionDefault = false;
      state.everydayDefault = false;
      state.entries = [];
      state.pendingConsent = [];
      state.remoteRevokeCompleted = false;
      state.pendingRemoteRevoke = {
        required: true,
        attemptedAt: null,
        nextAttemptAt: now,
        attempts: state.pendingRemoteRevoke?.attempts || 0,
        lastError: null,
      };
      persist(state);
      return removed;
    },
    revoke(now = new Date().toISOString()) {
      return this.beginRemoteRevoke(now);
    },
    getPendingRemoteRevoke() {
      return clone(read().pendingRemoteRevoke);
    },
    markRemoteRevokeAttempt(now = new Date().toISOString()) {
      const state = writable();
      if (state.pendingRemoteRevoke?.required !== true) return false;
      state.pendingRemoteRevoke.attemptedAt = now;
      state.pendingRemoteRevoke.attempts += 1;
      persist(state);
      return true;
    },
    recordRemoteRevokeFailure({ nextAttemptAt, lastError } = {}) {
      const state = writable();
      if (state.pendingRemoteRevoke?.required !== true) return false;
      state.pendingRemoteRevoke.nextAttemptAt = nextAttemptAt;
      state.pendingRemoteRevoke.lastError = clone(lastError);
      persist(state);
      return true;
    },
    clearRemoteRevoke() {
      const state = writable();
      if (state.pendingRemoteRevoke?.required !== true) return false;
      state.pendingRemoteRevoke = null;
      state.remoteRevokeCompleted = true;
      persist(state);
      return true;
    },
    nextAttemptAt() {
      const state = read();
      const candidates = [];
      if (state.pendingRemoteRevoke?.required && state.pendingRemoteRevoke.nextAttemptAt) {
        candidates.push(state.pendingRemoteRevoke.nextAttemptAt);
      }
      if (!state.pendingRemoteRevoke?.required) {
        for (const entry of state.entries) {
          if (entry.delivery.state === 'pending' && entry.delivery.nextAttemptAt) {
            candidates.push(entry.delivery.nextAttemptAt);
          }
        }
      }
      return candidates.sort((left, right) => Date.parse(left) - Date.parse(right))[0] || null;
    },
  };
}

const defaultOutbox = createCorpusContributionOutbox();

export const writeCorpusContribution = candidate => defaultOutbox.writeCorpusContribution(candidate);
export const writeCorpusContributions = (candidates, options) => defaultOutbox.writeCorpusContributions(candidates, options);
export const attachCorpusContributionReview = options => defaultOutbox.attachReview(options);
export const stagePendingCorpusConsent = options => defaultOutbox.stagePendingConsent(options);
export const listPendingCorpusConsent = jobId => defaultOutbox.listPendingConsent(jobId);
export const attachPendingConsentReview = options => defaultOutbox.attachPendingConsentReview(options);
export const resolvePendingCorpusConsent = (jobId, options) => defaultOutbox.resolvePendingConsent(jobId, options);
export const listPendingCorpusContributions = () => defaultOutbox.listPendingCorpusContributions();
export const getCorpusContributionDefault = () => defaultOutbox.getContributionDefault();
export const setCorpusContributionDefault = enabled => defaultOutbox.setContributionDefault(enabled);
export const getCorpusEverydayDefault = () => defaultOutbox.getEverydayDefault();
export const setCorpusEverydayDefault = enabled => defaultOutbox.setEverydayDefault(enabled);
export const writeCorpusEverydayContribution = (candidate, runId) => defaultOutbox.writeEverydayContribution(candidate, runId);
export const getCorpusContributionOutboxStatus = () => defaultOutbox.getStatus();
export const claimPendingCorpusContribution = options => defaultOutbox.claimPending(options);
export const completeCorpusContributionClaim = options => defaultOutbox.completeClaim(options);
export const releaseCorpusContributionClaim = options => defaultOutbox.releaseClaim(options);
export const beginCorpusContributionRemoteRevoke = now => defaultOutbox.beginRemoteRevoke(now);
export const getPendingCorpusContributionRemoteRevoke = () => defaultOutbox.getPendingRemoteRevoke();
export const markCorpusContributionRemoteRevokeAttempt = now => defaultOutbox.markRemoteRevokeAttempt(now);
export const recordCorpusContributionRemoteRevokeFailure = options => defaultOutbox.recordRemoteRevokeFailure(options);
export const clearCorpusContributionRemoteRevoke = () => defaultOutbox.clearRemoteRevoke();
export const getNextCorpusContributionAttemptAt = () => defaultOutbox.nextAttemptAt();
