import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git } from './helpers/git.mjs';

import {
  CODEX_CAPTURE_PRIORITY_WARNING,
  applyAnthropicRoutingToEnv,
  applyCodexRoutingToSpawn,
  normalizeOptimizationProxy,
  resolveAnthropicRouting,
  resolveCodexRouting,
  resolveDeepseekRouting,
} from '../src/ai-routing.js';
import { providerFetchFailureMessage, PROVIDERS, runApiExecutor } from '../src/api-executor.js';
import { buildCodexExecArgs } from '../src/agent-cli-spawn.js';

const ENABLED_PROXY = {
  enabled: true,
  anthropicBaseUrl: 'http://127.0.0.1:4100/anthropic',
  openaiBaseUrl: 'http://localhost:4200/v1',
};

test('optimization proxy accepts only explicit loopback HTTP(S) base URLs', () => {
  assert.deepEqual(normalizeOptimizationProxy(ENABLED_PROXY), ENABLED_PROXY);
  assert.equal(
    normalizeOptimizationProxy({
      enabled: true,
      anthropicBaseUrl: 'http://[::1]:4100',
      openaiBaseUrl: null,
    }).anthropicBaseUrl,
    'http://[::1]:4100',
  );
  assert.equal(
    normalizeOptimizationProxy({
      enabled: true,
      anthropicBaseUrl: 'https://localhost:4443',
      openaiBaseUrl: null,
    }).anthropicBaseUrl,
    'https://localhost:4443',
  );
  assert.throws(() => normalizeOptimizationProxy('enabled'), /must be an object/i);
  assert.throws(() => normalizeOptimizationProxy({ enabled: 'true' }), /must be true or false/i);

  for (const url of [
    'http://192.168.1.8:4100',
    'https://proxy.example.com',
    'http://127.0.0.2:4100',
    'file:///tmp/proxy',
    'http://user:pass@localhost:4100',
  ]) {
    assert.throws(
      () => normalizeOptimizationProxy({ enabled: true, anthropicBaseUrl: url }),
      /must use|must not contain/i,
      url,
    );
  }
});

test('disabled routing preserves inherited environment exactly and provider defaults byte-for-byte', () => {
  const anthropicEnv = { ANTHROPIC_BASE_URL: ' http://localhost:5100/custom-path ', KEEP: 'yes' };
  const anthropic = resolveAnthropicRouting({
    optimizationProxy: { enabled: false, anthropicBaseUrl: null, openaiBaseUrl: null },
    inheritedEnv: anthropicEnv,
  });
  assert.deepEqual(anthropic, {
    baseUrl: anthropicEnv.ANTHROPIC_BASE_URL,
    source: 'inherited_environment',
    warning: null,
  });
  assert.deepEqual(applyAnthropicRoutingToEnv(anthropicEnv, anthropic), anthropicEnv);

  const codexEnv = { OPENAI_BASE_URL: 'http://localhost:5200/v1', KEEP: 'yes' };
  const codex = resolveCodexRouting({
    optimizationProxy: { enabled: false },
    inheritedEnv: codexEnv,
  });
  const codexSpawn = applyCodexRoutingToSpawn({ args: ['exec'], inheritedEnv: codexEnv, routing: codex });
  assert.deepEqual(codexSpawn, { args: ['exec'], env: codexEnv });

  assert.deepEqual(
    resolveDeepseekRouting({
      optimizationProxy: { enabled: false },
      providerDefault: PROVIDERS.deepseek.baseUrl,
    }),
    { baseUrl: 'https://api.deepseek.com', source: 'provider_default' },
  );
});

test('optimization settings outrank provider overrides and inherited environment per protocol family', () => {
  assert.equal(resolveAnthropicRouting({
    optimizationProxy: ENABLED_PROXY,
    providerOverride: 'https://provider-override.example',
    inheritedEnv: { ANTHROPIC_BASE_URL: 'https://inherited.example' },
    providerDefault: 'https://api.anthropic.com',
  }).baseUrl, ENABLED_PROXY.anthropicBaseUrl);

  assert.equal(resolveCodexRouting({
    optimizationProxy: ENABLED_PROXY,
    providerOverride: 'https://provider-override.example/v1',
    inheritedEnv: { OPENAI_BASE_URL: 'https://inherited.example/v1' },
    providerDefault: 'https://api.openai.com/v1',
  }).baseUrl, ENABLED_PROXY.openaiBaseUrl);

  assert.equal(resolveDeepseekRouting({
    optimizationProxy: ENABLED_PROXY,
    providerOverride: 'https://provider-override.example/v1',
    providerDefault: PROVIDERS.deepseek.baseUrl,
  }).baseUrl, ENABLED_PROXY.openaiBaseUrl);
});

test('Codex capture wins visibly without chaining or simultaneous environment and CLI overrides', () => {
  const inheritedEnv = {
    OPENAI_BASE_URL: 'http://localhost:4300/inherited',
    OPENAI_API_KEY: 'fixture-openai-key',
  };
  const routing = resolveCodexRouting({
    captureProxy: {
      applied: true,
      proxyBaseUrl: 'http://localhost:4854/capture/v1',
      upstreamBaseUrl: 'https://api.openai.com/v1',
    },
    optimizationProxy: ENABLED_PROXY,
    inheritedEnv,
  });
  assert.deepEqual(routing, {
    baseUrl: 'http://localhost:4854/capture/v1',
    source: 'capture_proxy',
    warning: CODEX_CAPTURE_PRIORITY_WARNING,
  });

  const baseArgs = buildCodexExecArgs({ codexCwd: 'C:\\project', prompt: 'hello' });
  const spawn = applyCodexRoutingToSpawn({ args: baseArgs.slice(0, -1), inheritedEnv, routing });
  spawn.args.push(baseArgs.at(-1));
  const args = spawn.args;
  assert.equal(args.filter(arg => String(arg).startsWith('openai_base_url=')).length, 1);
  assert.equal(args.at(-1), 'hello');
  assert.equal(spawn.env.OPENAI_BASE_URL, undefined);
  assert.equal(spawn.env.OPENAI_API_KEY, inheritedEnv.OPENAI_API_KEY);
  assert.doesNotMatch(args.join(' '), /4300|4200/);
});

