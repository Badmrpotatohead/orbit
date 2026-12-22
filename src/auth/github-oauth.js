import { requireGitHubCredentials } from './github-credentials.js';
// ============================================================
// Orbit — GitHub OAuth (one connection per install)
// ============================================================
// Browser-redirect OAuth via the shared localhost listener in
// src/auth/oauth-listener.js. The exchanged access token is the only
// thing persisted — the raw `code` is never stored.
//
// Vault keys written:
//   github_token         — access token returned by github.com/login/oauth/token
//   github_username      — login from /user, displayed in settings
//   github_avatar_url    — avatar_url from /user, displayed in settings
//
// Surface exposed to callers:
//   startGitHubOAuth(scope)        — kicks off the flow, resolves with { username, avatarUrl, authUrl }
//   cancelGitHubOAuth()            — aborts in-progress listener
//   disconnectGitHub()             — stops issue polling for all projects, then clears vault
//   getGitHubConnectionStatus()    — reads vault, returns connection snapshot

import { startOAuthListener } from './oauth-listener.js';
import { getSecretAsync, setSecret, deleteSecret } from '../vault.js';
import { loadConfig } from '../config.js';
import { stopIssuePolling } from '../github-issues-sync.js';
import { log } from '../logger.js';
import { clearGitHubReconnectRequired, getGitHubConnectionStatus as readGitHubConnectionStatus } from './github-connection-state.js';

const GITHUB_AUTHORIZE_URL = 'https://github.com/login/oauth/authorize';
const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const GITHUB_USER_URL = 'https://api.github.com/user';

const ALLOWED_SCOPES = new Set(['public_repo', 'repo']);

// Holds the in-flight listener cancel handle so /api/github/connect/cancel
// can abort an open browser tab without spawning a competing flow.
const _state = {
  cancel: null,
  startedAt: 0,
};

function emit(broadcastDeployEvent, type, payload = {}) {
  try {
    if (typeof broadcastDeployEvent === 'function') {
      broadcastDeployEvent({ type, ...payload });
    }
  } catch (err) {
    log(`[github-oauth] SSE broadcast for ${type} failed: ${err?.message || err}`);
  }
}

function normalizeScope(scope) {
  const trimmed = String(scope || 'public_repo').trim().toLowerCase();
  if (!ALLOWED_SCOPES.has(trimmed)) {
    throw new Error(`Unsupported GitHub scope: ${scope}`);
  }
  return trimmed;
}

async function exchangeCodeForToken({ clientId, clientSecret, code, redirectUri }) {
  const body = new URLSearchParams({
    client_id: clientId,
    client_secret: clientSecret,
    code,
  });
  const resp = await fetch(GITHUB_TOKEN_URL, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'Orbit',
    },
    body: body.toString(),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`GitHub token exchange failed (${resp.status}): ${text || 'no body'}`);
  }
  const data = await resp.json().catch(() => null);
  if (!data || data.error) {
    throw new Error(data?.error_description || data?.error || 'GitHub token exchange returned no token');
  }
  if (!data.access_token) {
    throw new Error('GitHub token exchange returned no access_token');
  }
  return data.access_token;
}

async function fetchGitHubUser(accessToken) {
  const resp = await fetch(GITHUB_USER_URL, {
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'User-Agent': 'Orbit',
      Accept: 'application/vnd.github+json',
    },
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => '');
    throw new Error(`GitHub /user failed (${resp.status}): ${text || 'no body'}`);
  }
  return resp.json();
}

/**
 * Start the GitHub OAuth flow. Returns the auth URL plus a promise that
 * resolves with the connected user identity after the callback lands.
 *
 * The caller is expected to:
 *   1. respond to the HTTP request immediately with { started: true, authUrl }
 *   2. open the auth URL in the renderer (window.orbit.shell.openExternal)
 *   3. await the returned `completion` promise in the background, then
 *      broadcast `github-connected` on resolution
 */
