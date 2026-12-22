import { apiRequest } from '../api.js';
import { clearCredentials, getCredentials, saveCredentials } from '../auth.js';

export function formatServerTimestamp(value, fallback) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return fallback;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : fallback;
}

export async function cmdLogin(opts) {
  await saveCredentials(opts.server, opts.token);
  console.log(`Connected to ${opts.server.replace(/\/+$/, '')}`);
}

export async function cmdLogout(opts) {
  const creds = await getCredentials(opts.server).catch(() => null);
  if (creds && !opts.local) {
    try {
      await apiRequest('/oauth/revoke', { method: 'POST', server: creds.serverUrl });
    } catch (error) {
      const failure = new Error(`Remote token revocation failed; local credentials were kept for retry. ${error.message}`);
      failure.exitCode = error.exitCode || 1;
      throw failure;
    }
  }
  await clearCredentials(opts.server);
  console.log('Logged out.');
}

export async function cmdWhoami(opts) {
  const data = await apiRequest('/api/cli/whoami', { server: opts.server });
  if (opts.json) return console.log(JSON.stringify(data, null, 2));
  const creds = await getCredentials(opts.server);
  console.log(`Server: ${creds.serverUrl}`);
  console.log(`Token created: ${formatServerTimestamp(data.auth?.createdAt, 'unknown')}`);
  console.log(`Last used: ${formatServerTimestamp(data.auth?.lastUsedAt, 'now')}`);
}
