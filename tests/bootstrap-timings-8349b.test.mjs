import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';

const scratch = resolve('.orbit/tmp');
mkdirSync(scratch, { recursive: true });
const root = mkdtempSync(join(scratch, 'bootstrap-timings-8349b-'));
process.env.ORBIT_CONFIG_DIR = root;
const project = join(root, 'project');
mkdirSync(project);
const server = createServer(async (req, res) => {
  let text = ''; for await (const part of req) text += part;
  const request = text ? JSON.parse(text) : {};
  const result = request.method === 'initialize' ? { serverInfo: { name: 'timing-fixture', version: '1' } }
    : { tools: ['orbit_code_search', 'orbit_findings_add', 'orbit_findings_search', 'orbit_findings_mark'].map(name => ({ name })) };
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
writeFileSync(join(root, 'config.json'), JSON.stringify({ projectsRoot: root, port,
  projects: { orbit: { path: project, settings: {} } }, settings: {} }));
const queue = await import('../src/queue.js');
await queue.initQueue();
const { createOrbitSessionBootstrap } = await import('../src/orbit-session-bootstrap.js');
const { orbitSessionBootstrap } = await import('../src/orbit-session-bootstrap-runtime.js');
const { resetScanExecutorForTests } = await import('../src/scan-executor.js');

test.after(async () => {
  await resetScanExecutorForTests();
  queue.getDb().close();
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
  assert.ok(root.startsWith(scratch));
  rmSync(root, { recursive: true, force: true });
});

test('one redacted duration line survives coalesced writer failures for every provider', async () => {
  for (const provider of ['claude', 'codex', 'antigravity', 'commandcode']) {
    const lines = [];
    let calls = 0;
    const writer = async () => { calls++; throw new Error('secret-must-not-enter-timing-log'); };
    const bootstrap = createOrbitSessionBootstrap({ loadConfig: () => ({ projects: { fixture: { path: project } } }),
      resolveCredential: async () => 'secret-must-not-enter-timing-log',
      claudeWriter: writer, codexWriter: writer, antigravityWriter: writer, commandCodeWriter: writer,
      selfReferentialDelegates: {}, logger: line => lines.push(line) });
    const first = bootstrap.ensure({ projectSlug: 'fixture', provider });
    assert.equal(bootstrap.ensure({ projectSlug: 'fixture', provider }), first);
    assert.equal((await first).ok, false);
    assert.equal(calls, 1);
    const records = lines.filter(line => line.startsWith('[orbit-mcp-bootstrap-timing]'));
    assert.equal(records.length, 1);
    assert.equal(records[0].includes('secret-must-not-enter-timing-log'), false);
    const timings = JSON.parse(records[0].split(' ms=')[1]);
    assert.ok(timings.writer >= 0);
    assert.ok(timings.total >= timings.writer);
    assert.equal(timings._readTomlObject, null, 'unexecuted pieces are explicit, not fabricated zero durations');
  }
});

test('actual worker file-write timings reach the owner log; a warm no-op reports skipped writes', async () => {
  for (const first of [true, false]) {
    const result = await orbitSessionBootstrap.ensure({ projectSlug: 'orbit', provider: 'codex' });
    assert.equal(result.ok, true);
    const line = readFileSync(join(root, 'orbit.log'), 'utf8').split(/\r?\n/)
      .filter(line => line.includes('[orbit-mcp-bootstrap-timing]')).at(-1);
    const timings = JSON.parse(line.split(' ms=')[1]);
    assert.ok(timings.workerRoundTrip >= 0);
    assert.ok(timings.healthCheck >= 0);
    assert.ok(timings._readTomlObject >= 0);
    assert.equal(timings.ensureCodexRemoteToken, null);
    if (first) {
      assert.ok(timings._writeTomlAtomic >= 0);
      assert.ok(timings._writeJsonAtomic >= 0);
    } else {
      assert.equal(timings._writeTomlAtomic, null);
      assert.equal(timings._writeJsonAtomic, null);
    }
    assert.equal(Object.hasOwn(result, 'bootstrapTimings'), false);
  }
});
