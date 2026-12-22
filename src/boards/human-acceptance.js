import { randomBytes } from 'node:crypto';

// This contract proves that one authenticated dashboard session requested one
// exact Board mutation shortly before sending it. It does not claim to prove a
// physical user gesture or resist code already executing inside that session.
// The server owns the opaque, single-use acceptance state; browser metadata and
// caller-provided actor labels are never evidence of a human decision.

export const BOARD_ACCEPTANCE_HEADER = 'x-orbit-board-acceptance';
export const BOARD_SESSION_COOKIE = 'orbit_board_session';
export const BOARD_ACCEPTANCE_TTL_MS = 60_000;
export const BOARD_SESSION_TTL_MS = 12 * 60 * 60 * 1000;

const ACCEPTANCE_RE = /^[A-Za-z0-9_-]{43}$/;
const MUTATION_TARGETS = Object.freeze([
  ['POST', /^\/boards\/work\/[^/]+\/cards\/[^/]+\/(?:accept|comment)$/],
  ['POST', /^\/boards\/work\/[^/]+\/cards$/],
  ['POST', /^\/prompt\/[^/]+$/],
  ['POST', /^\/queue\/[^/]+\/\d+\/(?:retry|unqueue)$/],
  ['POST', /^\/boards$/],
  ['POST', /^\/boards\/reindex$/],
  ['PUT', /^\/boards\/[^/]+\/document$/],
  ['PATCH', /^\/boards\/[^/]+\/meta$/],
  ['POST', /^\/boards\/[^/]+\/(?:activate|restore|assets)$/],
  ['POST', /^\/boards\/[^/]+\/items\/[^/]+\/(?:claim|status|verify|migrate|move)$/],
  ['DELETE', /^\/boards\/[^/]+(?:\/purge)?$/],
]);

function headerValue(headers, name) {
  const value = headers?.[name] ?? headers?.[name.toLowerCase()];
  return Array.isArray(value) ? String(value[0] || '').trim() : String(value || '').trim();
}

function cookieValue(cookieHeader, name) {
  for (const part of String(cookieHeader || '').split(';')) {
    const separator = part.indexOf('=');
    if (separator < 0) continue;
    if (part.slice(0, separator).trim() === name) {
      try { return decodeURIComponent(part.slice(separator + 1).trim()); } catch { return null; }
    }
  }
  return null;
}

