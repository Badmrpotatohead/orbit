import { randomUUID } from 'node:crypto';

export const DEFAULT_WORK_CLAIM_TTL_MS = 30 * 60 * 1000;
export const MIN_WORK_CLAIM_TTL_MS = 30 * 1000;
export const MAX_WORK_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

function cleanText(value, maxLength) {
  return String(value || '').trim().replace(/\s+/g, ' ').slice(0, maxLength);
}

function normalizedNodeId(value) {
  return cleanText(value, 256).toLowerCase();
}

export function normalizeWorkClaimTtlMs(value, fallback = DEFAULT_WORK_CLAIM_TTL_MS) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.min(MAX_WORK_CLAIM_TTL_MS, Math.max(MIN_WORK_CLAIM_TTL_MS, Math.round(numeric)));
}

function claimKey(claim) {
  return `${claim.nodeId}\0${claim.topic.toLowerCase()}`;
}

function publicClaim(claim, localNodeId) {
  return {
    ...claim,
    local: claim.nodeId === localNodeId,
  };
}

/**
 * Ephemeral, in-memory announcement board. It intentionally has no locking or
 * persistence semantics: a claim is advisory and disappears at its TTL.
 */
export class WorkClaimBoard {
  constructor({ now = Date.now, randomId = randomUUID } = {}) {
    this.now = now;
    this.randomId = randomId;
    this.claims = new Map();
  }

  announce({ topic, nodeId, nodeLabel = null, ttlMs = DEFAULT_WORK_CLAIM_TTL_MS } = {}) {
    const safeTopic = cleanText(topic, 500);
    const safeNodeId = normalizedNodeId(nodeId);
    if (!safeTopic) throw new TypeError('topic is required');
    if (!safeNodeId) throw new TypeError('nodeId is required');

    const createdAtMs = this.now();
    const boundedTtlMs = normalizeWorkClaimTtlMs(ttlMs);
    const claim = {
      claimId: this.randomId(),
      topic: safeTopic,
      nodeId: safeNodeId,
      nodeLabel: cleanText(nodeLabel, 200) || safeNodeId,
      createdAt: new Date(createdAtMs).toISOString(),
      expiresAt: new Date(createdAtMs + boundedTtlMs).toISOString(),
      ttlMs: boundedTtlMs,
    };
    this.claims.set(claimKey(claim), claim);
    return { ...claim };
  }

  receive(rawClaim, { authenticatedSourceNodeId, relayAuthenticated = true } = {}) {
    if (relayAuthenticated !== true || !rawClaim || typeof rawClaim !== 'object') return false;
    const sourceNodeId = normalizedNodeId(authenticatedSourceNodeId);
    const claimNodeId = normalizedNodeId(rawClaim.nodeId);
    const topic = cleanText(rawClaim.topic, 500);
    const claimId = cleanText(rawClaim.claimId, 256);
    const expiresAtMs = Date.parse(rawClaim.expiresAt);
    const createdAtMs = Date.parse(rawClaim.createdAt);
    const nowMs = this.now();
    if (!sourceNodeId || sourceNodeId !== claimNodeId || !topic || !claimId) return false;
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) return false;
    if (!Number.isFinite(createdAtMs) || createdAtMs > nowMs + 60_000) return false;

    const claim = {
      claimId,
      topic,
      nodeId: claimNodeId,
      nodeLabel: cleanText(rawClaim.nodeLabel, 200) || claimNodeId,
      createdAt: new Date(createdAtMs).toISOString(),
      expiresAt: new Date(Math.min(expiresAtMs, nowMs + MAX_WORK_CLAIM_TTL_MS)).toISOString(),
      ttlMs: Math.max(0, Math.min(MAX_WORK_CLAIM_TTL_MS, expiresAtMs - createdAtMs)),
    };
    this.prune();
    const key = claimKey(claim);
    const existing = this.claims.get(key);
    if (!existing || Date.parse(existing.createdAt) <= createdAtMs) {
      this.claims.set(key, claim);
    }
    return true;
  }

  prune() {
    const nowMs = this.now();
    for (const [key, claim] of this.claims) {
      if (Date.parse(claim.expiresAt) <= nowMs) this.claims.delete(key);
    }
  }

  list({ localNodeId = null } = {}) {
    this.prune();
    const localId = normalizedNodeId(localNodeId);
    return [...this.claims.values()]
      .sort((left, right) => left.expiresAt.localeCompare(right.expiresAt))
      .map((claim) => publicClaim(claim, localId));
  }
}
