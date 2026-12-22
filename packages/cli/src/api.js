import { getCredentials } from './auth.js';

const CLI_VERSION = '0.1.0';

function joinUrl(serverUrl, path) {
  return `${serverUrl.replace(/\/+$/, '')}${path.startsWith('/') ? path : `/${path}`}`;
}

export async function apiRequest(path, opts = {}) {
  const { serverUrl, token } = await getCredentials(opts.server);
  const headers = { ...(opts.headers || {}), Authorization: `Bearer ${token}` };
  if (opts.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
  let resp;
  try {
    resp = await fetch(joinUrl(serverUrl, path), { ...opts, headers });
  } catch (err) {
    const e = new Error(`Could not reach Orbit at ${serverUrl}: ${err.message}`);
    e.exitCode = 2;
    throw e;
  }
  const minVersion = resp.headers.get('x-orbit-min-cli-version');
  if (minVersion && minVersion > CLI_VERSION) {
    console.warn(`Orbit server expects CLI >= ${minVersion}. Current CLI is ${CLI_VERSION}.`);
  }
  if (resp.status === 426) throw new Error('Orbit CLI is too old. Upgrade with npm install -g @sivants/orbit-cli.');
  const text = await resp.text();
  const data = text ? JSON.parse(text) : null;
  if (!resp.ok) throw new Error(data?.error || data?.message || `HTTP ${resp.status}`);
  return data;
}
