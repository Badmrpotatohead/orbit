import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import toml from '@iarna/toml';
import { parse } from 'acorn';
import { spawn } from '../src/managed-child-process.js';
import { MemtraceProxy } from '../src/memtrace-proxy.js';
import { resolveCodeSearchScope } from '../src/memtrace-search-scope.js';
import { queuedRuleDiscoveryArgs, buildCodexExecArgs, buildAgentCliChildEnv } from '../src/agent-cli-spawn.js';
import { composeQueuedAgentPrompt } from '../src/queued-prompt-composer.js';

test('production MCP handlers label canonical results and refuse project widening and Cortex global ids', async () => {
  const source = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
  const statements = [];
  function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'IfStatement') {
      const condition = source.slice(node.test.start, node.test.end);
      if (condition === "name === 'orbit_code_search'" ||
        condition === "effectiveProjectSlug && ['orbit_recall_decision', 'orbit_why_here', 'orbit_decision_detail'].includes(name)") {
        statements.push(source.slice(node.start, node.end));
      }
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object') walk(value);
    }
  }
  walk(parse(source, { ecmaVersion: 'latest', sourceType: 'module' }));
  assert.equal(statements.length, 2);
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
  const handler = new AsyncFunction('name', 'args', 'effectiveProjectSlug', 'config', 'memtraceProxy',
    'resolveCodeSearchScope', 'getDb', 'log', statements.join('\n'));
  let reads = 0;
  const proxy = { resolveRepoIdForProjectPath: async () => 'allowed',
    search: async args => { reads++; assert.equal(args.repo_id, 'allowed');
      return { searchedRepoId: 'allowed', indexedRevision: 'indexed-commit', likelySymbols: [] }; } };
  const call = (name, args) => handler(name, args, 'fixture', { projects: { fixture: { path: '/canonical' } } },
    proxy, resolveCodeSearchScope, () => null, () => {});
  const response = JSON.parse((await call('orbit_code_search', { query: 'app' })).content[0].text);
  assert.deepEqual(response.indexCoverage, {
    state: 'shared-canonical', repositoryPath: '/canonical', repositoryId: 'allowed',
    indexedRevision: 'indexed-commit', currentWorktreeCoverage: false,
    message: 'Shared canonical index; your branch changes come from local files. An unreported indexed revision is unknown.',
  });
  assert.equal((await call('orbit_code_search', { query: 'app', repo_id: 'other' })).isError, true);
  assert.equal((await call('orbit_code_search', { query: 'app', scope: 'workspace' })).isError, true);
  for (const name of ['orbit_recall_decision', 'orbit_why_here', 'orbit_decision_detail']) {
    assert.equal(JSON.parse((await call(name, { symbol_id: '1', decision_id: '1', project: 'other' })).content[0].text).status, 'unavailable');
  }
  assert.equal(reads, 1);
});

test('queued PTY and headless Codex suppress inherited and absent direct MCP entries with valid transport', () => {
  for (const args of [queuedRuleDiscoveryArgs('codex', '/run'),
    buildCodexExecArgs({ codexCwd: '/run', executionOnly: true })]) {
    const override = args.find(value => value.startsWith('mcp_servers.memtrace={'));
    const parsed = toml.parse(override).mcp_servers.memtrace;
    assert.equal(parsed.enabled, false);
    assert.equal(parsed.command, 'memtrace');
    assert.ok(parsed.args.includes('--attach-only'));
  }
  const settings = JSON.parse(queuedRuleDiscoveryArgs('claude', '/run')[1]);
  assert.deepEqual(settings.deniedMcpServers, [{ serverName: 'memtrace' }]);
  const env = buildAgentCliChildEnv({ mode: 'queue', env: {
    MEMTRACE_MCP_ATTACH_ONLY: '0', MEMTRACE_PRECOMMIT: 'on', AUTH_FIXTURE: 'preserved',
  } });
  assert.equal(env.MEMTRACE_MCP_ATTACH_ONLY, '1');
  assert.equal(env.MEMTRACE_PRECOMMIT, 'off');
  assert.equal(env.AUTH_FIXTURE, 'preserved');
});

test('queued prompt explicitly declares unavailable direct tools and canonical branch coverage', () => {
  const composed = composeQueuedAgentPrompt({ applyAgentPreamble: (_config, _root, text) => text,
    promptContent: 'Approved task', executionRoot: '/run', projectConfig: { path: '/canonical' } });
  assert.match(composed.payload, /Direct Memtrace MCP is unavailable/);
  assert.match(composed.payload, /Shared canonical index; your branch changes come from local files/);
  assert.match(composed.payload, /Do not start, index, reindex/);
  assert.equal(composed.payload.split('Approved task').length, 2);
});