export async function startGitHubOAuth(scope, { broadcastDeployEvent } = {}) {
  const { clientId, clientSecret } = await requireGitHubCredentials(process.env, getSecretAsync);
  const normalizedScope = normalizeScope(scope);

  // Cancel any prior in-flight flow so the user always sees the latest one.
  if (typeof _state.cancel === 'function') {
    try { _state.cancel(); } catch { /* ignore */ }
    _state.cancel = null;
  }

  const successHtml = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Connected GitHub</title>
    <style>body{font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;background:#faf9f7;margin:0}.card{text-align:center;padding:3rem 4rem;background:#fff;border-radius:16px;box-shadow:0 4px 24px rgba(0,0,0,0.08)}.check{font-size:3rem;margin-bottom:1rem}h1{font-size:1.4rem;font-weight:700;color:#1a1a1a;margin-bottom:0.5rem}p{color:#666;font-size:0.95rem}</style></head>
    <body><div class="card"><div class="check">✓</div><h1>GitHub connected</h1><p>You can close this tab and return to Orbit.</p></div>
    <script>setTimeout(()=>{try{window.close()}catch(e){}},2000);</script></body></html>`;

  const { port, state, tokenPromise, cancel } = await startOAuthListener({
    tokenParam: 'code',
    successHtml,
  });
  _state.cancel = cancel;
  _state.startedAt = Date.now();

  // The Sivants token-exchange (POST /auth/github/token) reads the account's
  // verified primary email via GitHub's /user/emails endpoint, which requires
  // the `user:email` scope. Requesting `repo` alone makes that call 403, so the
  // backend rejects sign-in with `github_email_error`. Always request user:email
  // alongside the repo scope. (Adding a scope re-triggers GitHub's consent page.)
  const requestedScope = `${normalizedScope} user:email`;
  const redirectUri = `http://localhost:${port}/auth/callback`;
  const authUrl = `${GITHUB_AUTHORIZE_URL}?` + new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    scope: requestedScope,
    state,
  }).toString();

  // Background completion — resolves with the connected user, never throws to
  // the caller; failures are logged + reported via SSE so the UI can surface
  // them and reset the spinner.
  const completion = (async () => {
    try {
      const code = await tokenPromise;
      // The listener has already verified `state` for CSRF; a second
      // explicit check is unnecessary, but document the trust boundary.
      const accessToken = await exchangeCodeForToken({
        clientId,
        clientSecret,
        code,
        redirectUri,
      });
      const user = await fetchGitHubUser(accessToken);
      const username = String(user?.login || '').trim();
      const avatarUrl = String(user?.avatar_url || '').trim();
      if (!username) {
        throw new Error('GitHub /user response missing login');
      }
      await setSecret('github_token', accessToken, 'GitHub access token');
      await setSecret('github_username', username, 'GitHub username');
      await setSecret('github_avatar_url', avatarUrl, 'GitHub avatar URL');
      await clearGitHubReconnectRequired();
      _state.cancel = null;
      emit(broadcastDeployEvent, 'github-connected', { username, avatarUrl });
      return { username, avatarUrl };
    } catch (err) {
      _state.cancel = null;
      const rawMessage = err?.message || '';
      const message = ['cancelled', 'timed out'].includes(rawMessage)
        ? rawMessage : 'GitHub authorization could not be completed. Please try again.';
      if (message === 'cancelled') {
        emit(broadcastDeployEvent, 'github-connect-cancelled', {});
      } else if (message === 'timed out') {
        emit(broadcastDeployEvent, 'github-connect-failed', { error: 'timed out' });
      } else {
        log(`[github-oauth] flow failed: ${message}`);
        emit(broadcastDeployEvent, 'github-connect-failed', { error: message });
      }
      throw new Error(message);
    }
  })();
  // Swallow at the outer boundary so an unhandled rejection doesn't crash the
  // server when the request handler returned early without awaiting.
  completion.catch(() => {});

  return { authUrl, completion };
}

/**
 * Aborts the in-flight OAuth flow (if any). Idempotent — returns whether a
 * flow was actively running.
 */
export function cancelGitHubOAuth() {
  if (typeof _state.cancel !== 'function') return { cancelled: false };
  try {
    _state.cancel();
  } catch {
    /* ignore */
  }
  _state.cancel = null;
  return { cancelled: true };
}

/**
 * Reads vault keys and returns a snapshot for the settings UI.
 * Tolerates an uninitialized vault — returns { connected: false } in that case
 * so the settings panel can render the disconnected state without crashing.
 */
export function getGitHubConnectionStatus() {
  return readGitHubConnectionStatus();
}

/**
 * Disconnect GitHub:
 *   1. stopIssuePolling for every project with github_repo_name set, so the
 *      poller can't keep racing the cleared vault
 *   2. clear the three vault keys
 *   3. broadcast github-disconnected
 *
 * Webhook secrets (per-project) are intentionally left in place — GitHub
 * still has them registered. They are rotated only when the user clicks
 * "Regenerate" in per-project settings.
 */
export async function disconnectGitHub({ broadcastDeployEvent } = {}) {
  try {
    const cfg = loadConfig();
    const projects = cfg?.projects || {};
    for (const [slug, project] of Object.entries(projects)) {
      const hasRepo = project?.github_repo_name || project?.github_repo;
      if (hasRepo) {
        try { stopIssuePolling(slug); }
        catch (err) { log(`[github-oauth] stopIssuePolling(${slug}) failed: ${err?.message || err}`); }
      }
    }
  } catch (err) {
    log(`[github-oauth] disconnect: project enumeration failed: ${err?.message || err}`);
  }

  // Cancel any in-flight flow so a half-connected state can't outrun the
  // disconnect.
  if (typeof _state.cancel === 'function') {
    try { _state.cancel(); } catch { /* ignore */ }
    _state.cancel = null;
  }

  await deleteSecret('github_token');
  await deleteSecret('github_username');
  await deleteSecret('github_avatar_url');
  await clearGitHubReconnectRequired();

  emit(broadcastDeployEvent, 'github-disconnected', {});
  return { ok: true };
}
