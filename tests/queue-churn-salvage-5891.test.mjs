import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import {
  recoverOrphanedQueueChurnJournals,
  restoreShelvedQueueChurn,
  shelveQueueChurnForPrePull,
} from '../src/queue-churn-salvage.js';
import { isQueueChurnPath } from '../src/paths.js';

function git(root, args, options = {}) {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_WORK_TREE;
  delete env.GIT_INDEX_FILE;
  const count = Number.parseInt(String(env.GIT_CONFIG_COUNT || '0'), 10);
  for (let index = 0; Number.isFinite(count) && index < count; index += 1) {
    delete env[`GIT_CONFIG_KEY_${index}`];
    delete env[`GIT_CONFIG_VALUE_${index}`];
  }
  delete env.GIT_CONFIG_COUNT;
  Object.assign(env, options.env || {});
  const result = spawnSync('git', args, { cwd: root, encoding: 'utf8', env });
  return { status: result.status ?? -1, stdout: String(result.stdout || ''), stderr: String(result.stderr || '') };
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'orbit-queue-churn-salvage-'));
  const remote = mkdtempSync(join(tmpdir(), 'orbit-queue-churn-remote-'));
  const upstream = mkdtempSync(join(tmpdir(), 'orbit-queue-churn-upstream-'));
  writeFileSync(join(root, 'COMPLETION_LOG.md'), 'committed completion\n');
  mkdirSync(join(root, 'context', 'audits'), { recursive: true });
  writeFileSync(join(root, 'context', 'audits', 'verdict-integrity-latest.md'), 'committed audit\n');
  writeFileSync(join(root, 'source.js'), 'export const source = true;\n');
  assert.equal(git(root, ['init']).status, 0);
  assert.equal(git(root, ['config', 'user.email', 'test@example.com']).status, 0);
  assert.equal(git(root, ['config', 'user.name', 'Orbit Test']).status, 0);
  assert.equal(git(root, ['config', 'core.autocrlf', 'false']).status, 0);
  assert.equal(git(root, ['add', 'COMPLETION_LOG.md', 'context/audits/verdict-integrity-latest.md', 'source.js']).status, 0);
  const commit = git(root, ['-c', 'commit.gpgSign=false', 'commit', '--no-verify', '-m', 'base']);
  assert.equal(commit.status, 0, commit.stderr || commit.stdout);
  assert.equal(git(remote, ['init', '--bare']).status, 0);
  assert.equal(git(root, ['remote', 'add', 'origin', remote]).status, 0);
  assert.equal(git(root, ['push', '-u', 'origin', 'HEAD']).status, 0);
  rmSync(upstream, { recursive: true, force: true });
  assert.equal(git(tmpdir(), ['clone', remote, upstream]).status, 0);
  assert.equal(git(upstream, ['config', 'user.email', 'test@example.com']).status, 0);
  assert.equal(git(upstream, ['config', 'user.name', 'Orbit Test']).status, 0);
  writeFileSync(join(upstream, 'source.js'), 'export const source = "upstream";\n');
  assert.equal(git(upstream, ['add', 'source.js']).status, 0);
  assert.equal(git(upstream, ['-c', 'commit.gpgSign=false', 'commit', '--no-verify', '-m', 'upstream']).status, 0);
  assert.equal(git(upstream, ['push']).status, 0);
  writeFileSync(join(root, 'COMPLETION_LOG.md'), 'dirty tracked completion\n');
  writeFileSync(join(root, 'context', 'audits', 'verdict-integrity-latest.md'), 'dirty tracked audit\n');
  mkdirSync(join(root, '.orbit', 'runs'), { recursive: true });
  writeFileSync(join(root, '.orbit', 'runs', '5891.result.json'), '{"dirty":"untracked"}\n');
  return {
    root,
    files: ['COMPLETION_LOG.md', 'context/audits/verdict-integrity-latest.md', '.orbit/runs/5891.result.json'],
    cleanup: () => {
      rmSync(root, { recursive: true, force: true });
      rmSync(remote, { recursive: true, force: true });
      rmSync(upstream, { recursive: true, force: true });
    },
  };
}

async function shelve(f, options = {}) {
  return shelveQueueChurnForPrePull({
    slug: 'orbit-fixture',
    projectRoot: f.root,
    files: f.files,
    isTracked: async path => git(f.root, ['ls-files', '--error-unmatch', '--', path]).status === 0,
    runGit: async (args, runOptions = {}) => git(f.root, args, runOptions),
    ...options,
  });
}

