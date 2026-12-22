import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ensureCompletionRegistrationSchema,
  registerCompletionRecord,
} from '../src/completion-registration.js';
import { resetSharedPromptEvidenceCacheForTests } from '../src/prompt-number-repo-floor.js';

const COMMIT = 'a'.repeat(40);

function createDb() {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE prompts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      project TEXT NOT NULL,
      prompt_number TEXT,
      status TEXT NOT NULL,
      reported_commit_hash TEXT,
      commit_verified_hash TEXT
    );
  `);
  ensureCompletionRegistrationSchema(db);
  return db;
}

function result(status = 0, stdout = '', stderr = '') {
  return { status, stdout, stderr, error: null };
}

test('slow completion Git evidence leaves timers responsive and performs no dry-run mutation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-completion-offloop-'));
  const db = createDb();
  resetSharedPromptEvidenceCacheForTests();
  try {
    mkdirSync(join(root, '.git', 'refs', 'heads'), { recursive: true });
    writeFileSync(join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    writeFileSync(join(root, '.git', 'refs', 'heads', 'main'), `${COMMIT}\n`, 'utf8');

    const calls = [];
    const slowGit = async (args) => {
      calls.push([...args]);
      await new Promise((resolve) => setTimeout(resolve, 35));
      if (args[0] === 'show') {
        return result(0, `${COMMIT}\x00[Orbit] Prompt #7000 — slow registration\x002026-08-31T00:00:00Z\n`);
      }
      if (args[0] === 'cat-file' || args[0] === 'merge-base') return result(0);
      if (args[0] === 'log') return result(0, `${COMMIT}\x1f[Orbit] Prompt #7000 — slow registration\n`);
      return result(1, '', `unexpected git command: ${args.join(' ')}`);
    };

    let timerTicks = 0;
    const heartbeat = setInterval(() => { timerTicks += 1; }, 5);
    let registration;
    try {
      registration = await registerCompletionRecord({
        db,
        project: 'orbit',
        projectPath: root,
        promptLabel: '7000',
        status: 'shipped',
        summary: 'slow registration',
        commitHash: COMMIT,
        apply: false,
        featureOverride: true,
        projectConfig: {
          path: root,
          canonicalBranch: 'main',
          gitPublish: { mode: 'disabled' },
        },
        runGit: slowGit,
        logFn: () => {},
      });
    } finally {
      clearInterval(heartbeat);
    }

    assert.equal(registration.action, 'propose');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM completion_registrations').get().count, 0);
    assert.ok(timerTicks >= 8, `slow Git evidence blocked the event loop (timer ticks=${timerTicks})`);
    assert.ok(calls.some((args) => args[0] === 'show'), 'commit identity must be inspected');
    assert.ok(calls.some((args) => args[0] === 'cat-file'), 'commit existence must be inspected');
    assert.ok(calls.some((args) => args[0] === 'merge-base'), 'canonical reachability must be inspected');
    assert.ok(calls.some((args) => args[0] === 'log'), 'shared prompt-number history must be inspected');
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('shipped registration rechecks publication after shared evidence and fails before DB mutation', async () => {
  const db = createDb();
  const evidenceOrder = [];
  try {
    await assert.rejects(registerCompletionRecord({
      db,
      project: 'orbit',
      projectPath: 'C:\\fixture\\orbit',
      promptLabel: '7001',
      status: 'shipped',
      summary: 'must remain unregistered',
      commitHash: COMMIT,
      featureOverride: true,
      projectConfig: { gitPublish: { mode: 'push-upstream', remote: 'origin', branch: 'master' } },
      runGit: async (args) => args[0] === 'show'
        ? result(0, `${COMMIT}\x00[Orbit] Prompt #7001 — must remain unregistered\x002026-08-31T00:00:00Z\n`)
        : result(0),
      inspectPublishState: async () => {
        evidenceOrder.push('publish');
        return {
          state: 'REMOTE_STATUS_UNKNOWN',
          local: { exists: true, reachableFromHead: true },
        };
      },
      readSharedPromptEvidence: async () => {
        evidenceOrder.push('shared');
        await new Promise(resolve => setTimeout(resolve, 10));
        return { labels: [], observations: [] };
      },
      logFn: () => {},
    }), /upstream reachability is REMOTE_STATUS_UNKNOWN/i);
    assert.deepEqual(evidenceOrder, ['shared', 'publish'], 'publish reachability must be the final awaited evidence phase');
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM completion_registrations').get().count, 0);
  } finally {
    db.close();
  }
});

test('completion registration production path has no synchronous child process and every API caller awaits', () => {
  const completion = readFileSync(new URL('../src/completion-registration.js', import.meta.url), 'utf8');
  const queue = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
  const tools = readFileSync(new URL('../src/tools.js', import.meta.url), 'utf8');
  const mcp = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
  const reconcile = readFileSync(new URL('../scripts/reconcile-completions.mjs', import.meta.url), 'utf8');

  assert.doesNotMatch(completion, /\b(?:spawnSync|execFileSync|execSync|inspectCommitPublishStateSync)\b/);
  assert.match(completion, /export async function registerCompletionRecord\(/);
  assert.match(completion, /runGitInWorker\(projectPath, args/);
  assert.match(completion, /commit = await inspectCompletionCommit\(/);
  assert.match(completion, /\? await inspectPublishState\(\{/);
  assert.match(completion, /const sharedHistory = await readSharedPromptEvidence\(/);
  assert.match(completion, /const result = await registerCompletionRecord\(\{/);

  assert.match(queue, /export async function registerCompletionRecord[\s\S]*?const result = await registerCompletionRecordInStore\(/);
  assert.match(queue, /export async function reconcileCompletionHistory[\s\S]*?const result = await reconcileCompletionHistoryInStore\(/);
  assert.match(tools, /return await queueRegisterCompletionRecord\(\{/);
  assert.match(mcp, /const result = await queueRegisterCompletionRecord\(\{/);
  assert.match(tools, /source: 'orbit_register_completion',[\s\S]*?projectConfig: project,/);
  assert.match(mcp, /source: 'orbit_register_completion',[\s\S]*?projectConfig: project,/);
  assert.match(reconcile, /repair = await repairGitReconcilerRegistrations\(/);
  assert.match(reconcile, /report = await reconcileCompletionHistory\(/);
  assert.match(reconcile, /report = await reconcileStore\(/);
  assert.match(reconcile, /projectPath: project\.path,\s*projectConfig: project,/);
});
