// ============================================================
// Orbit — GitHub saved-connection health
// ============================================================
// A rejected saved token is retained so the operator can reconnect without
// losing the account label or project bindings. The marker intentionally lives
// beside the token in the vault so a restart cannot make an expired login look
// healthy again.

import { getSecret, setSecret, deleteSecret } from '../vault.js';

export const GITHUB_RECONNECT_REQUIRED_ERROR = 'github_reconnect_required';
export const GITHUB_RECONNECT_REQUIRED_MESSAGE = 'Your GitHub connection expired. Reconnect GitHub in Settings → Integrations.';

const GITHUB_RECONNECT_MARKER = 'github_needs_reconnect';

export function createGitHubConnectionState({
  getSecretFn = getSecret,
  setSecretFn = setSecret,
  deleteSecretFn = deleteSecret,
} = {}) {
  function readStoredToken() {
    try { return getSecretFn('github_token') || null; }
    catch { return null; }
  }

  function needsReconnect() {
    try { return Boolean(readStoredToken() && getSecretFn(GITHUB_RECONNECT_MARKER)); }
    catch { return false; }
  }

  async function markReconnectRequired() {
    if (!readStoredToken()) return false;
    try {
      await setSecretFn(GITHUB_RECONNECT_MARKER, 'required', 'GitHub reconnect required');
      return true;
    } catch {
      return false;
    }
  }

  async function clearReconnectRequired() {
    try { await deleteSecretFn(GITHUB_RECONNECT_MARKER); }
    catch { /* An unavailable vault must not turn a successful call into a failure. */ }
  }

  async function observeSavedTokenResponse(token, status) {
    const stored = readStoredToken();
    if (!stored || !token || token !== stored) return false;
    if (Number(status) === 401) return markReconnectRequired();
    if (Number(status) >= 200 && Number(status) < 300) await clearReconnectRequired();
    return false;
  }

  function getStatus() {
    try {
      const token = readStoredToken();
      const username = getSecretFn('github_username');
      const avatarUrl = getSecretFn('github_avatar_url');
      const reconnect = Boolean(token && needsReconnect());
      return {
        connected: Boolean(token) && !reconnect,
        needsReconnect: reconnect,
        username: username || null,
        avatarUrl: avatarUrl || null,
      };
    } catch {
      return { connected: false, needsReconnect: false, username: null, avatarUrl: null };
    }
  }

  return {
    clearReconnectRequired,
    getStatus,
    markReconnectRequired,
    needsReconnect,
    observeSavedTokenResponse,
  };
}

const githubConnectionState = createGitHubConnectionState();

export const clearGitHubReconnectRequired = () => githubConnectionState.clearReconnectRequired();
export const getGitHubConnectionStatus = () => githubConnectionState.getStatus();
export const markGitHubReconnectRequired = () => githubConnectionState.markReconnectRequired();
export const observeSavedGitHubTokenResponse = (token, status) => githubConnectionState.observeSavedTokenResponse(token, status);