test('two sessions share an HTTP owner, preserve revision identity, and read branch-only symbols locally', async t => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-memtrace-8130-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const canonical = join(root, 'canonical');
  const runs = [join(root, 'run-a'), join(root, 'run-b')];
  for (const path of [canonical, ...runs]) mkdirSync(path);
  writeFileSync(join(canonical, 'app.js'), 'export function canonicalSymbol() {}\n');
  writeFileSync(join(runs[0], 'app.js'), 'export function branchOnlySymbol() {}\n');
  const requests = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    requests.push(url);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(url.pathname === '/api/search' ? {
      revision: 'canonical-revision-fixture',
      results: url.searchParams.get('q').includes('branchOnlySymbol') ? [] : [{
        file_path: url.searchParams.get('q').includes('absoluteSymbol') ? join(canonical, 'app.js') : 'app.js',
        name: 'canonicalSymbol', repo_id: 'canonical-repo',
        revision: 'canonical-revision-fixture', branch: 'master',
      }],
    } : { status: 'ok', repositories: [{ repo_id: 'canonical-repo', path: canonical }] }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const clients = runs.map(cwd => {
    const client = new MemtraceProxy({ cwd, endpoint: `http://127.0.0.1:${server.address().port}`, log() {} });
    client._ready = true;
    client._reposLoaded = true;
    client._repos = [{ repo_id: 'canonical-repo', root_path: canonical }];
    return client;
  });
  t.after(async () => { for (const client of clients) await client.shutdown(); });
  const projects = { fixture: { path: canonical } };
  const scopes = await Promise.all(clients.map(memtraceProxy => resolveCodeSearchScope({
    args: {}, sessionProjectSlug: 'fixture', restrictToSessionProject: true, projects, memtraceProxy,
  })));
  const results = await Promise.all(clients.map((client, i) => client.search({
    query: 'canonicalSymbol', repo_id: scopes[i].repoIdForSearch,
  })));
  for (const result of results) {
    assert.equal(result.likelySymbols[0].file, join(canonical, 'app.js'));
    assert.deepEqual(result.likelySymbols[0].indexIdentity, {
      repositoryId: 'canonical-repo', revision: 'canonical-revision-fixture', branch: 'master',
    });
  }
  await clients[0].shutdown();
  assert.equal((await clients[1].search({ query: 'canonicalSymbol', repo_id: 'canonical-repo' })).likelySymbols.length, 1);
  assert.equal((await clients[1].search({ query: 'absoluteSymbol', repo_id: 'canonical-repo' })).likelySymbols[0].file, join(canonical, 'app.js'));
  assert.equal((await clients[1].search({ query: 'branchOnlySymbol', repo_id: 'canonical-repo' })).likelySymbols.length, 0);
  assert.match(readFileSync(join(runs[0], 'app.js'), 'utf8'), /branchOnlySymbol/);
  assert.ok(requests.filter(url => url.pathname === '/api/search').every(url => url.searchParams.get('repo_id') === 'canonical-repo'));
  for (const run of runs) assert.deepEqual(readdirSync(run), run === runs[0] ? ['app.js'] : []);
});

test('project client fails closed for other repositories and unresolved canonical membership', async () => {
  const proxy = { resolveRepoIdForProjectPath: async () => 'allowed',
    resolveRepoIdForFilePath: async path => path.startsWith('/allowed/') ? 'allowed' : 'other' };
  const context = { sessionProjectSlug: 'fixture', projects: { fixture: { path: '/allowed' } },
    memtraceProxy: proxy, restrictToSessionProject: true };
  for (const args of [{ scope: 'workspace' }, { repo_id: 'other' }, { file_path: '/other/app.js' },
    { file_path: '../other/app.js' }, { allow_default_repo: true }]) {
    assert.equal((await resolveCodeSearchScope({ ...context, args })).scopeError.error, 'project_scope_unavailable');
  }
  assert.equal((await resolveCodeSearchScope({ ...context, args: { file_path: '/allowed/app.js' } })).repoIdForSearch, 'allowed');
  assert.ok((await resolveCodeSearchScope({ ...context, memtraceProxy: {}, args: {} })).scopeError);
});

test('installed attach-only native MCP declares pending local stores without creating indexes', {
  skip: !process.env.ORBIT_TEST_MEMTRACE_NATIVE,
}, async t => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-native-memtrace-8130-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const runs = [join(root, 'run-a'), join(root, 'run-b')];
  for (const path of runs) { mkdirSync(path); mkdirSync(join(path, '.git')); }
  await Promise.all(runs.map(cwd => new Promise((resolve, reject) => {
    const child = spawn(process.env.ORBIT_TEST_MEMTRACE_NATIVE, ['mcp'], { cwd,
      env: { ...process.env, MEMTRACE_MCP_ATTACH_ONLY: '1', MEMTRACE_OWNER_ATTACH: '1' },
      stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    let stderr = '';
    t.after(() => { if (child.exitCode === null) child.kill(); });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      try {
        assert.ok(code === 0 || (code === 1 && stderr.includes('connection closed')));
        assert.match(stderr, /no workspace owner yet/);
        assert.ok(stderr.includes(`store=${join(cwd, '.memdb')} role=pending`));
        resolve();
      } catch (error) { reject(error); }
    });
    child.stdin.end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
      protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'orbit-test', version: '1' },
    } }) + '\n' + JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  })));
  for (const run of runs) assert.deepEqual(readdirSync(run), ['.git']);
});
