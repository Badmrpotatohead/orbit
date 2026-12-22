import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import express from 'express';
import { registerPromptNumberReservationRoute } from '../src/prompt-number-reservation-route.js';
import { npmCliPath } from '../scripts/npm-cli-path.mjs';
import { execFileSync } from '../src/managed-child-process.js';
import { retryPrimaryBusy, withPrimaryBusyResponse, primaryBusyError } from '../src/prompt-number-busy.js';

const root = join(process.cwd(), '.orbit', 'tmp', `numbering-8545-${randomUUID()}`);
mkdirSync(root, { recursive: true });
writeFileSync(join(root, 'COMPLETION_LOG.md'), '# Completion Log\n');
const physicalRoot = join(root, 'physical');
mkdirSync(physicalRoot);
writeFileSync(join(physicalRoot, 'COMPLETION_LOG.md'), '# Completion Log\n\n## PROMPT #500 — fixture history\n');
execFileSync('git', ['init', physicalRoot], { encoding: 'utf8', windowsHide: true });
execFileSync('git', ['init', root], { encoding: 'utf8', windowsHide: true });
writeFileSync(join(root, 'config.json'), JSON.stringify({ projectsRoot: root, projects: {
  physical: { path: physicalRoot }, fast: { path: root }, bootstrap: { path: root }, cached: { path: root }, remote: { path: root },
} }));
process.env.ORBIT_CONFIG_DIR = root;
const queue = await import('../src/queue.js');
const { assignPromptNumberWithDb, markPromptNumberAssignmentOrphanedWithDb } = await import('../src/prompt-number-block-leases.js');
const { execCommandInWorker, gitExecutorDiagnostics, runGitInWorker } = await import('../src/git-executor.js');
const { primaryNpmClaim } = await import('../scripts/prompt-number-claim.mjs');
const PRIMARY = '11111111-1111-4111-8111-111111111111';
const REMOTE = '22222222-2222-4222-8222-222222222222';
await queue.initQueue();
const db = queue.getDb();
const configure = inspect => queue.configurePromptNumberAssignments({ localNodeId: PRIMARY,
  authorityNodeId: PRIMARY, authorityReady: true, inspectAuthorityEvidence: inspect });
const issue = (project, requestKey) => queue.issuePromptNumberAssignment({ project, requestKey,
  sourceNodeId: PRIMARY, authorityNodeId: PRIMARY, requesterFloor: 1 });
const seed = project => assignPromptNumberWithDb(db, { project, sourceNodeId: PRIMARY,
  authorityNodeId: PRIMARY, requestKey: `seed:${project}`, minimumNumber: 100 });
test.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });

