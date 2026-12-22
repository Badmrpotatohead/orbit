import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import express from 'express';

const root = join(process.cwd(), '.orbit', 'tmp', `numbering-8406-${randomUUID()}`);
mkdirSync(root, { recursive: true });
const logPath = join(root, 'COMPLETION_LOG.md');
const log = '# Completion Log\n\n## PROMPT #1418a — already spent\n';
writeFileSync(logPath, log);
const configFile = join(root, 'config.json');
const projects = Object.fromEntries(['drift', 'offline', 'stress', 'route', 'handoff'].map(project => [project, {
  path: root, nextPromptNumber: 1411,
}]));
writeFileSync(configFile, JSON.stringify({ projectsRoot: root, settings: {
  queueWithProvisionalNumbersWhenPrimaryOffline: true,
}, projects }));
process.env.ORBIT_CONFIG_DIR = root;
const queue = await import('../src/queue.js');
const { getDatabase } = await import('../src/db-driver.js');
const { inspectPromptNumberDrift } = await import('../src/prompt-number-drift.js');
const { registerPromptNumberReservationRoute } = await import('../src/prompt-number-reservation-route.js');
const { createAuthMiddleware } = await import('../src/middleware/auth.js');
const { runPromptNumberClaim, requestAuthorityReservation } = await import('../scripts/prompt-number-claim.mjs');
const {
  assignPromptNumberWithDb, markPromptNumberAssignmentOrphanedWithDb,
  reseatPromptNumberAuthorityWithDb,
} = await import('../src/prompt-number-block-leases.js');
const PRIMARY = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';
await queue.initQueue();
const db = queue.getDb();
const primary = extra => queue.configurePromptNumberAssignments({
  localNodeId: PRIMARY, authorityNodeId: PRIMARY, authorityReady: true, ...extra,
});
test.after(() => { db.close(); rmSync(root, { recursive: true, force: true }); });

test('read-only drift report detects eight spent values including a suffixed log entry', () => {
  assignPromptNumberWithDb(db, { project: 'drift', sourceNodeId: PRIMARY,
    authorityNodeId: PRIMARY, requestKey: 'seed', minimumNumber: 1410 });
  const beforeDb = readFileSync(join(root, 'queue.db'));
  const beforeConfig = readFileSync(configFile);
  const readonly = getDatabase(join(root, 'queue.db'), { readonly: true, queueHistory: false });
  try {
    const report = inspectPromptNumberDrift({ projects }, readonly).find(row => row.project === 'drift');
    assert.equal(report.configBehindBy, 8);
    assert.equal(report.ledgerBehindBy, 8);
    assert.equal(report.logNext, 1419);
    assert.equal(report.state, 'behind-log');
    assert.equal(inspectPromptNumberDrift({ projects: { missing: { path: join(root, 'missing') } } }, readonly)[0].state, 'unavailable');
  } finally { readonly.close(); }
  const command = spawnSync(process.execPath, ['scripts/prompt-number-drift.mjs'], {
    cwd: process.cwd(), env: { ...process.env, ORBIT_CONFIG_DIR: root },
    encoding: 'utf8', windowsHide: true,
  });
  assert.equal(command.status, 0, command.stderr);
  assert.equal(JSON.parse(command.stdout).projects.find(row => row.project === 'drift').configBehindBy, 8);
  assert.deepEqual(readFileSync(join(root, 'queue.db')), beforeDb);
  assert.deepEqual(readFileSync(configFile), beforeConfig);
  assert.equal(readFileSync(logPath, 'utf8'), log);
});

test('remote-only allocation repairs both counters without touching log entries', async () => {
  primary();
  reseatPromptNumberAuthorityWithDb(db, { project: 'drift', newNumber: 1411,
    actor: 'test', reason: 'old override must not bypass completion evidence' });
  await queue.refreshPromptNumberAuthorityEvidence('drift');
  const assignment = await queue.issuePromptNumberAssignment({ project: 'drift',
    sourceNodeId: OTHER, requesterFloor: 1, requestKey: 'lost-response' });
  assert.equal(assignment.canonicalNumber, 1419);
  assert.equal(db.prepare('SELECT next_number FROM prompt_number_assignment_counters WHERE project = ?').get('drift').next_number, 1420);
  assert.equal(JSON.parse(readFileSync(configFile)).projects.drift.nextPromptNumber, 1420);
  assert.equal(readFileSync(logPath, 'utf8'), log);
  const retry = await queue.issuePromptNumberAssignment({ project: 'drift',
    sourceNodeId: OTHER, requesterFloor: 1, requestKey: 'lost-response' });
  assert.equal(retry.assignmentId, assignment.assignmentId);
});

test('lost responses remain reserved after reopen and orphaning; reseat cannot release them', () => {
  const reopened = getDatabase(join(root, 'queue.db'), { queueHistory: false });
  try {
    const first = assignPromptNumberWithDb(reopened, { project: 'drift', sourceNodeId: OTHER,
      authorityNodeId: PRIMARY, requestKey: 'lost-response' });
    assert.equal(first.canonicalNumber, 1419);
    markPromptNumberAssignmentOrphanedWithDb(reopened, { assignmentId: first.assignmentId });
    assert.throws(() => reseatPromptNumberAuthorityWithDb(reopened, { project: 'drift',
      newNumber: 1419, actor: 'test', reason: 'must remain spent' }), /held by/);
    const next = assignPromptNumberWithDb(reopened, { project: 'drift', sourceNodeId: PRIMARY,
      authorityNodeId: PRIMARY, requestKey: 'after-restart' });
    assert.equal(next.canonicalNumber, 1420);
    assert.throws(() => assignPromptNumberWithDb(reopened, { project: 'drift', sourceNodeId: PRIMARY,
      authorityNodeId: PRIMARY, requestKey: 'lost-response' }), /different project or requester/);
  } finally { reopened.close(); }
});

