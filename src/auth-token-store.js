import { isMainThread } from 'node:worker_threads';
import { runLaunchWorkerTask } from './launch-worker-tasks.js';
import bcrypt from 'bcryptjs';
import { randomBytes } from 'node:crypto';
import { inspectMcpTokenForWrite } from './mcp-token-validation.js';

const hashToken = token => isMainThread ? runLaunchWorkerTask('token-hash', { token }) : bcrypt.hash(token, 10);
const compareToken = (token, hash) => isMainThread ? runLaunchWorkerTask('token-compare', { token, hash }) : bcrypt.compare(token, hash);

export const TOKEN_PREFIX_LENGTH = 12;
export const PROJECT_TOKEN_SCOPE_PREFIX = 'project:';

const resolvableProjectTokens = new Map();
const projectTokenIssuance = new WeakMap();

export function getTokenPrefix(token) {
  return String(token || '').slice(0, TOKEN_PREFIX_LENGTH);
}

export function normalizeProjectTokenSlug(projectSlug) {
  const slug = String(projectSlug || '').trim().toLowerCase();
  return /^[a-z0-9][a-z0-9_-]*$/.test(slug) ? slug : '';
}

export function buildProjectTokenScope(projectSlug, { readonly = false } = {}) {
  const slug = normalizeProjectTokenSlug(projectSlug);
  if (!slug) throw new TypeError('A valid project slug is required');
  return `${PROJECT_TOKEN_SCOPE_PREFIX}${slug}${readonly ? ':readonly' : ''}`;
}

export function parseProjectTokenScope(scope) {
  const match = /^project:([a-z0-9][a-z0-9_-]*)(:readonly)?$/.exec(String(scope || '').trim().toLowerCase());
  if (!match) return null;
  return {
    projectSlug: match[1],
    readonly: Boolean(match[2]),
    scope: `project:${match[1]}${match[2] || ''}`,
  };
}

