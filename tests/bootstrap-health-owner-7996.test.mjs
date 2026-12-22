import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { Worker } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';

const root = mkdtempSync(join(tmpdir(), 'orbit-bootstrap-owner-7996-'));
process.env.ORBIT_CONFIG_DIR = root;
const project = join(root, 'project'); mkdirSync(project);
const server = createServer(async (req, res) => {
  let text = ''; for await (const part of req) text += part;
  const request = text ? JSON.parse(text) : {};
  const result = request.method === 'initialize' ? { serverInfo: { name: 'fixture', version: '1' } }
    : { tools: ['orbit_code_search', 'orbit_findings_add', 'orbit_findings_search', 'orbit_findings_mark'].map(name => ({ name })) };
  res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const port = server.address().port;
writeFileSync(join(root, 'config.json'), JSON.stringify({ projectsRoot: root, port, projects: { orbit: { path: project, settings: {} } }, settings: {} }));
const queue = await import('../src/queue.js'); await queue.initQueue();
const { recordCodexMcpOutcome } = await import('../src/codex-mcp-health.js');
const { resetScanExecutorForTests } = await import('../src/scan-executor.js');
const { orbitSessionBootstrap } = await import('../src/orbit-session-bootstrap-runtime.js');
const snapshots = () => { try { return readdirSync(join(root, 'backups')).filter(name => name.startsWith('pre-migration-')).length; } catch { return 0; } };
test.after(async () => { await resetScanExecutorForTests(); queue.getDb().close();
  server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); rmSync(root, { recursive: true, force: true }); });

test('cold baseline worker health projection initializes and snapshots queue; candidate uses existing owner', async () => {
  const before = snapshots();
  const started = performance.now();
  const baseline = await new Promise((resolve, reject) => {
    const worker = new Worker(`const { parentPort, workerData } = require('node:worker_threads');
      (async () => { const { syncCodexMcpConfig } = await import(workerData.module);
        const result = await syncCodexMcpConfig(workerData.options);
        parentPort.postMessage({ok: result.connection.ok}); })().catch(error => { parentPort.postMessage({error:error.message}); });`,
    { eval: true, execArgv: [], workerData: { module: new URL('../src/codex-config.js', import.meta.url).href,
      options: { codexDir: join(project, '.codex'), projectSlug: 'orbit', orbitPort: port, selfReferentialReadOnly: true } } });
    worker.once('message', async result => { await worker.terminate(); result.error ? reject(new Error(result.error)) : resolve(result); });
    worker.once('error', reject);
  });
  const baselineMs = performance.now() - started;
  assert.equal(baseline.ok, true);
  assert.equal(snapshots(), before + 1, 'the original direct health writer performs a second queue initialization in its fresh worker');
  await recordCodexMcpOutcome({ ok: false, reason: 'fixture failed check', projectSlug: 'orbit', configPath: join(project, '.codex', 'config.toml') });
  const incident = queue.getDb().prepare("SELECT * FROM autonomy_stall_incidents WHERE condition_id = 'codex-orbit-mcp' AND cleared_at IS NULL").get();
  assert.ok(incident);
  await resetScanExecutorForTests();
  const candidateStarted = performance.now();
  const result = await orbitSessionBootstrap.ensure({ projectSlug: 'orbit', provider: 'codex' });
  const candidateMs = performance.now() - candidateStarted;
  assert.equal(result.ok, true); assert.equal(snapshots(), before + 1);
  assert.ok(queue.getDb().prepare('SELECT cleared_at FROM autonomy_stall_incidents WHERE id = ?').get(incident.id).cleared_at,
    'existing server owner still clears the actual successful MCP health incident');
  console.log(JSON.stringify({ baselineColdBootstrapMs: Number(baselineMs.toFixed(3)), candidateColdBootstrapMs: Number(candidateMs.toFixed(3)),
    redundantWorkerInitializations: 1, candidateWorkerInitializations: 0, database: 'disposable fixture, not production scale' }));
});
