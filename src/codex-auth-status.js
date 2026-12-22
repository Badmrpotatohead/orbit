import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export function resolveCodexAuthPath(homeDir = homedir()) {
  return join(homeDir, '.codex', 'auth.json');
}

export function readCodexAuthFile(homeDir = homedir()) {
  const authPath = resolveCodexAuthPath(homeDir);
  if (!existsSync(authPath)) {
    return { authPath, auth: null, error: 'not_found' };
  }
  try {
    const auth = JSON.parse(readFileSync(authPath, 'utf8'));
    return { authPath, auth, error: null };
  } catch (err) {
    return { authPath, auth: null, error: err.message || 'read_failed' };
  }
}

export function extractCodexAccessToken(auth) {
  if (!auth || typeof auth !== 'object') return null;
  return auth.access_token
    || auth.accessToken
    || auth.idToken
    || auth.id_token
    || auth.token
    || auth.tokens?.access_token
    || auth.tokens?.accessToken
    || auth.tokens?.id_token
    || auth.tokens?.idToken
    || null;
}

export function codexAuthJsonHasCredentials(auth) {
  if (!auth || typeof auth !== 'object') return false;
  const hasTopLevel = !!(
    auth.token
    || auth.access_token
    || auth.accessToken
    || auth.refresh_token
    || auth.refreshToken
    || auth.id_token
    || auth.idToken
    || auth.user
  );
  const hasNested = !!(
    auth.tokens
    && typeof auth.tokens === 'object'
    && (
      auth.tokens.access_token
      || auth.tokens.accessToken
      || auth.tokens.refresh_token
      || auth.tokens.refreshToken
      || auth.tokens.id_token
      || auth.tokens.idToken
    )
  );
  return hasTopLevel || hasNested || Object.keys(auth).length > 0;
}

export function getCodexAuthStatus({ homeDir = homedir(), resolveBinary = null } = {}) {
  const { authPath, auth, error } = readCodexAuthFile(homeDir);
  const authenticated = !error && codexAuthJsonHasCredentials(auth);
  let binaryPath = null;
  if (typeof resolveBinary === 'function') {
    try {
      binaryPath = resolveBinary() || null;
    } catch {
      binaryPath = null;
    }
  }
  return {
    authenticated,
    configured: authenticated,
    authPath,
    path: authPath,
    binaryFound: resolveBinary ? !!binaryPath : null,
    binaryPath,
    error: error && error !== 'not_found' ? error : null,
  };
}