test('HTTPS certificate failures stay fail-closed and name certificate validation', () => {
  const tlsSettingBefore = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  const message = providerFetchFailureMessage(Object.assign(new Error('fetch failed'), {
    cause: Object.assign(new Error('self-signed certificate'), { code: 'DEPTH_ZERO_SELF_SIGNED_CERT' }),
  }));
  assert.match(message, /TLS certificate validation failed/i);
  assert.equal(process.env.NODE_TLS_REJECT_UNAUTHORIZED, tlsSettingBefore);
});

test('Settings uses the required user-facing proxy and Codex priority copy', async () => {
  const [dashboard, settings] = await Promise.all([
    readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8'),
    readFile(new URL('../src/modules/settings.js', import.meta.url), 'utf8'),
  ]);
  assert.doesNotMatch(dashboard, /\$\{_optimizationProxySettingsSection\(\)\}/);
  assert.match(settings, /function renderDeveloperSettings\(\)[\s\S]*\$\{_optimizationProxySettingsSection\(\)\}/);
  assert.match(settings, /Local AI optimization proxy/);
  assert.match(settings, /Route supported AI requests through a proxy running on this computer\./);
  assert.match(settings, /Request capture takes priority for Codex/);
  assert.match(settings, /Codex cannot use both proxies at the same time with the current setup\. Other supported AI requests can still use the optimization proxy\./);
});

test('real local proxy receives routed Claude, Codex, and DeepSeek requests with auth intact', async () => {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    requests.push({ url: req.url, headers: req.headers, body });
    if (req.url === '/mcp-local') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        result: {
          tools: [{
            name: 'orbit_status',
            description: 'status',
            inputSchema: { type: 'object', properties: {} },
          }],
        },
      }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\ndata: [DONE]\n\n');
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  const origin = `http://127.0.0.1:${address.port}`;
  const optimizationProxy = {
    enabled: true,
    anthropicBaseUrl: `${origin}/anthropic`,
    openaiBaseUrl: `${origin}/v1`,
  };
  const projectRoot = await mkdtemp(join(tmpdir(), 'orbit-ai-routing-'));
  const previousOrbitPort = process.env.ORBIT_PORT;
  try {
    await writeFile(join(projectRoot, 'README.md'), 'fixture\n', 'utf8');
    git(projectRoot, ['init']);
    git(projectRoot, ['add', 'README.md']);
    git(projectRoot, ['-c', 'user.name=Orbit Test', '-c', 'user.email=orbit-test@example.invalid', 'commit', '-m', 'fixture']);

    const anthropicKey = 'fixture-anthropic-key';
    const anthropicRouting = resolveAnthropicRouting({ optimizationProxy, inheritedEnv: {} });
    const anthropicEnv = applyAnthropicRoutingToEnv({ ANTHROPIC_API_KEY: anthropicKey }, anthropicRouting);
    await fetch(`${anthropicEnv.ANTHROPIC_BASE_URL}/messages`, {
      method: 'POST',
      headers: { 'x-api-key': anthropicEnv.ANTHROPIC_API_KEY },
      body: '{}',
    });

    const openaiKey = 'fixture-openai-key';
    const codexRouting = resolveCodexRouting({ optimizationProxy, inheritedEnv: {} });
    const codexSpawn = applyCodexRoutingToSpawn({
      inheritedEnv: { OPENAI_API_KEY: openaiKey },
      routing: codexRouting,
    });
    await fetch(`${codexRouting.baseUrl}/responses`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${codexSpawn.env.OPENAI_API_KEY}` },
      body: '{}',
    });

    process.env.ORBIT_PORT = String(address.port);
    const deepseekKey = 'fixture-deepseek-key';
    const deepseekRouting = resolveDeepseekRouting({
      optimizationProxy,
      providerDefault: PROVIDERS.deepseek.baseUrl,
    });
    const facts = await runApiExecutor({
      baseUrl: deepseekRouting.baseUrl,
      directBaseUrl: PROVIDERS.deepseek.baseUrl,
      routing: deepseekRouting,
      fullPath: PROVIDERS.deepseek.path,
      model: 'deepseek-chat',
      apiKey: deepseekKey,
      prompt: 'Reply without tools.',
      projectRoot,
      projectSlug: 'fixture',
      complexity: 'low',
    });
    assert.equal(facts.exitCode, 0);
    assert.deepEqual(facts.aiRouting, { route: 'optimization_proxy', fallbackUsed: false });

    const anthropicRequest = requests.find(request => request.url === '/anthropic/messages');
    const codexRequest = requests.find(request => request.url === '/v1/responses');
    const deepseekRequest = requests.find(request => request.url === '/v1/chat/completions');
    assert.equal(anthropicRequest?.headers['x-api-key'], anthropicKey);
    assert.equal(codexRequest?.headers.authorization, `Bearer ${openaiKey}`);
    assert.equal(deepseekRequest?.headers.authorization, `Bearer ${deepseekKey}`);
  } finally {
    if (previousOrbitPort === undefined) delete process.env.ORBIT_PORT;
    else process.env.ORBIT_PORT = previousOrbitPort;
    await rm(projectRoot, { recursive: true, force: true });
    await new Promise(resolve => server.close(resolve));
  }
});