test('offline settings and one-action override cannot mint a number', async () => {
  queue.configurePromptNumberAssignments({ localNodeId: OTHER, authorityNodeId: PRIMARY,
    authorityReady: true, requestAssignment: async () => { throw Object.assign(new Error('offline'), { code: 'node_offline' }); } });
  const count = db.prepare('SELECT COUNT(*) AS n FROM prompt_number_assignments').get().n;
  await assert.rejects(queue.waitForPromptNumberBlockForAllocation('offline', { provisionalOverride: true }),
    error => error.code === 'PROVISIONAL_PROMPT_NUMBERS_RETIRED' && /retired in #8406/.test(error.message));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prompt_number_assignments').get().n, count);
  await assert.rejects(queue.issuePromptNumberAssignment({ project: 'offline', sourceNodeId: OTHER,
    authorityNodeId: OTHER, requesterFloor: 1 }), error => error.code === 'PROMPT_NUMBER_NOT_PRIMARY');
});

test('provisional relay replies and direct queue insertion fail closed', async () => {
  const provisional = { assignmentId: randomUUID(), project: 'offline', number: 1411,
    canonicalNumber: null, sourceNodeId: OTHER, authorityNodeId: PRIMARY,
    requestKey: randomUUID(), state: 'provisional', provisional: true };
  queue.configurePromptNumberAssignments({ localNodeId: OTHER, authorityNodeId: PRIMARY,
    authorityReady: true, requestAssignment: async () => provisional });
  await assert.rejects(queue.waitForPromptNumberBlockForAllocation('offline'), /provisional/);
  assert.throws(() => queue.assignAndEnqueue('offline', '[Orbit] Prompt #NEXT — blocked', null,
    'pending', null, { promptNumberAssignment: provisional }), /canonical authority reservation/);
});

test('authority changed during evidence inspection cannot issue on the old node', async () => {
  primary({ inspectAuthorityEvidence: async () => {
    primary({ authorityNodeId: OTHER });
    return { ok: true, repo: { logNums: ['1418a'], gitNums: [] } };
  } });
  await assert.rejects(queue.issuePromptNumberAssignment({ project: 'handoff', sourceNodeId: OTHER,
    requesterFloor: 1 }), /authority changed/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM prompt_number_assignments WHERE project='handoff'").get().n, 0);
});

test('repeated concurrent requesters obtain unique reservations and cannot reuse another request key', async () => {
  primary();
  const seen = new Set();
  for (let round = 0; round < 4; round++) {
    const assignments = await Promise.all(Array.from({ length: 16 }, (_, index) => queue.issuePromptNumberAssignment({
      project: 'stress', sourceNodeId: index % 2 ? PRIMARY : OTHER, requesterFloor: 1,
      requestKey: `stress-${round}-${index}`,
    })));
    for (const assignment of assignments) {
      assert.ok(!seen.has(assignment.canonicalNumber));
      seen.add(assignment.canonicalNumber);
    }
  }
  assert.equal(seen.size, 64);
  await assert.rejects(queue.issuePromptNumberAssignment({ project: 'stress', sourceNodeId: PRIMARY,
    requesterFloor: 1, requestKey: 'stress-0-0' }), /different project or requester/);
});

test('CLI reserves through the live HTTP path and refuses local explicit-number issuance', async () => {
  primary();
  const app = express();
  const auth = createAuthMiddleware({ config: { projects, settings: {} } });
  registerPromptNumberReservationRoute(app, { authorize: auth.requireLocalhostOrToken,
    json: express.json(), reserve: queue.waitForPromptNumberBlockForAllocation,
    projectExists: project => Boolean(projects[project]) });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  try {
    const denied = await fetch(`http://127.0.0.1:${server.address().port}/api/projects/route/prompt-number/reserve`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-orbit-tunneled': '1' },
      body: JSON.stringify({ requestKey: 'unauthorized-remote' }),
    });
    assert.equal(denied.status, 403);
    const requestReservation = input => requestAuthorityReservation({ ...input,
      readConfig: () => JSON.stringify({ port: server.address().port, projects }),
      resolvePort: () => server.address().port,
    });
    const assignment = await runPromptNumberClaim({ argv: ['--project', 'route', '--request-key', 'cli-retry'],
      requestReservation, writeOutput: () => {} });
    assert.equal(assignment.canonicalNumber, 1419);
    const retry = await runPromptNumberClaim({ argv: ['--project', 'route', '--request-key', 'cli-retry'],
      requestReservation, writeOutput: () => {} });
    assert.equal(retry.assignmentId, assignment.assignmentId);
    const beforeFailure = db.prepare('SELECT COUNT(*) AS n FROM prompt_number_assignments').get().n;
    await assert.rejects(requestAuthorityReservation({ project: 'route', requestKey: 'offline-cli',
      readConfig: () => JSON.stringify({ projects }),
      fetchImpl: async () => { throw new Error('authority unavailable'); },
    }), /authority unavailable/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM prompt_number_assignments').get().n, beforeFailure);
    assert.throws(() => runPromptNumberClaim({ argv: ['--project', 'route', '--number', '1', '--db', join(root, 'queue.db')],
      writeOutput: () => {} }), /Fresh numbers require the live authority/);
  } finally { await new Promise(resolve => server.close(resolve)); }
});
