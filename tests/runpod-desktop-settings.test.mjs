import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const settingsSource = readFileSync(join(process.cwd(), 'src/modules/settings.js'), 'utf8');
const snippetStart = settingsSource.indexOf('let _mcpServersState =');
// #6053 — _MOBILE_BUILD_KEYS was the old end marker; it went away with the
// Mobile Builds tab, so the snippet now ends at the Integrations renderer.
const snippetEnd = settingsSource.indexOf('function _renderIntegrationsPanel', snippetStart);
assert.ok(snippetStart >= 0 && snippetEnd > snippetStart, 'RunPod desktop settings source should be extractable');

function makeHarness(server = { name: 'runpod', enabled: true, disabledTools: ['delete-tag'] }) {
  const context = {
    console,
    fetch: async () => { throw new Error('unexpected fetch'); },
    rerenderSettingsContent: () => {},
    _settingsEsc: (value) => String(value ?? '')
      .replaceAll('&', '&amp;')
      .replaceAll('"', '&quot;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;'),
    _st2Banner: () => '',
    _st2PageHeader: () => '',
    _st2SectionLabel: () => '',
    _st2Disclose: () => '',
    _st2Icon: () => '',
    _st2Row: () => '',
    _st2RowGroup: () => '',
    document: {},
  };
  const snippet = `${settingsSource.slice(snippetStart, snippetEnd)}\n` +
    `globalThis.__runpodTest = { state: _mcpServersState, load: mcpServersLoadRunpodTools, setBlocked: mcpServersSetRunpodToolBlocked, panel: _mcpRunpodToolsPanelHtml, unavailable: _mcpRunpodUnavailableHtml };`;
  vm.runInNewContext(snippet, context);
  context.__runpodTest.state.servers = [structuredClone(server)];
  return context;
}

function response(status, data, revision = '') {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => structuredClone(data),
    headers: { get: (name) => name.toLowerCase() === 'x-orbit-config-revision' ? revision : null },
  };
}

test('desktop toggle sends only exact disabledTools and the server-issued revision, then refreshes', async () => {
  const exactName = 'custom.Tool/Ω';
  const context = makeHarness();
  const calls = [];
  context.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.endsWith('/tools')) {
      return response(200, [{ name: exactName, description: 'Exact tool.', disabled: calls.length > 1, risk: 'unknown' }], calls.length > 1 ? 'revision-two' : 'revision-one');
    }
    return response(200, { disabledTools: ['delete-tag', exactName], revision: 'revision-two' }, 'revision-two');
  };

  await context.__runpodTest.load();
  await context.__runpodTest.setBlocked(exactName, true);

  const putCalls = calls.filter((call) => call.options.method === 'PUT');
  assert.equal(putCalls.length, 1);
  const body = JSON.parse(putCalls[0].options.body);
  assert.deepEqual(Object.keys(body).sort(), ['disabledTools', 'revision']);
  assert.equal(body.revision, 'revision-one');
  assert.equal(body.disabledTools[1], exactName);
  assert.equal(calls.filter((call) => call.url.endsWith('/tools')).length, 2);
  assert.equal(context.__runpodTest.state.runpod.tools[0].name, exactName);
  assert.equal(context.__runpodTest.state.runpod.tools[0].disabled, true);
});

test('revision conflict refreshes once, explains the rejected save, and never retries PUT', async () => {
  const context = makeHarness();
  let putCount = 0;
  let getCount = 0;
  context.fetch = async (url, options = {}) => {
    if (options.method === 'PUT') {
      putCount += 1;
      return response(409, { error: 'revision_conflict', message: 'RunPod tool policy changed. Refresh before saving.' });
    }
    getCount += 1;
    return response(200, [{ name: 'delete-tag', description: 'Delete tag.', disabled: true, risk: 'destructive' }], `revision-${getCount}`);
  };

  await context.__runpodTest.load();
  await context.__runpodTest.setBlocked('delete-tag', false);

  assert.equal(putCount, 1);
  assert.equal(getCount, 2);
  assert.match(context.__runpodTest.state.runpod.notice.text, /Your change was not saved/);
  assert.equal(context.__runpodTest.state.runpod.tools[0].disabled, true);
});

test('503 keeps configured policy names visible with Retry', async () => {
  const exactNames = ['delete-network-volume', 'legacy.Exact/Ω'];
  const context = makeHarness({ name: 'RunPod', enabled: true, disabledTools: exactNames });
  context.fetch = async () => response(503, { error: 'runpod_mcp_unavailable', message: 'upstream unavailable' });

  await context.__runpodTest.load();
  const html = context.__runpodTest.unavailable(context.__runpodTest.state.servers[0]);

  assert.match(html, /RunPod tools could not be refreshed/);
  assert.match(html, /Orbit is still blocking 2 configured tool names/);
  assert.match(html, /delete-network-volume/);
  assert.match(html, /legacy\.Exact\/Ω/);
  assert.match(html, />Retry</);
});

test('server-off state is read-only and preserves configured blocked names', async () => {
  const configured = ['delete-tag', 'delete-template'];
  const context = makeHarness({ name: 'runpod', enabled: false, disabledTools: configured });
  context.__runpodTest.state.runpod.tools = [{ name: 'delete-tag', description: 'Delete tag.', disabled: true, risk: 'destructive' }];
  context.__runpodTest.state.runpod.revision = 'revision-one';
  let fetchCount = 0;
  context.fetch = async () => { fetchCount += 1; throw new Error('should not fetch'); };

  await context.__runpodTest.setBlocked('delete-tag', false);
  const html = context.__runpodTest.panel(context.__runpodTest.state.servers[0]);

  assert.equal(fetchCount, 0);
  assert.deepEqual(Array.from(context.__runpodTest.state.servers[0].disabledTools), configured);
  assert.match(html, /RunPod is off, so none of these tools are available/);
  assert.match(html, /Per-tool selections are preserved/);
  assert.match(html, /disabled[^>]*aria-label="Block Delete tag tool"/);
});

test('six live default-denied tools render as Blocked with destructive server badges', async () => {
  const names = [
    'delete-endpoint',
    'purge-endpoint-queue',
    'delete-template',
    'delete-network-volume',
    'delete-container-registry-auth',
    'delete-tag',
  ];
  const context = makeHarness({ name: 'runpod', enabled: true, disabledTools: names });
  context.fetch = async () => response(200, names.map((name) => ({ name, description: '', disabled: true, risk: 'destructive' })), 'default-revision');

  await context.__runpodTest.load();
  const html = context.__runpodTest.panel(context.__runpodTest.state.servers[0]);

  assert.equal((html.match(/>Blocked</g) || []).length, 6);
  assert.equal((html.match(/data-runpod-risk="destructive"/g) || []).length, 6);
  for (const name of names) assert.match(html, new RegExp(name));
});
