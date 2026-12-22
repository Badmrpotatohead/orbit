// Orbit — WSL helper connect bundle contract.
// Covers: bundle shape, expiry, node-id and account mismatch refusal, and the
// guarantee that no representation intended for a log carries secret material.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

import {
  CONNECT_BUNDLE_TTL_MS,
  CONNECT_BUNDLE_VERSION,
  HELPER_CONNECT_SECRET_FIELDS,
  assertBundleMatchesNode,
  assertHelperConnectBundle,
  buildHelperConnectBundle,
  buildHelperConnectCommand,
  buildHelperDisconnectBundle,
  isHelperConnectBundleExpired,
  parseHelperNodeId,
  redactHelperConnectBundle,
  windowsPathToWslPath,
} from '../src/wsl-helper-connect.js';

const NODE_ID = '11111111-2222-3333-4444-555555555555';
const OTHER_NODE_ID = '99999999-8888-7777-6666-555555555555';
const ACCOUNT_ID = 'acct_live_1';
const ISSUED_AT = 1_700_000_000_000;
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const SECRETS = Object.freeze({
  apiKey: 'test-api-key-value-not-real',
  tunnelSecret: 'test-tunnel-secret-value-not-real',
  oauthJwtSecret: 'test-oauth-secret-value-not-real',
});

function bundle(overrides = {}) {
  return buildHelperConnectBundle({
    nodeId: NODE_ID,
    accountId: ACCOUNT_ID,
    nodeLabel: 'Ubuntu-24.04 helper',
    tunnel: { subdomain: 'helper-abc', url: 'https://helper-abc.sivants.com', status: 'active' },
    ...SECRETS,
    issuedAt: ISSUED_AT,
    ...overrides,
  });
}

test('connect bundle carries the full relay identity for the helper node', () => {
  const value = bundle();
  assert.equal(value.bundleVersion, CONNECT_BUNDLE_VERSION);
  assert.equal(value.action, 'connect');
  assert.equal(value.nodeId, NODE_ID);
  assert.equal(value.accountId, ACCOUNT_ID);
  assert.equal(value.expiresAt, ISSUED_AT + CONNECT_BUNDLE_TTL_MS);
  assert.deepEqual(value.tunnel, {
    mode: 'sivants',
    subdomain: 'helper-abc',
    url: 'https://helper-abc.sivants.com',
    status: 'active',
    nodeId: NODE_ID,
    accountId: ACCOUNT_ID,
  });
  for (const field of HELPER_CONNECT_SECRET_FIELDS) assert.equal(value[field], SECRETS[field]);
  assert.doesNotThrow(() => assertHelperConnectBundle(value));
});

test('the tunnel record is bound to the helper node id, never the desktop', () => {
  const value = bundle();
  assert.equal(value.tunnel.nodeId, NODE_ID);
  assert.notEqual(value.tunnel.nodeId, OTHER_NODE_ID);
});

test('a bundle missing any secret is refused at build time', () => {
  for (const field of HELPER_CONNECT_SECRET_FIELDS) {
    assert.throws(() => bundle({ [field]: '' }), (error) => error.code === 'bundle_invalid');
  }
  assert.throws(() => bundle({ tunnel: null }), (error) => error.code === 'bundle_invalid');
  assert.throws(() => bundle({ accountId: '  ' }), (error) => error.code === 'bundle_invalid');
});

test('bundles expire ten minutes after issue', () => {
  const value = bundle();
  assert.equal(isHelperConnectBundleExpired(value, ISSUED_AT), false);
  assert.equal(isHelperConnectBundleExpired(value, value.expiresAt - 1), false);
  assert.equal(isHelperConnectBundleExpired(value, value.expiresAt), true);
  assert.throws(
    () => assertBundleMatchesNode(value, { nodeId: NODE_ID, accountId: ACCOUNT_ID, now: value.expiresAt }),
    (error) => error.code === 'bundle_expired',
  );
});

test('the helper refuses a bundle addressed to another node id', () => {
  assert.throws(
    () => assertBundleMatchesNode(bundle(), { nodeId: OTHER_NODE_ID, accountId: ACCOUNT_ID, now: ISSUED_AT }),
    (error) => error.code === 'helper_node_mismatch',
  );
});

