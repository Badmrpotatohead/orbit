// ============================================================
// Orbit — Google Play Store Integration (Read-Only)
// ============================================================
// Provides read-only Google Play Developer API helpers.
// Auth: service account JSON (path in config or vault).
// Strictly read-only — no write operations.

import { getSecret } from './vault.js';
import { readFileSync } from 'fs';
import { createPrivateKey, sign } from 'crypto';

// ── Structured error helper ─────────────────────────────────
function playError(code, message) {
  return { error: true, code, message };
}

// ── JWT for Google OAuth2 service account ───────────────────

function base64url(buf) {
  return Buffer.from(buf).toString('base64')
    .replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

function generateGoogleJwt(serviceAccount) {
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = {
    iss: serviceAccount.client_email,
    scope: 'https://www.googleapis.com/auth/androidpublisher',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  };

  const headerB64 = base64url(JSON.stringify(header));
  const payloadB64 = base64url(JSON.stringify(payload));
  const signingInput = `${headerB64}.${payloadB64}`;

  const key = createPrivateKey(serviceAccount.private_key);
  const signature = sign('sha256', Buffer.from(signingInput), key);

  return `${signingInput}.${base64url(signature)}`;
}

async function getAccessToken(serviceAccount) {
  const jwt = generateGoogleJwt(serviceAccount);
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${jwt}`,
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw playError('AUTH_FAILED', `Google OAuth2 token exchange failed (${res.status}): ${body}`);
  }
  const data = await res.json();
  return data.access_token;
}

// ── Auth + fetch ────────────────────────────────────────────

function getServiceAccount(projectConfig) {
  // Try vault first (JSON string), then config path
  const vaultJson = getSecret('playstore_service_account');
  if (vaultJson) {
    try {
      return JSON.parse(vaultJson);
    } catch {
      throw playError('AUTH_FAILED', 'playstore_service_account vault value is not valid JSON.');
    }
  }

  const saPath = projectConfig?.playstore_service_account_path;
  if (saPath) {
    try {
      return JSON.parse(readFileSync(saPath, 'utf8'));
    } catch (err) {
      throw playError('AUTH_FAILED', `Cannot read Play Store service account at "${saPath}": ${err.message}`);
    }
  }

  throw playError('NOT_CONFIGURED', 'Google Play service account not found. Set "playstore_service_account" in vault (JSON string) or "playstore_service_account_path" in project config.');
}

async function playFetch(path, projectConfig) {
  const sa = getServiceAccount(projectConfig);
  const token = await getAccessToken(sa);
  const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${path}`;
  const res = await fetch(url, {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    signal: AbortSignal.timeout(30000),
  });
  if (res.status === 429) throw playError('RATE_LIMITED', 'Google Play API rate limit exceeded. Try again shortly.');
  if (res.status === 401 || res.status === 403) throw playError('AUTH_FAILED', 'Google Play API auth failed. Check service account permissions.');
  if (res.status === 404) throw playError('NOT_FOUND', `Google Play resource not found: ${path}`);
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw playError('API_ERROR', `Google Play API error ${res.status}: ${body}`);
  }
  return res.json();
}

// ── Public API ──────────────────────────────────────────────

/**
 * Combined Play Store status: production + internal testing tracks.
 */
export async function playstoreStatus(projectConfig) {
  const pkg = projectConfig?.play_package_name;
  if (!pkg) throw playError('NOT_CONFIGURED', 'play_package_name not set in project config.');

  const [prodData, internalData] = await Promise.allSettled([
    playFetch(`${encodeURIComponent(pkg)}/tracks/production`, projectConfig),
    playFetch(`${encodeURIComponent(pkg)}/tracks/internal`, projectConfig),
  ]);

  const formatTrack = (result) => {
    if (result.status === 'rejected') {
      const err = result.reason;
      if (err?.code === 'NOT_FOUND') return { status: 'no_releases' };
      return { error: err?.message || 'Failed to fetch track' };
    }
    const track = result.value;
    const releases = (track.releases || []).map(r => ({
      name: r.name || null,
      versionCodes: r.versionCodes || [],
      status: r.status || null,
      userFraction: r.userFraction ?? null,
    }));
    return { track: track.track, releases };
  };

  return {
    package_name: pkg,
    production: formatTrack(prodData),
    internal_testing: formatTrack(internalData),
  };
}
