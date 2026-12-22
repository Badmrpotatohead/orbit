import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { SseSequenceHub } from '../src/sse-sequence.js';
import { createWorkspaceNodeSnapshot, workspaceSequenceSnapshot } from '../src/workspace-node-snapshot.js';

const root = join(process.cwd(), '.orbit', 'tmp', `workspace-snapshot-${randomUUID()}`);
mkdirSync(root, { recursive: true });
test.after(() => rmSync(root, { recursive: true, force: true }));

test('remote event snapshot replays only selected project and requests full reconciliation after a gap or restart', () => {
  const hub = new SseSequenceHub({ maxBufferSize: 2, instanceId: 'target-boot' });
  hub.publish({ type: 'queue-updated', project: 'one', id: 7 });
  hub.publish({ type: 'queue-updated', project: 'two', id: 7 });
  hub.publish({ type: 'queue-updated', project: 'one', id: 8 });
  const current = workspaceSequenceSnapshot(hub, { project: 'one', afterSeq: 1, instanceId: 'target-boot' });
  assert.deepEqual(current.events.map(event => [event.project, event.id]), [['one', 8]]);
  assert.equal(current.sequence.gap, false);
  assert.equal(current.sequence.seq, 3);
  assert.equal(workspaceSequenceSnapshot(hub, { project: 'one', afterSeq: 0, instanceId: 'target-boot' }).sequence.reconcile, 'reconcile:full');
  assert.equal(workspaceSequenceSnapshot(hub, { project: 'one', afterSeq: 3, instanceId: 'old-boot' }).sequence.reconcile, 'reconcile:full');
});

test('snapshot binds a colliding row id to its project and pages log/diary from target-local files', async () => {
  const hub = new SseSequenceHub({ instanceId: 'target-boot' });
  const logPath = join(root, 'run.log');
  const diaryPath = join(root, 'run.html');
  writeFileSync(logPath, 'first\nsecond\n');
  writeFileSync(diaryPath, '<p>target diary</p>');
  const snapshot = await createWorkspaceNodeSnapshot({
    hub, project: 'one', afterSeq: 0, instanceId: 'target-boot',
    row: { id: 7, project: 'one', status: 'running', prompt_number: '7876', metadata: JSON.stringify({ originNodeId: 'main', executionNodeId: 'backup' }) },
    logPath, logRoots: [root], diaryEntry: { filePath: diaryPath, projectRoot: root, runId: 'run-7876' },
  });
  assert.equal(snapshot.queue.id, 7);
  assert.equal(snapshot.queue.originNodeId, 'main');
  assert.equal(snapshot.queue.executionNodeId, 'backup');
  assert.equal(snapshot.log.text, 'first\nsecond\n');
  assert.equal(snapshot.diary.html, '<p>target diary</p>');
  assert.equal(snapshot.diary.runId, 'run-7876');
  const caughtUp = await createWorkspaceNodeSnapshot({ hub, project: 'one', row: { id: 7, project: 'one' }, logPath, logRoots: [root], logId: snapshot.log.fileId, logOffset: snapshot.log.nextOffset });
  assert.equal(caughtUp.log.text, '');
  assert.equal(caughtUp.log.complete, true);
  const rotated = await createWorkspaceNodeSnapshot({ hub, project: 'one', row: { id: 7, project: 'one' }, logPath, logRoots: [root], logId: 'different-file', logOffset: 999 });
  assert.equal(rotated.log.gap, true);
  assert.equal(rotated.log.text, 'first\nsecond\n');
});

test('snapshot refuses a file outside allowed output roots', async () => {
  const hub = new SseSequenceHub();
  const outside = await createWorkspaceNodeSnapshot({ hub, project: 'one', row: { id: 1, project: 'one' }, logPath: join(root, 'run.log'), logRoots: [join(root, 'other')] });
  assert.match(outside.log.error, /outside registered/);
});

test('file snapshot keeps UTF-8 characters intact and resets a rewritten diary revision', async () => {
  const hub = new SseSequenceHub();
  const filePath = join(root, 'utf8-diary.html');
  writeFileSync(filePath, `${'a'.repeat(131071)}😀`);
  const first = await createWorkspaceNodeSnapshot({ hub, project: 'one', diaryEntry: { filePath, projectRoot: root, runId: 'run-utf8' } });
  assert.equal(first.diary.html.length, 131071);
  assert.equal(first.diary.nextOffset, 131071);
  const second = await createWorkspaceNodeSnapshot({ hub, project: 'one', diaryEntry: { filePath, projectRoot: root, runId: 'run-utf8' }, diaryId: first.diary.fileId, diaryOffset: first.diary.nextOffset, diaryRevision: first.diary.revision });
  assert.equal(second.diary.html, '😀');
  assert.equal(second.diary.complete, true);
  const changed = await createWorkspaceNodeSnapshot({ hub, project: 'one', diaryEntry: { filePath, projectRoot: root, runId: 'run-utf8' }, diaryId: first.diary.fileId, diaryOffset: first.diary.nextOffset, diaryRevision: 0 });
  assert.equal(changed.diary.gap, true);
  assert.equal(changed.diary.offset, 0);
});
