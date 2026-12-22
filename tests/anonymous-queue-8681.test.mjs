import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { PROJECT, request, startHarness } from './helpers/pipeline-acceptance-harness.mjs';

test('an anonymous installation queues over the dashboard and MCP and keeps numbering after account setup', { skip: process.platform !== 'win32' }, async t => {
  const harness = await startHarness({
    label: 'anonymous-queue', settings: { promptNumberAuthorityNodeId: null },
    serverEnvOverrides: { SIVANTS_JWT: '', SIVANTS_API_KEY: '' },
  });
  t.after(() => harness.stop());
  const content = `[${PROJECT}] Prompt #NEXT — Add a short README section describing this project
complexity: low
audit: false

Add a short README section describing this project.`;
  const row = await request(harness.baseUrl, `/prompt/${PROJECT}`, { method: 'POST', body: { content } });
  assert.ok(row.id > 0);
  const { token } = await request(harness.baseUrl, '/auth/tokens', {
    method: 'POST', body: { label: 'anonymous fixture', scope: 'full' },
  });
  const client = new Client({ name: 'first-run-test', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp-v2', harness.baseUrl), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }));
    const result = await client.callTool({ name: 'orbit_queue_prompt', arguments: { project: PROJECT, content: content + ' Include usage.' } });
    assert.ok(!result.isError, result.content[0].text);
    const queued = JSON.parse(result.content[0].text);
    assert.ok(queued.id > row.id);
  } finally {
    await client.close();
  }
  const installId = await readFile(join(harness.configDir, 'install-count-id'), 'utf8');
  const config = JSON.parse(await readFile(join(harness.configDir, 'config.json'), 'utf8'));
  assert.equal(config.settings.promptNumberAuthorityNodeId, installId);

  // The single-computer account bootstrap saves this selection, then calls
  // the refresh route before the first relay roster necessarily arrives.
  config.settings.promptNumberAuthorityNodeId = (await readFile(join(harness.configDir, 'node_id'), 'utf8')).trim();
  await writeFile(join(harness.configDir, 'config.json'), JSON.stringify(config));
  await request(harness.baseUrl, '/api/internal/prompt-number-authority/refresh', { method: 'POST', body: {} });
  const signed = await request(harness.baseUrl, `/prompt/${PROJECT}`, { method: 'POST', body: { content: content + ' Include examples.' } });
  assert.ok(Number(signed.assignedNumber) > Number(row.assignedNumber));
});

test('the anonymous Qubic first task installs once, rejects the setup project and requires approval', { skip: process.platform !== 'win32' }, async t => {
  const harness = await startHarness({
    label: 'qubic-first-task', settings: { requireQueueApproval: false, requirePromptReview: false },
    serverEnvOverrides: { SIVANTS_JWT: '', SIVANTS_API_KEY: '' },
  });
  t.after(() => harness.stop());
  const install = () => request(harness.baseUrl, '/api/onboarding/install-qubic', {
    method: 'POST', body: { firstTask: true, hiddenUntilBuilt: false },
  });
  const game = await install();
  assert.ok(game.success, JSON.stringify(game));
  assert.equal((await install()).alreadyInstalled, true);
  const preview = await fetch(harness.baseUrl + '/qubic-preview');
  assert.equal(preview.status, 200);
  assert.match(await preview.text(), /<h1>Qubic<\/h1>/);
  const { token } = await request(harness.baseUrl, '/auth/tokens', { method: 'POST', body: { label: 'Qubic test', scope: 'full' } });
  const client = new Client({ name: 'codex', version: '1' });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL('/mcp-v2', harness.baseUrl), {
    requestInit: { headers: { Authorization: 'Bearer ' + token } },
  }));
  const queue = project => client.callTool({ name: 'orbit_queue_prompt', arguments: {
    guided_first_task: true, project, model: 'gpt-6.2-sol', complexity: 'low',
    content: '[Qubic] Prompt #NEXT — Restyle Qubic as Space\ncomplexity: low\naudit: false\n\nChange only the styling and title.',
  } });
  assert.equal((await queue(PROJECT)).isError, true);
  const result = await queue('qubic');
  assert.ok(!result.isError, result.content[0].text);
  const queued = JSON.parse(result.content[0].text);
  assert.equal(queued.project, 'qubic');
  assert.equal(queued.status, 'pending_approval');
  const feed = await request(harness.baseUrl, '/queue/all');
  const item = (Array.isArray(feed) ? feed : feed.items).find(row => Number(row.queueRowId ?? row.id) === queued.id);
  assert.equal(item?.metadata?.guidedFirstTask, true);
  assert.equal(item.metadata.requiresHumanReceipt, true);
});
