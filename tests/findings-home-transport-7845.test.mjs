import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import express from 'express';

const root = mkdtempSync(join(process.cwd(), '.orbit/tmp/findings-transport-'));
const configDir = join(root, 'config');
process.env.ORBIT_CONFIG_DIR = configDir;
mkdirSync(configDir, { recursive: true });
const nodeId = '337968c1-0a1a-4477-bf58-9dd8845fd147';
const projectId = 'project_100f0674-ee1d-563d-8c3f-2d3d85bf306c';
const config = {
  tunnel: { accountId: 'fixture-account', nodeId },
  projectsRoot: root, settings: {},
  projects: { studioanchor_store: { id: projectId, path: root, settings: {} } },
};
writeFileSync(join(configDir, 'config.json'), JSON.stringify(config));
writeFileSync(join(configDir, 'node_id'), nodeId);

const { initQueue, getDb } = await import('../src/queue.js');
const { getProjectFindingsRuntimeNode } = await import('../src/project-findings-home-runtime.js');
const { mountMcpServer } = await import('../src/mcp-server.js');
const { refreshVaultRedactionCache } = await import('../src/vault-boundary.js');
const { fetchFindingsInventory } = await import('../src/project-findings-home.js');
await initQueue();

function fixtureRows() {
  return Array.from({ length: 43 }, (_, index) => ({
    assertion: `Finding ${index}: cross-node evidence survives a home migration`,
    detail: `The evidence and decision for finding ${index} have enough realistic context to cross the MCP transport. `.repeat(4),
    kind: 'constraint', scope: 'project', evidence: [{ prompt_number: '7845' }],
  }));
}

test('real MCP result path pages inventory and migration snapshots without masking node identity', async () => {
  const node = getProjectFindingsRuntimeNode('studioanchor_store');
  assert.equal(node.nodeId, nodeId);
  node.importSnapshot(fixtureRows());
  refreshVaultRedactionCache(() => ({ secrets: { 'sivants-node-key-provisioned-for': { service: 'sivants-node-key-provisioned-for', key: nodeId } } }), { force: true });
  const target = mountMcpServer({
    app: express(), config, pkg: { version: 'test' }, _qaRegistry: {}, _internalServerToken: 'test-token',
    broadcastDeployEvent: () => {}, spawnClaudeCode: () => {}, getExecutionSlotStatus: () => ({}),
    activeCodeProcesses: new Map(), killProcessTree: () => {}, _kickOffMemtracePreflight: () => {},
    getSpawnEnv: () => ({}), getRemoteMcpDevBypassStatus: () => ({ active: false }),
    _getOnboardingUrls: () => ({}), _getMcpDiscoveryUrls: () => ({}),
    shouldEscalateLowPromptReview: () => false, _isPromptLabelTaken: () => false,
    _isPromptNumberTaken: () => false, _findAvailablePromptSuffix: () => null,
    memtraceProxy: null, callSivants: async () => null, callGeminiReview: async () => null,
    callReviewFallback: async () => null, _recordApiUsage: () => {}, computePrimaryIsDeepSeek: () => false,
    parseComplexityLevel: value => value, getLocalNodeName: () => nodeId, isLocalhost: () => false,
    enrichWithColor: value => value, getProjectColor: () => null, applyPromptNumberToContent: value => value,
    detectClaudeFailure: () => null, runOauthDebugTest: async () => ({}), getClaudePath: () => null,
    getCachedOauthSecret: () => null,
  });
  const call = async (operation, values = {}) => {
    const response = await target.executeMcpTool('orbit_findings_home_internal', {
      project: 'studioanchor_store', frame: { type: 'findings:relay', operation, project: 'studioanchor_store', projectId, ...values },
    }, { authorization: { authority: 'operator' } });
    return JSON.parse(response.content.find(item => item.type === 'text').text);
  };
  const inventory = await fetchFindingsInventory(index => call('inventory', { index }));
  assert.equal(inventory.nodeId, nodeId);
  assert.equal(inventory.count, 43);
  assert.ok(JSON.stringify(inventory.findings).length > 10_000);
  const firstPage = await call('inventory', { index: 0 });
  assert.ok(firstPage.totalChunks > 1);
  assert.equal((await fetchFindingsInventory(async index => index === 0 ? firstPage : { ...firstPage, index, data: '' })).error, 'inventory_incomplete');
  const short = JSON.stringify(inventory.findings.slice(0, 10));
  assert.equal((await fetchFindingsInventory(async () => ({
    ...firstPage, index: 0, totalChunks: 1, totalChars: short.length,
    digest: createHash('sha256').update(short).digest('hex'), data: short,
  }))).error, 'inventory_incomplete');
  const ordinary = await target.executeMcpTool('orbit_findings_search', {
    project: 'studioanchor_store', query: 'Finding', limit: 25,
  }, { authorization: { authority: 'operator' } });
  assert.match(ordinary.content[0].text, /\[VAULT:sivants-node-key-provisioned-for\]/);
  assert.doesNotMatch(ordinary.content[0].text, new RegExp(nodeId));
  assert.equal(ordinary.noTruncate, undefined);

  const request = (operation, values) => call(operation, values);
  const extra = { ...fixtureRows()[0], assertion: 'Additional migration finding with an independent fingerprint' };
  const merged = await node._sendTransfer(request, 'merge-migration', {
    homeNodeId: nodeId, findings: [...inventory.findings, extra],
  });
  assert.equal(merged.created, 1);
  assert.equal(merged.count, 44);
  const incompleteTransfer = {
    transferId: '1f14d9ac-2a3a-461a-8c6b-0b18c581fa36', totalChunks: 2,
    totalChars: 12, digest: createHash('sha256').update('partial-data').digest('hex'),
  };
  assert.deepEqual(await call('transfer-chunk', { ...incompleteTransfer, index: 0, data: 'partial-' }), { received: 0 });
  assert.equal((await call('transfer-commit', incompleteTransfer)).error, 'inventory_incomplete');
  assert.equal(node.exportSnapshot().length, 44);
  const snapshot = [...node.exportSnapshot(), { ...extra, assertion: 'Move preparation includes another new finding' }];
  assert.ok(JSON.stringify(snapshot).length > 10_000);
  const prepared = await node._sendTransfer(request, 'move-prepare', {
    moveId: 'fixture-move', targetNodeId: nodeId, snapshot, confirmed: true,
  });
  assert.equal(prepared.prepared, true);
  assert.equal(prepared.count, 45);
  assert.equal((await fetchFindingsInventory(index => call('inventory', { index }))).count, 45);
});

test.after(() => { getDb().close(); rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); });