function normalizeTarget(method, path) {
  const normalizedMethod = String(method || '').trim().toUpperCase();
  const normalizedPath = String(path || '').trim().split(/[?#]/, 1)[0];
  if (!normalizedPath || normalizedPath.length > 2048) return null;
  const allowed = MUTATION_TARGETS.some(([candidateMethod, pattern]) => (
    candidateMethod === normalizedMethod && pattern.test(normalizedPath)
  ));
  return allowed ? { method: normalizedMethod, path: normalizedPath } : null;
}

function declaresAutomation(headers = {}) {
  const surface = headerValue(headers, 'x-orbit-surface').toLowerCase();
  return ['automation', 'agent', 'mcp', 'rest', 'cli', 'api', 'script'].includes(surface)
    || headerValue(headers, 'x-orbit-managed').toLowerCase() === 'true'
    || Boolean(headerValue(headers, 'x-orbit-queue-row-id'));
}

export class BoardHumanAcceptance {
  constructor({
    now = () => Date.now(),
    random = size => randomBytes(size),
    acceptanceTtlMs = BOARD_ACCEPTANCE_TTL_MS,
    sessionTtlMs = BOARD_SESSION_TTL_MS,
    cookieName = BOARD_SESSION_COOKIE,
    cookiePath = '/boards',
  } = {}) {
    this.now = now;
    this.random = random;
    this.acceptanceTtlMs = acceptanceTtlMs;
    this.sessionTtlMs = sessionTtlMs;
    this.cookieName = cookieName;
    this.cookiePath = cookiePath;
    this.browserSessions = new Map();
    this.acceptances = new Map();
  }

  _token(bytes) {
    return Buffer.from(this.random(bytes)).toString('base64url');
  }

  _pruneExpired() {
    const at = this.now();
    for (const [id, session] of this.browserSessions) {
      if (session.expiresAt <= at) this.browserSessions.delete(id);
    }
    for (const [acceptance, record] of this.acceptances) {
      if (record.expiresAt + this.acceptanceTtlMs <= at) this.acceptances.delete(acceptance);
    }
  }

  _tokenSession(req) {
    const entry = req?.tokenEntry;
    const credentialId = String(entry?.id || entry?.prefix || '').trim();
    if (!credentialId) return null;
    return {
      id: `token:${credentialId}`,
      kind: 'authenticated-token',
      label: String(entry?.label || 'Authenticated dashboard user').trim(),
    };
  }

  _browserSession(req) {
    const id = cookieValue(headerValue(req?.headers, 'cookie'), this.cookieName);
    if (!id) return null;
    const session = this.browserSessions.get(id);
    if (!session) return null;
    if (session.expiresAt <= this.now()) {
      this.browserSessions.delete(id);
      return null;
    }
    return session;
  }

  session(req) {
    return this._tokenSession(req) || this._browserSession(req);
  }

  primeSession(req, res) {
    if (declaresAutomation(req?.headers)) return null;
    this._pruneExpired();
    const existing = this.session(req);
    if (existing) return existing;
    const id = `browser:${this._token(24)}`;
    const session = {
      id,
      kind: 'dashboard-session',
      label: 'Human operator',
      expiresAt: this.now() + this.sessionTtlMs,
    };
    this.browserSessions.set(id, session);
    const maxAge = Math.max(1, Math.floor(this.sessionTtlMs / 1000));
    res.append('Set-Cookie', `${this.cookieName}=${encodeURIComponent(id)}; HttpOnly; SameSite=Strict; Path=${this.cookiePath}; Max-Age=${maxAge}`);
    return session;
  }

  mint(req, { method, path } = {}) {
    if (declaresAutomation(req?.headers)) {
      return { ok: false, status: 403, code: 'board_human_acceptance_automation_forbidden' };
    }
    this._pruneExpired();
    const session = this.session(req);
    if (!session) return { ok: false, status: 401, code: 'board_human_session_required' };
    const target = normalizeTarget(method, path);
    if (!target) return { ok: false, status: 400, code: 'board_human_acceptance_target_invalid' };
    const acceptance = this._token(32);
    const expiresAt = this.now() + this.acceptanceTtlMs;
    this.acceptances.set(acceptance, {
      ...target,
      sessionId: session.id,
      sessionKind: session.kind,
      identity: { kind: 'human', id: session.id, label: session.label },
      expiresAt,
    });
    return { ok: true, acceptance, expiresAt };
  }

  verify(req, rawAcceptance) {
    const acceptance = String(rawAcceptance || '').trim();
    if (!acceptance) return { valid: false, status: 'missing' };
    if (!ACCEPTANCE_RE.test(acceptance)) return { valid: false, status: 'malformed' };
    const record = this.acceptances.get(acceptance);
    if (!record) return { valid: false, status: 'invalid' };
    this.acceptances.delete(acceptance);
    if (record.expiresAt <= this.now()) return { valid: false, status: 'expired' };
    const session = this.session(req);
    if (!session) return { valid: false, status: 'unverifiable' };
    const target = normalizeTarget(req?.method, req?.path || req?.url);
    if (!target
      || record.sessionId !== session.id
      || record.method !== target.method
      || record.path !== target.path) {
      return { valid: false, status: 'mismatched' };
    }
    if (declaresAutomation(req?.headers)) return { valid: false, status: 'automation' };
    return {
      valid: true,
      status: 'accepted',
      basis: `board-human-acceptance:${record.sessionKind}`,
      identity: record.identity,
    };
  }
}
