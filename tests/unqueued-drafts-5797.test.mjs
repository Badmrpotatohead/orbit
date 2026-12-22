import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const testDir = join(tmpdir(), `orbit-unqueued-7203-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
writeFileSync(join(testDir, 'config.json'), JSON.stringify({ projectsRoot: testDir }));
process.env.ORBIT_CONFIG_DIR = testDir;
const queue = await import('../src/queue.js');
const { createQueueAllDbReader } = await import('../src/queue-all-worker-db.js');
await queue.initQueue();
const db = queue.getDb();

process.on('exit', () => { try { rmSync(testDir, { recursive: true, force: true }); } catch {} });

test('fixtures: pending and waiting unqueue in place, running is refused, and history omits the row', () => {
  const project = `fixture-${randomUUID()}`;
  const pendingId = queue.enqueue(project, '[Orbit] Prompt #7203 — keep this content', { complexity: 'low' }, 'pending');
  const before = db.prepare('SELECT prompt_number, content FROM prompts WHERE id = ?').get(pendingId);
  assert.equal(queue.approvePrompt(pendingId, { actor: 'fixture', surface: 'test_fixture' }).ok, true);
  const result = queue.unqueuePrompt(pendingId, { actor: 'fixture', surface: 'test_fixture' });
  assert.equal(result.ok, true);
  const after = db.prepare('SELECT status, prompt_number, content, pre_approved, approval_receipt_id, metadata FROM prompts WHERE id = ?').get(pendingId);
  const metadata = JSON.parse(after.metadata);
  assert.equal(after.status, 'pending_approval');
  assert.equal(after.prompt_number, before.prompt_number);
  assert.equal(after.content, before.content);
  assert.equal(after.pre_approved, 0);
  assert.equal(after.approval_receipt_id, null);
  assert.match(metadata.unqueueAudit.at(-1), /^unqueued by fixture at /);
  assert.equal(queue.approvePrompt(pendingId, { actor: 'fixture', surface: 'test_fixture' }).ok, true);
  assert.equal(JSON.parse(db.prepare('SELECT metadata FROM prompts WHERE id = ?').get(pendingId).metadata).unqueueReturn, undefined);
  assert.equal(queue.getRecentTerminal(0).some(row => row.id === pendingId), false);

  const waitingId = queue.enqueue(project, '[Orbit] Prompt #7204 — waiting content\ndepends_on: #7203', null, 'waiting');
  assert.equal(queue.approvePrompt(waitingId, { actor: 'fixture', surface: 'test_fixture' }).ok, true);
  assert.equal(queue.unqueuePrompt(waitingId, { actor: 'fixture', surface: 'test_fixture' }).status, 'pending_approval');

  const runningId = queue.enqueue(project, '[Orbit] Prompt #7205 — running content', null, 'running');
  assert.equal(queue.unqueuePrompt(runningId).code, 'ineligible');
});

test('fixture: legacy active sources restore while sent sources become superseded history', () => {
  db.exec(`CREATE TABLE unqueued_prompt_drafts (
    id INTEGER PRIMARY KEY, unqueued_from_row_id INTEGER, project TEXT, status TEXT,
    original_prompt_number TEXT, content TEXT, complexity TEXT, depends_on TEXT,
    created_at TEXT, updated_at TEXT, sent_at TEXT, sent_queue_row_id INTEGER
  )`);
  const activeId = queue.enqueue(`migration-${randomUUID()}`, 'legacy active source', null, 'unqueued');
  db.prepare('INSERT INTO unqueued_prompt_drafts (unqueued_from_row_id, project, status) VALUES (?, ?, ?)').run(activeId, 'migration', 'active');
  const sentId = queue.enqueue(`migration-${randomUUID()}`, 'legacy sent source', null, 'unqueued');
  db.prepare('INSERT INTO unqueued_prompt_drafts (unqueued_from_row_id, project, status) VALUES (?, ?, ?)').run(sentId, 'migration', 'sent');
  const six = [
    [7192, 11665, 'completed'],
    [7193, 11666, 'completed'],
    [7194, 11667, 'superseded'],
    [7195, 11668, 'completed'],
    [7196, 11669, 'superseded'],
    [7197, 11670, 'completed'],
  ];
  const sixRows = six.map(([promptNumber, successorPromptNumber, successorStatus], index) => {
    const project = `migration-six-${index}`;
    const sourceId = queue.enqueue(project, `[Orbit] Prompt #${promptNumber} — legacy sent source`, null, 'unqueued');
    const successorId = queue.enqueue(project, `[Orbit] Prompt #${successorPromptNumber} — successor`, null, successorStatus);
    db.prepare(`UPDATE prompts
                   SET created_at = '2026-09-05 12:00:00', updated_at = '2026-09-12 11:00:00'
                 WHERE id IN (?, ?)`)
      .run(sourceId, successorId);
    db.prepare(`INSERT INTO unqueued_prompt_drafts
      (unqueued_from_row_id, project, status, original_prompt_number, sent_queue_row_id)
      VALUES (?, ?, 'sent', ?, ?)`)
      .run(sourceId, project, String(promptNumber), successorId);
    return { promptNumber, sourceId, successorId, before: 'unqueued', after: 'superseded' };
  });

  const before = sixRows.map(({ sourceId }) => db.prepare('SELECT status FROM prompts WHERE id = ?').get(sourceId).status);
  assert.deepEqual(queue.migrateLegacyUnqueuedPromptDrafts(db), { restored: 1, superseded: 6 });
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(activeId).status, 'pending_approval');
  assert.equal(db.prepare('SELECT status FROM prompts WHERE id = ?').get(sentId).status, 'unqueued');
  assert.deepEqual(before, sixRows.map(row => row.before));
  assert.deepEqual(
    sixRows.map(({ sourceId }) => db.prepare('SELECT status FROM prompts WHERE id = ?').get(sourceId).status),
    sixRows.map(row => row.after),
  );
  assert.deepEqual(
    sixRows.map(({ sourceId, successorId }) => db.prepare('SELECT replaced_by_queue_id FROM prompts WHERE id = ?').get(sourceId).replaced_by_queue_id),
    sixRows.map(row => row.successorId),
  );

  const defaultHistory = createQueueAllDbReader(db).readSnapshot({
    activeOnly: false,
    showAll: false,
    days: 1,
    limit: 200,
    nowMs: Date.parse('2026-09-12T12:00:00.000Z'),
  });
  assert.deepEqual(
    sixRows.filter(({ sourceId }) => defaultHistory.rows.some(row => Number(row.id) === sourceId)),
    [],
    'the six retired sources stay out of the default one-day History view',
  );
  assert.deepEqual(queue.migrateLegacyUnqueuedPromptDrafts(db), { restored: 0, superseded: 0 });
  console.log(`[unqueued migration] before=${before.join(',')} after=${sixRows.map(row => row.after).join(',')} `
    + `successor-links=${sixRows.map(row => `${row.sourceId}->${row.successorId}`).join(',')} `
    + `default-history-six=${sixRows.filter(({ sourceId }) => defaultHistory.rows.some(row => Number(row.id) === sourceId)).length}`);
});

test('route, dashboard, and PWA sources no longer use the retired draft store path', () => {
  const routes = readFileSync(new URL('../src/routes/queue.js', import.meta.url), 'utf8');
  const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const mobile = readFileSync(new URL('../orbit-mobile/src/components/Pipeline.tsx', import.meta.url), 'utf8');
  assert.doesNotMatch(routes, /\/queue\/unqueued-drafts/);
  assert.doesNotMatch(pipeline, /\/queue\/unqueued-drafts|isUnqueuedDraft|unqueuedDraftId/);
  assert.match(pipeline, /This puts the prompt back in Launchpad as if it had not been approved\. Its number and content are unchanged\./);
  assert.match(dashboard, /data-pipeline-action="unqueue-prompt"/);
  assert.match(mobile, /This puts the prompt back in Launchpad as if it had not been approved\. Its number and content are unchanged\./);
  assert.match(mobile, /kind: 'unqueue'/);
});
