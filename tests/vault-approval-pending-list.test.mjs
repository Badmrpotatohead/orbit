// A vault transfer approval used to reach the desktop window only through a
// one-shot push. If the server→window event stream was reconnecting at that
// moment, the requesting machine showed its code while this machine showed
// nothing, and the request timed out denied. The server now keeps the pending
// list and the window polls it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'orbit-vault-pending-'));
const cfg = join(root, 'config'); mkdirSync(cfg);
process.env.ORBIT_CONFIG_DIR = cfg;
writeFileSync(join(cfg, 'config.json'), JSON.stringify({ settings: {}, projects: {} }));
process.on('exit', () => { try { rmSync(root, { recursive: true, force: true }); } catch {} });

const relay = await import('../src/relay-client.js');
const { onRelayEvents, requestUserApproval, resolveUserApproval, listPendingApprovals } = relay;
const repoRoot = resolve(import.meta.dirname, '..');

test('a pending approval stays listed until it is answered, even when the push was lost', async () => {
  onRelayEvents({ onApprovalRequest: () => { /* push dropped on the floor */ } });
  const decision = requestUserApproval({
    correlationId: 'corr-missed-push',
    requesterNode: 'Orbit-DESKTOP-BACKUP',
    services: [{ service: 'openai', label: 'OpenAI', scope: null }],
    code: '482913',
  }, 60_000);

  const pending = listPendingApprovals();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].correlationId, 'corr-missed-push');
  assert.equal(pending[0].requesterNode, 'Orbit-DESKTOP-BACKUP');
  assert.equal(pending[0].code, '482913');
  assert.deepEqual(pending[0].services, [{ service: 'openai', label: 'OpenAI', scope: null }]);
  assert.ok(pending[0].expiresAt > Date.now());

  assert.equal(resolveUserApproval('corr-missed-push', true), true);
  assert.equal(await decision, true);
  assert.deepEqual(listPendingApprovals(), []);
});

test('the listed copy cannot change the pending request', async () => {
  onRelayEvents({ onApprovalRequest: () => {} });
  const decision = requestUserApproval({
    correlationId: 'corr-copy', requesterNode: 'Peer', services: [{ service: 'a', label: 'A' }], code: '111111',
  }, 60_000);
  const [copy] = listPendingApprovals();
  copy.code = 'tampered';
  copy.services[0].label = 'tampered';
  const [again] = listPendingApprovals();
  assert.equal(again.code, '111111');
  assert.equal(again.services[0].label, 'A');
  resolveUserApproval('corr-copy', false);
  assert.equal(await decision, false);
});

test('server exposes the pending list on a localhost-only route', () => {
  const server = readFileSync(resolve(repoRoot, 'src/server.js'), 'utf8');
  assert.match(server, /app\.get\('\/api\/vault\/import\/approvals', requireLocalhost,/);
});

test('dashboard polls pending approvals and closes expired modals', () => {
  const html = readFileSync(resolve(repoRoot, 'src/dashboard.html'), 'utf8');
  const start = html.indexOf('async function _vaultApprovalSync()');
  assert.ok(start > 0, 'sync function present');
  const body = html.slice(start, start + 1500);
  assert.match(body, /fetch\('\/api\/vault\/import\/approvals'/);
  assert.match(body, /_vaultApprovalActive && !live\.has\(_vaultApprovalActive\.correlationId\)\) _vaultApprovalTeardown\(\)/);
  assert.match(body, /showVaultApprovalModal\(p\)/);
  assert.match(html, /setInterval\(\(\) => \{ void _vaultApprovalSync\(\); \}, 3000\);/);
});
