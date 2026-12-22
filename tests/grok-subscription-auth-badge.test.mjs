import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import {
  getGrokAuthStatus, grokAuthMode, grokAuthExpired,
} from '../src/grok-auth-status.js';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const settingsRoutes = readFileSync(new URL('../src/routes/settings.js', import.meta.url), 'utf8');

function homeWith(auth) {
  const home = mkdtempSync(join(tmpdir(), 'grok-auth-'));
  mkdirSync(join(home, '.grok'), { recursive: true });
  if (auth !== null) writeFileSync(join(home, '.grok', 'auth.json'), JSON.stringify(auth));
  return home;
}

// Grok keys credentials by "<issuer>::<client-id>" rather than one flat token.
const oidcEntry = (over = {}) => ({
  'https://auth.x.ai::client-1': {
    key: 'x'.repeat(40), auth_mode: 'oidc', principal_type: 'User',
    refresh_token: 'r'.repeat(40), expires_at: '2099-01-01T00:00:00Z', ...over,
  },
});

test('an interactive CLI sign-in reads as a subscription', () => {
  const status = getGrokAuthStatus({ homeDir: homeWith(oidcEntry()) });
  assert.equal(status.authenticated, true);
  assert.equal(status.authMode, 'subscription');
  assert.equal(status.expired, false);
});

// Claiming a subscription the user does not have is the failure this fixes;
// the inverse mistake is the cheaper one.
test('a key-mode credential is not reported as a subscription', () => {
  assert.equal(grokAuthMode(oidcEntry({ auth_mode: 'api_key' })), 'apikey');
  assert.equal(grokAuthMode({}), null);
});

test('a missing or unreadable file is signed out, not an error state', () => {
  const absent = getGrokAuthStatus({ homeDir: homeWith(null) });
  assert.equal(absent.authenticated, false);
  assert.equal(absent.error, null, 'a file that was never created is not a failure');
});

// The CLI refreshes on its own, so a stale timestamp with a refresh token is
// still a live session. Declaring a working setup dead is the worse call.
test('expiry only counts when there is no way back', () => {
  const past = { expires_at: '2000-01-01T00:00:00Z' };
  assert.equal(grokAuthExpired(oidcEntry(past)), false, 'a refresh token means the CLI can recover');
  assert.equal(grokAuthExpired(oidcEntry({ ...past, refresh_token: '' })), true);
  assert.equal(grokAuthExpired(oidcEntry({ expires_at: undefined })), false, 'no expiry stated is not expired');
});

test('authentication never depends on finding the binary', () => {
  const status = getGrokAuthStatus({
    homeDir: homeWith(oidcEntry()),
    resolveBinary: () => { throw new Error('probe hung'); },
  });
  assert.equal(status.authenticated, true, 'a failing binary probe must not sign the user out');
  assert.equal(status.binaryFound, false);
});

test('the route mirrors the codex one it was modelled on', () => {
  assert.match(settingsRoutes, /app\.get\('\/api\/settings\/grok\/auth-status'/);
  assert.match(settingsRoutes, /import \{ getGrokAuthStatus \}/);
});

function badge(state, keyStatus) {
  const at = dashboard.indexOf('function _mtAuthBadge(');
  const src = dashboard.slice(at, dashboard.indexOf('\nfunction _mtProviderRequiresVaultKey', at));
  // eslint-disable-next-line no-new-func
  const make = new Function('state', '_mtProviderKeyStatus', 'esc', '_mtProviderRequiresVaultKey',
    `${src}; return _mtAuthBadge;`);
  const fn = make(state, keyStatus, (x) => x, (p) => ['deepseek', 'minimax', 'xai', 'zhipu'].includes(p));
  return (provider) => fn({}, provider).replace(/<[^>]*>/g, '');
}

const noKey = () => ({ hasKey: false });
const withKey = () => ({ hasKey: true });

// xAI sat in a hardcoded vault-key list, so the card could only ever say
// "API key" or "Key needed" no matter how the user had actually signed in.
test('a signed-in Grok CLI shows Subscription', () => {
  assert.equal(badge({ _grokAuthStatus: { authenticated: true, authMode: 'subscription' } }, noKey)('xai'), 'Subscription');
});

test('a pasted key still works and is still reported', () => {
  assert.equal(badge({ _grokAuthStatus: { authenticated: false } }, withKey)('xai'), 'API key');
});

test('the states that need action say which action', () => {
  assert.equal(badge({ _grokAuthStatus: { authenticated: false } }, noKey)('xai'), 'Key needed');
  assert.equal(badge({ _grokAuthStatus: { authenticated: false, expired: true } }, noKey)('xai'), 'Sign-in expired');
  assert.equal(badge({}, noKey)('xai'), 'Key needed', 'before the status loads, do not promise a subscription');
});

test('the other vault-key providers are untouched', () => {
  for (const provider of ['deepseek', 'minimax', 'zhipu']) {
    assert.equal(badge({ _grokAuthStatus: { authenticated: true, authMode: 'subscription' } }, noKey)(provider), 'Key needed');
  }
});

test('the client refreshes the status the same way codex does', () => {
  assert.match(dashboard, /async function refreshGrokAuthStatus\(silent\)/);
  assert.match(dashboard, /fetch\('\/api\/settings\/grok\/auth-status'\)/);
  assert.match(dashboard, /state\._grokAuthStatus = nextStatus/);
  assert.match(dashboard, /^refreshGrokAuthStatus\(true\);$/m, 'and primes it on load');
});
