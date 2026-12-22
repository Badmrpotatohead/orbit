// Grok CLI subscription status, mirroring codex-auth-status.js.
//
// Model Tiers classified xAI through a hardcoded vault-key list
// (['deepseek','minimax','xai','zhipu']), so the card could only ever say
// "API key" or "Key needed" — even while grok-subscription-ingest.js was
// actively recording that user's Grok CLI turns as billing_source
// 'subscription'. Orbit knew; the settings card had no way to ask.
//
// OpenAI already had the shape this needs: read the CLI's own credentials
// file, never a subprocess, so a slow or missing binary cannot produce a false
// signed-out answer. Only binaryFound depends on discovery.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function resolveGrokAuthPath(homeDir = homedir()) {
  return join(homeDir, '.grok', 'auth.json');
}

export function readGrokAuthFile(homeDir = homedir()) {
  const authPath = resolveGrokAuthPath(homeDir);
  if (!existsSync(authPath)) return { authPath, auth: null, error: 'not_found' };
  try {
    return { authPath, auth: JSON.parse(readFileSync(authPath, 'utf8')), error: null };
  } catch (err) {
    return { authPath, auth: null, error: err.message || 'read_failed' };
  }
}

// Grok keys each credential by "<issuer>::<client-id>" rather than storing one
// flat token, so the entries are what carry the useful fields.
export function grokAuthEntries(auth) {
  if (!auth || typeof auth !== 'object') return [];
  return Object.values(auth).filter((entry) => entry && typeof entry === 'object');
}

export function grokAuthHasCredentials(auth) {
  return grokAuthEntries(auth).some((entry) => !!(entry.key || entry.refresh_token || entry.refreshToken));
}

// 'oidc' with a User principal is an interactive sign-in — a subscription.
// Anything else is treated as a key, because claiming a subscription the user
// does not have is the failure this module exists to correct, and the inverse
// mistake is the cheaper one.
export function grokAuthMode(auth) {
  const entries = grokAuthEntries(auth);
  if (!entries.length) return null;
  const subscription = entries.some((entry) => {
    const mode = String(entry.auth_mode || entry.authMode || '').trim().toLowerCase();
    return mode === 'oidc' || mode === 'oauth' || mode === 'sso';
  });
  return subscription ? 'subscription' : 'apikey';
}

// A stored credential that expired is not a signed-in user. Missing or
// unparseable expiry is treated as live: the CLI refreshes on its own, and
// declaring a working setup dead is worse than being a little generous.
export function grokAuthExpired(auth, now = Date.now()) {
  const entries = grokAuthEntries(auth);
  if (!entries.length) return false;
  return entries.every((entry) => {
    const raw = entry.expires_at || entry.expiresAt;
    if (!raw) return false;
    const at = Date.parse(raw);
    if (!Number.isFinite(at)) return false;
    // A refresh token is the CLI's own path back to a live session.
    if (entry.refresh_token || entry.refreshToken) return false;
    return at <= now;
  });
}

export function getGrokAuthStatus({ homeDir = homedir(), resolveBinary = null, now = Date.now() } = {}) {
  const { authPath, auth, error } = readGrokAuthFile(homeDir);
  const hasCredentials = !error && grokAuthHasCredentials(auth);
  const expired = hasCredentials && grokAuthExpired(auth, now);
  const authenticated = hasCredentials && !expired;
  let binaryPath = null;
  if (typeof resolveBinary === 'function') {
    try { binaryPath = resolveBinary() || null; } catch { binaryPath = null; }
  }
  return {
    authenticated,
    configured: authenticated,
    authMode: authenticated ? grokAuthMode(auth) : null,
    expired,
    authPath,
    path: authPath,
    binaryFound: resolveBinary ? !!binaryPath : null,
    binaryPath,
    error: error && error !== 'not_found' ? error : null,
  };
}
