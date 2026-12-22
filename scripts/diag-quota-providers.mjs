// Diagnostic: quota provider connectivity test
// Usage: node scripts/diag-quota-providers.mjs
// Logs only HTTP status codes — never logs token values or credentials.

import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const TOKEN_SKEW_MS = 30_000;

function redact(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  return Object.fromEntries(
    Object.entries(obj).map(([k, v]) => {
      const lk = k.toLowerCase();
      if (lk.includes('token') || lk.includes('key') || lk.includes('secret') || lk.includes('password')) {
        return [k, '[REDACTED]'];
      }
      return [k, typeof v === 'object' && v !== null ? redact(v) : v];
    })
  );
}

function keyShape(obj) {
  if (!obj || typeof obj !== 'object') return typeof obj;
  if (Array.isArray(obj)) return `Array[${obj.length}]`;
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, typeof v === 'object' && v !== null ? keyShape(v) : typeof v]));
}

// ── Fix 2: Antigravity connectivity test ─────────────────────────────────────
async function diagAntigravity() {
  console.log('\n=== ANTIGRAVITY (cloudcode-pa.googleapis.com) ===');
  const credsPath = join(homedir(), '.gemini', 'oauth_creds.json');
  if (!existsSync(credsPath)) {
    console.log('STATUS: not_configured (oauth_creds.json not found)');
    return;
  }
  let creds;
  try {
    creds = JSON.parse(readFileSync(credsPath, 'utf8'));
  } catch {
    console.log('STATUS: parse_error (could not read oauth_creds.json)');
    return;
  }
  const token = creds?.access_token || null;
  const expiry = Number(creds?.expiry_date || 0);
  if (!token) {
    console.log('STATUS: not_configured (no access_token in oauth_creds.json)');
    return;
  }
  if (expiry && expiry <= Date.now() + TOKEN_SKEW_MS) {
    console.log('STATUS: token_expired (expiry_date is in the past)');
    console.log('ACTION: Run `gemini auth login` to refresh credentials');
    return;
  }

  const CLOUD_CODE_BASE = 'https://cloudcode-pa.googleapis.com';
  const LOOPBACK_METHOD = '/exa.language_server_pb.LanguageServerService/GetUserStatus';
  const candidates = [
    { url: `${CLOUD_CODE_BASE}${LOOPBACK_METHOD}`, method: 'POST', extraHeaders: { 'content-type': 'application/grpc-web+proto' }, body: new Uint8Array() },
    { url: `${CLOUD_CODE_BASE}${LOOPBACK_METHOD}`, method: 'GET' },
    { url: `${CLOUD_CODE_BASE}/v1internal:userStatus`, method: 'GET' },
    { url: `${CLOUD_CODE_BASE}/v1/user/status`, method: 'GET' },
  ];
  const baseHeaders = { Authorization: `Bearer [REDACTED]`, Accept: 'application/json' };
  for (const c of candidates) {
    try {
      const resp = await fetch(c.url, {
        method: c.method,
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...c.extraHeaders },
        body: c.body,
        signal: AbortSignal.timeout(10_000),
      });
      const text = await resp.text();
      console.log(`CANDIDATE: ${c.method} ${c.url}`);
      console.log(`STATUS: HTTP ${resp.status}`);
      if (resp.ok) {
        try {
          const json = JSON.parse(text);
          console.log('RESPONSE_SHAPE:', JSON.stringify(keyShape(json), null, 2));
        } catch {
          console.log('RESPONSE_TYPE: non-JSON', text.slice(0, 200));
        }
        return;
      }
    } catch (err) {
      console.log(`CANDIDATE: ${c.method} ${c.url}`);
      console.log(`STATUS: NETWORK_ERROR — ${err.message}`);
    }
  }
}

// ── Fix 3: Codex quota diagnostic ────────────────────────────────────────────
async function diagCodex() {
  console.log('\n=== CODEX (chatgpt.com/backend-api/wham/usage) ===');
  console.log('STATUS: disabled (wham/usage polling has been disabled entirely to avoid bans)');
}

await diagAntigravity();
await diagCodex();
console.log('\n=== DIAGNOSTIC COMPLETE ===');