export function isTokenEntryActive(entry, now = Date.now()) {
  if (!entry || typeof entry.hash !== 'string' || typeof entry.prefix !== 'string') return false;
  if (entry.revokedAt) return false;
  if (!entry.expiresAt) return true;
  const expiresAt = Date.parse(entry.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt > now;
}

export function createPublicTokenMetadata(entry) {
  if (!entry) return null;
  return {
    id: entry.id,
    prefix: entry.prefix,
    label: entry.label,
    scope: entry.scope,
    project: entry.project || parseProjectTokenScope(entry.scope)?.projectSlug || null,
    createdAt: entry.createdAt,
    lastUsedAt: entry.lastUsedAt ?? null,
    expiresAt: entry.expiresAt ?? null,
  };
}

export async function createHashedTokenEntry({ label, scope, project = null } = {}) {
  const token = 'tok_' + randomBytes(16).toString('hex');
  const hash = await hashToken(token);
  const entry = {
    id: 'tok_' + hash.slice(7, 15),
    prefix: getTokenPrefix(token),
    hash,
    label: String(label || '').trim() || 'Project MCP',
    scope: String(scope || 'full'),
    ...(project ? { project } : {}),
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
  };
  return { token, entry };
}

export const LOCAL_MCP_TOKEN_SCOPE = 'local-mcp';

/** Shared issuance for the local token API and remote Codex configuration. */
export async function mintStoredToken(config, { label, scope, project = null, persist } = {}) {
  const issued = await createHashedTokenEntry({ label, scope, project });
  const next = { ...config, tokens: [...(config.tokens || []), issued.entry] };
  await persist(next);
  config.tokens = next.tokens;
  return issued;
}

async function issueScopedHashedToken(config, {
  scope,
  label,
  project = null,
  rotate = false,
  saveConfig,
  credentialCandidates = [],
  eligibleScopes = [scope],
  issuanceOwner = config,
} = {}) {
  const normalizedScope = String(scope || '').trim();
  if (!normalizedScope) throw new TypeError('A token scope is required');

  let issuances = projectTokenIssuance.get(issuanceOwner);
  if (!issuances) projectTokenIssuance.set(issuanceOwner, (issuances = new Map()));
  const pending = issuances.get(normalizedScope);
  if (pending) {
    if (!rotate || pending.rotate) return pending.promise;
    await pending.promise;
    return issueScopedHashedToken(config, { scope, label, project, rotate, saveConfig, credentialCandidates, eligibleScopes, issuanceOwner });
  }

  const operation = (async () => {
    if (!Array.isArray(config.tokens)) config.tokens = [];
    const cached = resolvableProjectTokens.get(normalizedScope);
    if (!rotate) {
      // Prefer the credential already held by managed clients, then match the
      // cache to its own entry. The first active entry may be an older bearer
      // whose plaintext was lost; it must not trigger issuance on every call.
      for (const token of [...credentialCandidates, cached?.token].filter(Boolean)) {
        const candidates = config.tokens.filter(entry => eligibleScopes.includes(entry?.scope)
          && entry.prefix === getTokenPrefix(token) && isTokenEntryActive(entry));
        for (const existing of candidates) {
          if (!inspectMcpTokenForWrite(token, { expiresAt: existing.expiresAt }).ok
            || !await compareToken(token, existing.hash)) continue;
          resolvableProjectTokens.set(normalizedScope, { id: existing.id, token });
          return {
            created: false,
            token,
            metadata: createPublicTokenMetadata(existing),
          };
        }
      }
    }

    const { token, entry } = await createHashedTokenEntry({
      label: String(label || '').trim() || 'Orbit MCP',
      scope: normalizedScope,
      ...(project ? { project } : {}),
    });
    if (rotate) {
      config.tokens = config.tokens.filter((candidate) => candidate?.scope !== normalizedScope);
    }
    config.tokens.push(entry);
    if (typeof saveConfig === 'function') await saveConfig(config);
    resolvableProjectTokens.set(normalizedScope, { id: entry.id, token });
    return {
      created: true,
      token,
      metadata: createPublicTokenMetadata(entry),
    };
  })();

  issuances.set(normalizedScope, { promise: operation, rotate });
  try {
    return await operation;
  } finally {
    if (issuances.get(normalizedScope)?.promise === operation) issuances.delete(normalizedScope);
  }
}

/**
 * Mint a project-scoped bearer once and retain plaintext in memory only while
 * this process can still resolve it. Persisted state always contains hash and
 * metadata only; callers receive plaintext only from this issuance result.
 */
export async function issueProjectScopedToken(config, {
  projectSlug,
  readonly = false,
  rotate = false,
  saveConfig,
} = {}) {
  const slug = normalizeProjectTokenSlug(projectSlug);
  if (!slug) throw new TypeError('A valid project slug is required');
  const scope = buildProjectTokenScope(slug, { readonly });
  return issueScopedHashedToken(config, {
    scope,
    label: readonly ? `Orbit MCP (${slug}, read-only)` : `Orbit MCP (${slug})`,
    project: slug,
    rotate,
    saveConfig,
  });
}

/**
 * Mint the stable user-level credential written into Claude/Codex/Gemini
 * local MCP auto-config. Scope is not a project slug, so interactive
 * sessions are not pinned to one Orbit project.
 */
export async function issueLocalMcpToken(config, { rotate = false, saveConfig, credentialCandidates = [], issuanceOwner = config } = {}) {
  return issueScopedHashedToken(config, {
    scope: LOCAL_MCP_TOKEN_SCOPE,
    label: 'Orbit local MCP (Claude/Codex/Gemini)',
    rotate,
    saveConfig,
    credentialCandidates,
    eligibleScopes: [LOCAL_MCP_TOKEN_SCOPE, 'full'],
    issuanceOwner,
  });
}

export async function validateHashedToken(config, tokenStr, { recordUsage = false } = {}) {
  if (!tokenStr) {
    return { ok: false, reason: 'missing', message: 'Token is required' };
  }

  const tokens = Array.isArray(config?.tokens) ? config.tokens : [];
  if (tokens.length === 0) {
    return { ok: false, reason: 'invalid', message: 'Invalid token' };
  }

  const prefix = getTokenPrefix(tokenStr);
  const candidates = tokens.filter(t => t && t.prefix === prefix && isTokenEntryActive(t));
  if (candidates.length === 0) {
    return { ok: false, reason: 'invalid', message: 'Invalid token' };
  }

  for (const entry of candidates) {
    if (await bcrypt.compare(tokenStr, entry.hash)) {
      if (recordUsage) {
        entry.lastUsedAt = new Date().toISOString();
      }
      return { ok: true, entry, prefix };
    }
  }

  return { ok: false, reason: 'invalid', message: 'Invalid token' };
}

export async function migrateLegacyConfigTokenToHashedStore(config, { saveConfig, log } = {}) {
  const legacyToken = typeof config?.token === 'string' ? config.token : '';
  if (!legacyToken) {
    return { migrated: false };
  }

  if (!Array.isArray(config.tokens)) {
    config.tokens = [];
  }

  const existing = await validateHashedToken(config, legacyToken);
  if (!existing.ok) {
    const hash = await hashToken(legacyToken);
    config.tokens.push({
      id: 'tok_' + hash.slice(7, 15),
      prefix: getTokenPrefix(legacyToken),
      hash,
      label: 'Primary',
      scope: 'full',
      createdAt: new Date().toISOString(),
      lastUsedAt: null,
    });
  }

  delete config.token;
  if (typeof saveConfig === 'function') {
    saveConfig(config);
  }
  if (typeof log === 'function') {
    log('[auth-migration] legacy token migrated to hashed store');
  }

  return { migrated: true };
}
