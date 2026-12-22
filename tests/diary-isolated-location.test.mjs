import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import express from 'express';
import {
  appendDiaryExecutionInstruction,
  buildDiaryExecutionInstructionBlock,
  registerDiaryRun,
  resolveDiaryInstructionOptions,
  resolveDiaryQueueOptions,
} from '../src/diary-registration.js';
import { mountRunDiaryRoutes } from '../src/routes/run-diary.js';

const root = join(tmpdir(), 'orbit diary isolated location fixture');

async function withDiaryServer(project, callback) {
  const app = express();
  app.use(express.json());
  mountRunDiaryRoutes({ app, getProjects: () => ({ demo: project }) });
  const server = createServer(app);
  await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  try {
    await callback(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()));
  }
}

test('isolated execution writes the registered persistent diary, images, and feedback live', async () => {
  rmSync(root, { recursive: true, force: true });
  const canonicalRoot = join(root, 'main project with spaces');
  const worktreeRoot = join(root, 'separate worktree with spaces');
  mkdirSync(canonicalRoot, { recursive: true });
  mkdirSync(worktreeRoot, { recursive: true });
  const project = { path: canonicalRoot, settings: { 'diary.path': 'context/diaries' } };
  const options = resolveDiaryQueueOptions({ project, diary: true });
  const registration = registerDiaryRun({
    diaryOptions: options,
    assignedNumber: 12345,
    queueRowId: 88,
    createdAt: '2000-01-01T00:00:00.000Z',
  });
  const concurrentRegistration = registerDiaryRun({
    diaryOptions: options,
    assignedNumber: 12347,
    queueRowId: 90,
    createdAt: '2000-01-01T00:00:00.000Z',
  });

  const executionBlock = buildDiaryExecutionInstructionBlock({
    diaryOptions: options,
    assignedNumber: 12345,
    executionRoot: worktreeRoot,
  });
  assert.match(executionBlock, new RegExp(registration.htmlPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(executionBlock, /do not create or update a worktree-local copy/);
  assert.match(executionBlock, /wgp-12345-001\.feedback\.md/);
  const dispatched = appendDiaryExecutionInstruction({
    content: '## ORBIT RUN DIARY\nregistered', diaryOptions: options, assignedNumber: 12345, executionRoot: worktreeRoot,
  });
  assert.match(dispatched, /ORBIT RUN DIARY LOCATION/);
  const queueInstruction = '## ORBIT RUN DIARY\nDiary file: context/diaries/wgp-12345-001.html. APPEND-ONLY: registered';
  const configChangedAfterQueue = { path: canonicalRoot, diaryPath: 'different-directory' };
  assert.equal(
    resolveDiaryInstructionOptions({ project: configChangedAfterQueue, content: queueInstruction }).diaryDir,
    options.diaryDir,
    'the in-flight row stays on its queue-time registered directory after config changes',
  );

  writeFileSync(
    registration.htmlPath,
    readFileSync(registration.htmlPath, 'utf8').replace('</body>', '<section class="entry"><img src="live capture.png">live worktree entry</section></body>'),
    'utf8',
  );
  writeFileSync(join(options.diaryDir, 'live capture.png'), 'live image bytes', 'utf8');

  await withDiaryServer(project, async base => {
    const file = encodeURIComponent('context/diaries/wgp-12345-001.html');
    const viewer = await fetch(`${base}/projects/demo/diary?file=${file}`);
    assert.equal(viewer.status, 200);
    const agent = await fetch(`${base}/projects/demo/diary/agent?file=${file}`);
    assert.match(await agent.text(), /live worktree entry/);
    const image = await fetch(`${base}/projects/demo/diary-files/context/diaries/live%20capture.png?file=${file}`);
    assert.equal(image.status, 200);
    assert.equal(await image.text(), 'live image bytes');
    const feedback = await fetch(`${base}/projects/demo/diary/feedback?file=${file}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Keep this run scoped.', kind: 'directive' }),
    });
    assert.equal(feedback.status, 201);
    const concurrentFile = encodeURIComponent('context/diaries/wgp-12347-001.html');
    const concurrentFeedback = await fetch(`${base}/projects/demo/diary/feedback?file=${concurrentFile}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'Only the other run sees this.', kind: 'observation' }),
    });
    assert.equal(concurrentFeedback.status, 201);
  });
  assert.match(readFileSync(join(options.diaryDir, 'wgp-12345-001.feedback.md'), 'utf8'), /Keep this run scoped/);
  assert.doesNotMatch(readFileSync(join(options.diaryDir, 'wgp-12345-001.feedback.md'), 'utf8'), /Only the other run/);
  assert.match(readFileSync(join(options.diaryDir, 'wgp-12347-001.feedback.md'), 'utf8'), /Only the other run/);
  assert.equal(existsSync(concurrentRegistration.htmlPath), true);
  assert.equal(existsSync(join(options.diaryDir, 'feedback.md')), false, 'new runs do not share feedback files');

  rmSync(worktreeRoot, { recursive: true, force: true });
  assert.equal(existsSync(registration.htmlPath), true, 'worktree cleanup leaves the canonical diary available');
  await withDiaryServer(project, async base => {
    const response = await fetch(`${base}/projects/demo/diary/agent?file=${encodeURIComponent('context/diaries/wgp-12345-001.html')}`);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /live worktree entry/);
  });
});

test('execution instructions name divergent worktree copies instead of choosing a history', () => {
  const canonicalRoot = join(root, 'conflict canonical');
  const worktreeRoot = join(root, 'conflict worktree');
  mkdirSync(canonicalRoot, { recursive: true });
  mkdirSync(join(worktreeRoot, 'context', 'diaries'), { recursive: true });
  const project = { path: canonicalRoot, diaryPath: 'context/diaries' };
  const options = resolveDiaryQueueOptions({ project, diary: true });
  const registration = registerDiaryRun({ diaryOptions: options, assignedNumber: 12346, queueRowId: 89 });
  writeFileSync(registration.htmlPath, '<html><body>canonical history</body></html>');
  const repeated = registerDiaryRun({
    diaryOptions: options,
    assignedNumber: 12346,
    queueRowId: 89,
    template: '<html><body>empty scaffold must not replace history</body></html>',
  });
  assert.equal(repeated.htmlCreated, false);
  assert.match(readFileSync(registration.htmlPath, 'utf8'), /canonical history/);
  writeFileSync(join(worktreeRoot, 'context', 'diaries', 'wgp-12346-001.html'), '<html><body>worktree history</body></html>');
  const block = buildDiaryExecutionInstructionBlock({ diaryOptions: options, assignedNumber: 12346, executionRoot: worktreeRoot });
  assert.match(block, /CONFLICT DETECTED/);
  assert.match(block, /Do not overwrite, merge, or choose between the two histories silently/);
});

test.after(() => rmSync(root, { recursive: true, force: true }));
