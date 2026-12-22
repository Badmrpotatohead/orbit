import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');

test('vault edit modal keeps local-only save as the default and uses the required copy', () => {
  const localCopy = 'Save on this computer';
  const allCopy = 'Save on all my Orbit computers';
  const localIndex = dashboard.indexOf(localCopy);
  const allIndex = dashboard.indexOf(allCopy);

  assert.ok(localIndex >= 0);
  assert.ok(allIndex > localIndex);
  assert.match(dashboard, /name="vf-save-target" value="local" checked/);
  assert.match(dashboard, /Updates this key only on this machine\./);
  assert.match(dashboard, /Updates this key here and sends the same updated key to your other known Orbit computers\./);
});

test('vault save UI sends the account roster and renders persistence-aware per-node results', () => {
  assert.match(dashboard, /window\.orbit\.sivants\.listNodes\(\)/);
  assert.match(dashboard, /knownNodes: syncInventory\.knownNodes/);
  assert.match(dashboard, /Saved on this computer\./);
  assert.match(dashboard, /— Updated/);
  assert.match(dashboard, /— Offline; not updated/);
  assert.match(dashboard, /Try syncing again when it’s online\./);
});

test('vault Save results surfaces remote sync failures inside the active modal', () => {
  const resultsStart = dashboard.indexOf('function _vaultShowSyncResults');
  const resultsEnd = dashboard.indexOf('async function submitVaultForm', resultsStart);
  assert.ok(resultsStart >= 0 && resultsEnd > resultsStart, 'Save results renderer should be present');
  const resultsRenderer = dashboard.slice(resultsStart, resultsEnd);

  assert.match(resultsRenderer, /openModal\('Save results'/);
  assert.match(resultsRenderer, /class="vault-sync-result-error" role="alert"/);
  assert.match(resultsRenderer, /Couldn’t update \$\{result\?\.nodeLabel/);
  assert.doesNotMatch(resultsRenderer, /showToast\(/, 'sync failures shown in Save results should not also create a duplicate toast');
});

test('both real vault save endpoints invoke the same post-save sync orchestration', () => {
  const directRoute = server.slice(
    server.indexOf("app.post('/vault/:service'"),
    server.indexOf("app.patch('/vault/:service'"),
  );
  const testedRoute = server.slice(
    server.indexOf("app.post('/vault/:service/test-and-save'"),
    server.indexOf("app.get('/deploy/vercel/projects/:projectId/latest'"),
  );

  assert.match(directRoute, /syncSavedVaultEntry\(req\.body/);
  assert.match(testedRoute, /syncSavedVaultEntry\(req\.body/);
  assert.match(server, /statusAvailable: body\?\.nodeStatusAvailable === true/);
});