test('initialized ledger returns under 1s while Git executor holds fake 60s tasks', async () => {
  seed('fast');
  let release;
  const held = new Promise(resolve => { release = resolve; });
  configure(async () => { await held; return { ok: true, repo: { gitNums: [], logNums: [] } }; });
  const refresh = queue.refreshPromptNumberAuthorityEvidence('fast');
  const gate = join(root, 'release-git');
  const jobs = Array.from({ length: gitExecutorDiagnostics().poolSize }, (_, index) => {
    const ready = join(root, `git-ready-${index}`);
    return execCommandInWorker(process.execPath, ['-e', `const fs=require('node:fs');fs.writeFileSync(${JSON.stringify(ready)},'ready');const t=setInterval(()=>{if(fs.existsSync(${JSON.stringify(gate)})){clearInterval(t);clearTimeout(max)}},10);const max=setTimeout(()=>{clearInterval(t)},60000);`],
      { cwd: root, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, timeout: 65_000, label: `held-git-${index}` });
  });
  try {
    for (let spin = 0; spin < 1000 && !jobs.every((_, index) => existsSync(join(root, `git-ready-${index}`))); spin++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(jobs.every((_, index) => existsSync(join(root, `git-ready-${index}`))));
  const started = performance.now();
  const result = await issue('fast', 'aborted-client');
  const elapsed = performance.now() - started;
  assert.ok(elapsed < 1000, `reservation took ${elapsed}ms`);
  console.log(`initialized ledger reservation elapsed_ms=${elapsed.toFixed(2)}`);
  assert.equal(result.canonicalNumber, 101);
  configure(null);
  const bootstrapped = await issue('physical', 'bootstrap-outside-git-pool');
  assert.equal(bootstrapped.canonicalNumber, 501);
  assert.ok(!existsSync(gate), 'bootstrap completed before the shared Git executor was released');
  } finally { writeFileSync(gate, 'release'); release(); await Promise.all(jobs); await refresh; }
});

test('aborted-client retry after orphan reconciliation keeps its key and number', async () => {
  const first = await issue('fast', 'aborted-client');
  markPromptNumberAssignmentOrphanedWithDb(db, { assignmentId: first.assignmentId, reason: 'client aborted' });
  const retry = await issue('fast', 'aborted-client');
  assert.equal(retry.canonicalNumber, first.canonicalNumber);
  assert.equal(retry.assignmentId, first.assignmentId);
  assert.equal(retry.requestKey, 'aborted-client');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM prompt_number_assignments WHERE project='fast'").get().n, 2);
});

test('cached repository evidence excludes the next number and source exclusions survive', async () => {
  seed('cached');
  configure(async () => ({ ok: true, repo: { gitNums: [101], logNums: [] } }));
  await queue.refreshPromptNumberAuthorityEvidence('cached');
  const result = await queue.issuePromptNumberAssignment({ project: 'cached', requestKey: 'cached',
    sourceNodeId: PRIMARY, authorityNodeId: PRIMARY, requesterFloor: 1, sourceTakenLabels: ['102'] });
  assert.equal(result.canonicalNumber, 103);
});

test('first bootstrap awaits evidence once and issues correctly', async () => {
  let scans = 0;
  configure(async ({ refreshRemoteRefs }) => {
    scans++; assert.equal(refreshRemoteRefs, true);
    return { ok: true, repo: { gitNums: [200], logNums: [] } };
  });
  const result = await issue('bootstrap', 'first');
  assert.equal(result.canonicalNumber, 201);
  assert.equal(scans, 1);
});

test('busy response retries the same operation/key; exhaustion identifies primary busy', async () => {
  let elapsed = 0; const keys = []; const delays = [];
  const options = { now: () => elapsed, sleep: async ms => { elapsed += ms; delays.push(ms); } };
  const key = 'stable-key';
  const result = await retryPrimaryBusy(async () => {
    keys.push(key); if (keys.length < 4) throw primaryBusyError(); return 301;
  }, options);
  assert.equal(result, 301);
  assert.deepEqual(delays, [2000, 5000, 10000]);
  assert.equal(new Set(keys).size, 1);
  await assert.rejects(retryPrimaryBusy(async () => { throw primaryBusyError(); }, options), /Primary busy/);
  await assert.rejects(withPrimaryBusyResponse(() => new Promise(() => {}), 5), { code: 'PROMPT_NUMBER_PRIMARY_BUSY' });
});

test('remote queue requester retries with one generated request key', async () => {
  let attempts = 0; const keys = [];
  queue.configurePromptNumberAssignments({ localNodeId: REMOTE, authorityNodeId: PRIMARY, authorityReady: true,
    requestAssignment: async input => {
      keys.push(input.requestKey); if (++attempts === 1) throw primaryBusyError();
      return assignPromptNumberWithDb(db, { project: 'remote', sourceNodeId: REMOTE,
        authorityNodeId: PRIMARY, requestKey: input.requestKey, minimumNumber: 400 });
    } });
  const result = await queue.waitForPromptNumberBlockForAllocation('remote');
  assert.equal(result.canonicalNumber, 400);
  assert.equal(keys.length, 2); assert.ok(keys[0]); assert.equal(keys[0], keys[1]);
});

test('primaryNpmClaim resolves npm absolutely with an empty inherited PATH', () => {
  const fakeNpm = join(root, 'npm-cli.cjs');
  writeFileSync(fakeNpm, `require('node:child_process').execFileSync('node',['--version']);process.stdout.write(JSON.stringify(process.argv.slice(2)))`);
  const nodePath = execFileSync('node', ['-p', 'process.execPath'], { encoding: 'utf8', windowsHide: true }).trim();
  const result = primaryNpmClaim({ project: 'orbit', requestKey: 'npm-without-path', nodePath, npmPath: fakeNpm,
    env: { ...process.env, PATH: '' }, exec: execFileSync });
  assert.deepEqual(JSON.parse(result), ['run', 'git:claim', '--', '--project', 'orbit', '--request-key', 'npm-without-path']);
});


test('HTTP client abort after persistence returns the same reservation on retry', async () => {
  configure(async () => ({ ok: true, repo: { gitNums: [], logNums: [] } }));
  let persisted, release;
  const written = new Promise(resolve => { persisted = resolve; });
  const held = new Promise(resolve => { release = resolve; });
  let first = true;
  const app = express();
  registerPromptNumberReservationRoute(app, { authorize: (_req, _res, next) => next(), json: express.json(),
    projectExists: () => true, reserve: async (project, { requestKey }) => {
      const assignment = await issue(project, requestKey);
      if (first) { first = false; persisted(assignment); await held; }
      return assignment;
    } });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  const url = `http://127.0.0.1:${server.address().port}/api/projects/fast/prompt-number/reserve`;
  const controller = new AbortController();
  const options = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestKey: 'http-abort' }) };
  try {
    const pending = fetch(url, { ...options, signal: controller.signal }).catch(error => error);
    const original = await written;
    controller.abort(); await pending; release();
    const response = await fetch(url, options);
    assert.equal(response.status, 200);
    const { assignment } = await response.json();
    assert.equal(assignment.canonicalNumber, original.canonicalNumber);
    assert.equal(assignment.assignmentId, original.assignmentId);
    assert.equal(assignment.requestKey, 'http-abort');
  } finally { release(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('HTTP busy response carries retry copy and preserves request key', async () => {
  const app = express(); const keys = [];
  registerPromptNumberReservationRoute(app, { authorize: (_req, _res, next) => next(), json: express.json(),
    projectExists: () => true, reserve: async (_project, { requestKey }) => {
      keys.push(requestKey); if (keys.length === 1) throw primaryBusyError(); return { canonicalNumber: 500 };
    } });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const url = `http://127.0.0.1:${server.address().port}/api/projects/fast/prompt-number/reserve`;
    const result = await retryPrimaryBusy(async () => {
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ requestKey: 'http-busy' }) });
      const body = await response.json();
      if (!response.ok) { assert.equal(response.status, 503); assert.match(body.error, /Primary busy, retrying/); throw Object.assign(new Error(body.error), { code: body.code }); }
      return body.assignment;
    }, { sleep: async () => {} });
    assert.equal(result.canonicalNumber, 500); assert.deepEqual(keys, ['http-busy', 'http-busy']);
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});

test('npm resolver finds the installation next to an absolute Node path without PATH', () => {
  const runtime = join(root, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node');
  const npm = process.platform === 'win32'
    ? join(dirname(runtime), 'node_modules', 'npm', 'bin', 'npm-cli.js')
    : join(dirname(runtime), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  mkdirSync(dirname(npm), { recursive: true }); writeFileSync(npm, '');
  const saved = process.env.npm_execpath;
  delete process.env.npm_execpath;
  try { assert.equal(resolve(npmCliPath(runtime)), resolve(npm)); }
  finally { if (saved == null) delete process.env.npm_execpath; else process.env.npm_execpath = saved; }
});


test('completed fetch refreshes cached evidence off the reservation path', async () => {
  configure(async () => ({ ok: true, repo: { gitNums: [600], logNums: [] } }));
  const fetched = await runGitInWorker(root, ['fetch'], { label: 'numbering-cache-refresh' });
  assert.equal(fetched.status, 0);
  await queue.refreshPromptNumberAuthorityEvidence('fast');
  const assigned = await issue('fast', 'after-fetch');
  assert.equal(assigned.canonicalNumber, 601);
});