test('classifier includes only the evidenced generated audit snapshot', () => {
  assert.equal(isQueueChurnPath('context/audits/verdict-integrity-latest.md'), true);
  assert.equal(isQueueChurnPath('context/audits/audit-6283-pre-pull.md'), false);
  assert.equal(isQueueChurnPath('context/audits/other-latest.md'), false);
});

test('queue churn is journaled, parked, and scoped-cleaned for pre-pull', async () => {
  const f = fixture();
  try {
    const canonicalIndexBefore = readFileSync(join(f.root, '.git', 'index'));
    const result = await shelve(f);
    assert.equal(result.ok, true);
    assert.equal(result.parked, true);
    assert.match(result.refName, /^refs\/salvage\/queue-churn-/);
    assert.ok(existsSync(result.journalPath));
    assert.ok(existsSync(result.metadataPath));
    const journal = JSON.parse(readFileSync(result.journalPath, 'utf8'));
    assert.equal(journal.projectSlug, 'orbit-fixture');
    assert.deepEqual(journal.snapshots.map(snapshot => snapshot.path), f.files);
    assert.equal(Buffer.from(journal.snapshots[0].content, 'base64').toString(), 'dirty tracked completion\n');
    assert.equal(Buffer.from(journal.snapshots[1].content, 'base64').toString(), 'dirty tracked audit\n');
    assert.equal(Buffer.from(journal.snapshots[2].content, 'base64').toString(), '{"dirty":"untracked"}\n');
    assert.equal(readFileSync(join(f.root, 'COMPLETION_LOG.md'), 'utf8'), 'committed completion\n');
    assert.equal(readFileSync(join(f.root, 'context', 'audits', 'verdict-integrity-latest.md'), 'utf8'), 'committed audit\n');
    assert.equal(existsSync(join(f.root, '.orbit', 'runs', '5891.result.json')), false);
    assert.equal(git(f.root, ['diff', '--cached', '--name-only']).stdout, '');
    assert.deepEqual(readFileSync(join(f.root, '.git', 'index')), canonicalIndexBefore);
    assert.equal(git(f.root, ['show', `${result.refName}:.orbit/runs/5891.result.json`]).stdout, '{"dirty":"untracked"}\n');
  } finally { f.cleanup(); }
});

test('staged churn is parked but never cleaned through the canonical index', async () => {
  const f = fixture();
  try {
    assert.equal(git(f.root, ['add', 'COMPLETION_LOG.md']).status, 0);
    const canonicalIndexBefore = readFileSync(join(f.root, '.git', 'index'));
    const result = await shelve(f);
    assert.equal(result.ok, false);
    assert.match(result.error, /staged and cannot be cleaned without mutating the canonical index/);
    assert.deepEqual(readFileSync(join(f.root, '.git', 'index')), canonicalIndexBefore);
    assert.equal(readFileSync(join(f.root, 'COMPLETION_LOG.md'), 'utf8'), 'dirty tracked completion\n');
  } finally { f.cleanup(); }
});

test('simulated crash leaves a journal that startup recovery restores for tracked and untracked churn', async () => {
  const f = fixture();
  try {
    const result = await shelve(f);
    assert.equal(result.ok, true);
    // Intentionally never call restoreShelvedQueueChurn: this is the crash window.
    const logs = [];
    const recovered = recoverOrphanedQueueChurnJournals({ projectRoot: f.root, slug: 'orbit-fixture', log: line => logs.push(line) });
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].ok, true);
    assert.equal(readFileSync(join(f.root, 'COMPLETION_LOG.md'), 'utf8'), 'dirty tracked completion\n');
    assert.equal(readFileSync(join(f.root, 'context', 'audits', 'verdict-integrity-latest.md'), 'utf8'), 'dirty tracked audit\n');
    assert.equal(readFileSync(join(f.root, '.orbit', 'runs', '5891.result.json'), 'utf8'), '{"dirty":"untracked"}\n');
    assert.equal(existsSync(result.journalPath), false);
    assert.ok(logs.some(line => line.includes(result.journalPath)));
  } finally { f.cleanup(); }
});

