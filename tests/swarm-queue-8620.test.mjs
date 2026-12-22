import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const scratch = fileURLToPath(new URL(`../.orbit/tmp/swarm-queue-${randomUUID()}/`, import.meta.url));
mkdirSync(scratch, { recursive: true });
process.env.ORBIT_CONFIG_DIR = scratch;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
writeFileSync(join(scratch, 'config.json'), JSON.stringify({ settings: {}, projects: { fixture: { path: scratch, settings: { dispatchWithoutHumanApproval: false } } } }));
const queue = await import('../src/queue.js');
const { ensureSwarmNodeRunSchema, hasSwarmQueueReceipt, issueSwarmQueueCapability, swarmQueueCapabilityContext } = await import('../src/swarm-queue-authority.js');
const { DatabaseSync } = await import('./helpers/sqlite.mjs');
await queue.initQueue();
const db = queue.getDb();
ensureSwarmNodeRunSchema(db);
process.on('exit', () => { try { rmSync(scratch, { recursive: true, force: true }); } catch { /* Windows may retain the database handle until process exit. */ } });

test('selected member gets a real canonical dispatch receipt without per-prompt owner approval; stop revokes it', t => {
  t.mock.method(Date, 'now', () => 1000000);
  const s = { id: randomUUID(), state: 'running', plan: { queueMembers: ['member-1'], guardrails: { wallClockMs: 600000 } },
    runtime: { startedAt: 1000000, members: [{ id: 'member-1', project: 'fixture', sessionId: 'approved-session', state: 'running' }] } };
  db.prepare('INSERT INTO orbit_swarm_node_runs VALUES (?, ?)').run(s.id, JSON.stringify(s));
  const rowId = queue.enqueue('fixture', '[Fixture] Prompt #1 — Work\ncomplexity: low\naudit: false\nImplement fixture.', null, 'pending_approval');
  assert.equal(queue.approvePrompt(rowId, { surface: 'swarm', swarmCapability: { swarmId: s.id } }).ok, false);
  const cap = issueSwarmQueueCapability(db, 'approved-session', 'fixture'); assert.ok(cap);
  const approved = queue.approvePrompt(rowId, { surface: 'swarm', swarmCapability: cap });
  assert.equal(approved.ok, true, approved.error); assert.equal(approved.row.status, 'pending');
  const ready = queue.getById(rowId); assert.equal(ready.dispatchEligibility.eligible, true);
  const receipt = db.prepare('SELECT * FROM queue_approval_receipts WHERE queue_row_id=?').get(rowId);
  assert.equal(receipt.surface, 'swarm'); assert.equal(JSON.parse(receipt.approval_context).swarmId, s.id);
  s.state = 'stopped'; db.prepare('UPDATE orbit_swarm_node_runs SET data_json=? WHERE id=?').run(JSON.stringify(s), s.id);
  assert.equal(queue.getById(rowId).dispatchEligibility.eligible, false);
  assert.equal(queue.dequeueById(rowId), null);
});

test('legacy runs retain their grants and the upgraded query seeks only live candidates', t => {
  t.mock.method(Date, 'now', () => 1000);
  const legacy = new DatabaseSync(':memory:');
  t.after(() => legacy.close());
  assert.equal(issueSwarmQueueCapability(legacy, 'late', 'fixture'), null);
  legacy.exec('CREATE TABLE orbit_swarm_node_runs (id TEXT PRIMARY KEY, data_json TEXT NOT NULL)');
  const insert = legacy.prepare('INSERT INTO orbit_swarm_node_runs VALUES (?, ?)');
  function run(id, { state = 'starting', endAt = 1200, members } = {}) {
    return { id, state, plan: { queueMembers: ['selected'], guardrails: { wallClockMs: 500, endAt } },
      runtime: { startedAt: 900, members: members || [{ id: 'selected', sessionId: 'late', project: 'fixture', state: 'running' }] } };
  }
  function save(value) { insert.run(value.id, JSON.stringify(value)); }
  for (let index = 0; index < 300; index += 1) save(run(`old-${index}`, { state: 'stopped' }));
  insert.run('invalid-json', 'invalid JSON');
  save(run('expired', { endAt: 1000 }));
  // SQL treats text deadlines as greater than numbers and JSON true as 1.
  // Neither may turn malformed historical data into an authorization.
  save(run('expired-text-deadline', { endAt: '999' }));
  const malformedMember = run('boolean-member');
  malformedMember.runtime.members[0].id = true;
  malformedMember.plan.queueMembers = [1];
  save(malformedMember);
  save(run('early-nonmember', { members: [
    { id: 'not-selected', sessionId: 'late', project: 'another-project', state: 'running' },
    { id: 'selected', sessionId: 'late', project: 'fixture', state: 'running' },
  ] }));
  save(run('late-valid'));
  save(run('later-valid'));

  const legacyCapability = issueSwarmQueueCapability(legacy, 'late', 'fixture');
  assert.ok(legacyCapability, 'the authority can read a legacy database before node startup');
  assert.equal(swarmQueueCapabilityContext(legacyCapability, legacy, 'fixture').swarmId, 'late-valid');
  assert.equal(hasSwarmQueueReceipt(legacy, { surface: 'swarm', approval_context: 'null' }, { project: 'fixture' }), false);
  assert.equal(hasSwarmQueueReceipt(legacy, { surface: 'swarm', approval_context: '{' }, { project: 'fixture' }), false);
  ensureSwarmNodeRunSchema(legacy);
  ensureSwarmNodeRunSchema(legacy);

  let lookup;
  const observedDatabase = {
    prepare(sql) {
      if (sql.includes('AS swarm_id')) lookup = sql;
      return legacy.prepare(sql);
    },
  };
  const capability = issueSwarmQueueCapability(observedDatabase, 'late', 'fixture');
  assert.ok(capability);
  assert.equal(swarmQueueCapabilityContext(capability, observedDatabase, 'fixture').swarmId, 'late-valid');
  const plan = legacy.prepare(`EXPLAIN QUERY PLAN ${lookup}`).all('late', 1000, 'fixture').map(row => row.detail).join('\n');
  assert.match(plan, /SEARCH .*orbit_swarm_queue_live_deadline.*<expr>>\?/);
  assert.doesNotMatch(plan, /SCAN orbit_swarm_node_runs/);

  legacy.prepare('DELETE FROM orbit_swarm_node_runs WHERE id=?').run('late-valid');
  assert.equal(swarmQueueCapabilityContext(capability, observedDatabase, 'fixture').swarmId, 'later-valid');
  const successor = run('later-valid', { endAt: 1000 });
  legacy.prepare('UPDATE orbit_swarm_node_runs SET data_json=? WHERE id=?').run(JSON.stringify(successor), successor.id);
  assert.equal(swarmQueueCapabilityContext(capability, observedDatabase, 'fixture'), null);
});