test('the helper refuses a bundle from another account', () => {
  assert.throws(
    () => assertBundleMatchesNode(bundle(), { nodeId: NODE_ID, accountId: 'acct_other', now: ISSUED_AT }),
    (error) => error.code === 'helper_account_mismatch',
  );
});

test('the helper accepts its own current bundle', () => {
  const value = bundle();
  assert.equal(
    assertBundleMatchesNode(value, { nodeId: NODE_ID.toUpperCase(), accountId: ACCOUNT_ID, now: ISSUED_AT + 1_000 }),
    value,
  );
});

test('the redacted form carries no secret material', () => {
  const value = bundle();
  const redacted = redactHelperConnectBundle(value);
  const serialized = JSON.stringify(redacted);
  for (const field of HELPER_CONNECT_SECRET_FIELDS) {
    assert.equal(serialized.includes(SECRETS[field]), false, `${field} leaked into the redacted form`);
    assert.equal(Object.hasOwn(redacted, field), false);
  }
  assert.equal(redacted.secrets, 'redacted');
  assert.equal(redacted.nodeId, NODE_ID);
  assert.equal(redacted.tunnelSubdomain, 'helper-abc');
});

test('the disconnect bundle carries identity only', () => {
  const value = buildHelperDisconnectBundle({ nodeId: NODE_ID, accountId: ACCOUNT_ID, issuedAt: ISSUED_AT });
  assert.equal(value.action, 'disconnect');
  for (const field of HELPER_CONNECT_SECRET_FIELDS) assert.equal(Object.hasOwn(value, field), false);
  assert.equal(redactHelperConnectBundle(value).secrets, 'none');
  assert.throws(
    () => assertBundleMatchesNode(value, { nodeId: OTHER_NODE_ID, accountId: ACCOUNT_ID, now: ISSUED_AT }),
    (error) => error.code === 'helper_node_mismatch',
  );
});

test('an unreadable helper node id is refused rather than guessed', () => {
  assert.equal(parseHelperNodeId(` ${NODE_ID}\n`), NODE_ID);
  for (const bad of ['', 'not a uuid', '../../etc/passwd', null]) {
    assert.throws(() => parseHelperNodeId(bad), (error) => error.code === 'helper_node_id_unreadable');
  }
});

test('the operator fallback command reads the bundle from stdin', () => {
  const command = buildHelperConnectCommand('/mnt/c/Users/x/Temp/orbit-connect.json');
  assert.equal(
    command,
    "sudo bash -c '/opt/orbit-node/current/admin/orbit-node-admin.sh connect - < /mnt/c/Users/x/Temp/orbit-connect.json'",
  );
  assert.match(buildHelperConnectCommand('/tmp/b.json', { action: 'disconnect' }), /disconnect - < \/tmp\/b\.json/);
  assert.equal(windowsPathToWslPath('C:\\Users\\x\\Temp\\b.json'), '/mnt/c/Users/x/Temp/b.json');
});

test('unsupported bundle versions are refused', () => {
  assert.throws(
    () => assertHelperConnectBundle({ ...bundle(), bundleVersion: 2 }),
    (error) => error.code === 'bundle_version_unsupported',
  );
});

test('the admin channel never echoes bundle content back to the operator', () => {
  const script = readFileSync(resolve(ROOT, 'scripts/wsl-node/orbit-node-admin.sh'), 'utf8');
  const connectBlock = script.slice(script.indexOf('connect_node()'), script.indexOf('uninstall_orbit()'));
  assert.ok(connectBlock.includes('ORBIT_CONNECT_BUNDLE'), 'the bundle must travel in the environment, not argv');
  assert.equal(/echo\s+"?\$(?:ORBIT_CONNECT_)?BUNDLE/.test(connectBlock), false);
  assert.equal(/printf[^\n]*\$BUNDLE/.test(connectBlock), false);
  assert.equal(connectBlock.includes('set -x'), false);
});

test('the helper prep script gates on identity before it writes anything', () => {
  const prep = readFileSync(resolve(ROOT, 'scripts/wsl-node/connect-node.mjs'), 'utf8');
  const gate = prep.indexOf('assertBundleMatchesNode');
  const write = prep.indexOf('setSecret');
  assert.ok(gate > 0, 'prep script must use the shared identity gate');
  assert.ok(write > gate, 'no vault write may precede the identity gate');
  assert.equal(prep.includes('console.log(bundle'), false);
});
