// Runs only against a generated SQLite/config fixture. Never starts Orbit.
// Usage: node scripts/run-electron-node-script.mjs scripts/qa/qa-server-responsiveness-7135.mjs
import assert from 'node:assert/strict';
import { execFileSync } from '../../src/managed-child-process.js';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createServer } from 'node:http';
import { monitorEventLoopDelay } from 'node:perf_hooks';

const root = process.cwd();
const scratch = join(root, '.orbit', 'tmp');
mkdirSync(scratch, { recursive: true });
const fixture = mkdtempSync(join(scratch, 'responsiveness-7135-'));
process.env.ORBIT_CONFIG_DIR = fixture;
const configData = { projects: Object.fromEntries(Array.from({ length: 35 }, (_, i) => [`fixture-${i}`, {
  path: fixture, notes: 'representative configuration '.repeat(1500),
}])), settings: {} };
writeFileSync(join(fixture, 'config.json'), JSON.stringify(configData));
const queue = await import('../../src/queue.js');
const config = await import('../../src/config.js');
const approval = await import('../../src/dispatch-approval-authority.js');
const { createMachinePressureMonitor } = await import('../../src/machine-pressure-monitor.js');
await queue.initQueue();
const db = queue.getDb();
const insert = db.prepare("INSERT INTO prompts(project,content,status,prompt_number,metadata) VALUES ('fixture-0','fixture','running',?,'{}')");
const ids = [];
db.transaction(() => { for (let i = 0; i < 500; i++) ids.push(Number(insert.run(String(i + 1)).lastInsertRowid)); })();
config.loadConfig();

// Exercise the actual pre-change functions against the same fixture/approval
// implementation. Pin the baseline commit so this stays repeatable after merge.
const baselineCommit = '6323bb2b9820dc2b8b1f589284ed317973fb0e80';
const baselineSource = execFileSync('git', ['show', `${baselineCommit}:src/queue.js`], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, windowsHide: true });
const names = ['_quoteSqlIdentifier','ensurePromptArchiveSchema','_promptHistoryColumnList','_projectDispatchPolicy','_decorateDispatchEligibility','getById'];
const bodies = names.map(name => {
  const match = baselineSource.match(new RegExp(`(?:export )?function ${name}\\([^]*?\\n}`));
  if (!match) throw new Error(`baseline function missing: ${name}`);
  return match[0].replace(/^export /, '');
});
const baselineRead = new Function('getDb','loadConfig','readProjectDispatchPolicy','resolveDispatchApproval','buildDispatchApprovalProjection','DISPATCH_WITHOUT_HUMAN_APPROVAL_SETTING','log', `${bodies.join('\n')}\nreturn getById;`)(
  queue.getDb, config.loadConfig, approval.readProjectDispatchPolicy, approval.resolveDispatchApproval,
  approval.buildDispatchApprovalProjection, approval.DISPATCH_WITHOUT_HUMAN_APPROVAL_SETTING, () => {},
);
const newRead = id => queue.getById(id, { decorateDispatch: false });
for (const id of ids) {
  const before = baselineRead(id); const after = newRead(id);
  for (const key of ['id','project','status','log_path','launch_attempt_id']) assert.equal(after[key], before[key]);
  assert.deepEqual(after.metadata, before.metadata);
}
const measureReads = reader => {
  const hits = config.getConfigCacheDiagnostics().cacheHits;
  const started = performance.now();
  for (let i = 0; i < 1000; i++) reader(ids[i % ids.length]);
  return { reads: 1000, elapsedMs: performance.now() - started, configCopies: config.getConfigCacheDiagnostics().cacheHits - hits };
};
const before = measureReads(baselineRead);
const after = measureReads(newRead);
assert.equal(after.configCopies, 0);
assert.ok(after.elapsedMs < before.elapsedMs, 'point reads must improve over the original implementation');

const monitor = createMachinePressureMonitor();
const loop = monitorEventLoopDelay({ resolution: 10 });
const latencies = [];
let reads = 0;
const server = createServer((_req, res) => {
  for (let i = 0; i < 50; i++) { newRead(ids[(reads++) % ids.length]); }
  res.end('ok');
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${server.address().port}/`;
const soakMs = Math.max(1000, Number(process.env.ORBIT_PERF_SOAK_MS) || 60_000);
const started = performance.now();
const memoryBefore = process.memoryUsage();
loop.enable(); monitor.start();
try {
  while (performance.now() - started < soakMs) {
    const requestStarted = performance.now();
    const response = await fetch(url);
    assert.equal(await response.text(), 'ok');
    latencies.push(performance.now() - requestStarted);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
} finally { monitor.stop(); loop.disable(); await new Promise(resolve => server.close(resolve)); }
latencies.sort((a,b) => a-b);
const report = {
  baselineCommit, fixtureProjects: 35, fixtureRows: ids.length, configBytes: Buffer.byteLength(JSON.stringify(configData)), before, after,
  soak: { durationMs: performance.now() - started, requests: latencies.length, reads,
    requestP95Ms: latencies[Math.floor(latencies.length * .95)], requestMaxMs: latencies.at(-1),
    eventLoopP95Ms: loop.percentile(95) / 1e6, eventLoopMaxMs: loop.max / 1e6,
    memoryBefore, memoryAfter: process.memoryUsage(), probeHealth: monitor.getSnapshot().probeHealth },
};
const output = resolve(scratch, 'qa-server-responsiveness-7135.json');
writeFileSync(output, JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
assert.ok(report.soak.requestP95Ms < 200, 'foreground request p95 must remain below 200ms');
assert.ok(report.soak.eventLoopP95Ms < 50, 'event-loop p95 must remain below 50ms');