test('successful shelve and restore removes the durable journal', async () => {
  const f = fixture();
  try {
    const result = await shelve(f);
    const restored = restoreShelvedQueueChurn(f.root, result);
    assert.equal(restored.ok, true);
    assert.equal(existsSync(result.journalPath), false);
    assert.equal(existsSync(result.metadataPath), false);
    assert.equal(readFileSync(join(f.root, 'COMPLETION_LOG.md'), 'utf8'), 'dirty tracked completion\n');
    assert.equal(readFileSync(join(f.root, 'context', 'audits', 'verdict-integrity-latest.md'), 'utf8'), 'dirty tracked audit\n');
    assert.equal(readFileSync(join(f.root, '.orbit', 'runs', '5891.result.json'), 'utf8'), '{"dirty":"untracked"}\n');
  } finally { f.cleanup(); }
});

test('journal-write failure aborts before any working-tree mutation', async () => {
  const f = fixture();
  try {
    const result = await shelve(f, { writeJournal: () => { throw new Error('salvage directory is unwritable'); } });
    assert.equal(result.ok, false);
    assert.equal(result.mutationStarted, false);
    assert.match(result.error, /unwritable/);
    assert.equal(readFileSync(join(f.root, 'COMPLETION_LOG.md'), 'utf8'), 'dirty tracked completion\n');
    assert.equal(readFileSync(join(f.root, '.orbit', 'runs', '5891.result.json'), 'utf8'), '{"dirty":"untracked"}\n');
  } finally { f.cleanup(); }
});

test('partial restore keeps the journal and logs its recoverable path', async () => {
  const f = fixture();
  try {
    const result = await shelve(f);
    const logs = [];
    const restored = restoreShelvedQueueChurn(f.root, result, {
      log: line => logs.push(line),
      restoreFile: () => { throw new Error('simulated disk write failure'); },
    });
    assert.equal(restored.ok, false);
    assert.equal(restored.journalPath, result.journalPath);
    assert.ok(existsSync(result.journalPath));
    assert.ok(logs.some(line => line.includes(result.journalPath)));
  } finally { f.cleanup(); }
});

test('an untracked churn file is removed only after parking and restored from the journal', async () => {
  const f = fixture();
  try {
    const result = await shelve(f);
    const untracked = join(f.root, '.orbit', 'runs', '5891.result.json');
    assert.equal(existsSync(untracked), false);
    const restored = restoreShelvedQueueChurn(f.root, result);
    assert.equal(restored.ok, true);
    assert.equal(readFileSync(untracked, 'utf8'), '{"dirty":"untracked"}\n');
  } finally { f.cleanup(); }
});

test('generated churn permits pull, restores exact content, and logs recovery once', async () => {
  const f = fixture();
  try {
    const before = new Map(f.files.map(file => [file, readFileSync(join(f.root, file))]));
    const logs = [];
    const result = await shelve(f, { log: line => logs.push(line) });
    assert.equal(result.ok, true);
    const pull = git(f.root, ['pull', '--rebase']);
    assert.equal(pull.status, 0, pull.stderr || pull.stdout);
    assert.equal(readFileSync(join(f.root, 'source.js'), 'utf8'), 'export const source = "upstream";\n');
    const restored = restoreShelvedQueueChurn(f.root, result);
    assert.equal(restored.ok, true);
    for (const [file, content] of before) assert.deepEqual(readFileSync(join(f.root, file)), content);
    assert.equal(logs.filter(line => line.includes(result.refName) && f.files.every(file => line.includes(file))).length, 1);
  } finally { f.cleanup(); }
});

test('a user-modified source file remains dirty and blocks pull after churn shelving', async () => {
  const f = fixture();
  try {
    writeFileSync(join(f.root, 'source.js'), 'export const source = "operator work";\n');
    const result = await shelve(f);
    assert.equal(result.ok, true);
    assert.match(git(f.root, ['status', '--short', '--', 'source.js']).stdout, /^ M source\.js/m);
    const pull = git(f.root, ['pull', '--rebase']);
    assert.notEqual(pull.status, 0);
    assert.match(`${pull.stdout}\n${pull.stderr}`, /unstaged changes|local changes/i);
    assert.equal(readFileSync(join(f.root, 'source.js'), 'utf8'), 'export const source = "operator work";\n');
  } finally { f.cleanup(); }
});
