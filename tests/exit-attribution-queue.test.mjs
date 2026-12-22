import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

async function runQueueScript(configDir, source) {
  const electronNode = join(process.cwd(), 'node_modules', 'electron', 'dist', 'electron.exe');
  const queueUrl = new URL('../src/queue.js', import.meta.url).href;
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    await queue.initQueue();
    ${source}
  `;
  const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
    cwd: process.cwd(),
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    maxBuffer: 4 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
}

test('a run that exits with a commit and unknown Git truth becomes explicitly unresolved without a waiting state', async () => {
  const configDir = join(process.cwd(), '.tmp', `exit-attr-commit-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const result = await runQueueScript(configDir, `
      const db = queue.getDb();
      const hash = 'fe0b17aa2ebb513555c02880cf5fb6854563f296';
      const settledAt = '2026-08-15T23:00:00.000Z';
      const id = Number(db.prepare("INSERT INTO prompts (project, content, status, prompt_number, started_at, expected_outcome) VALUES ('orbit', 'exit commit fixture', 'running', '6416', CURRENT_TIMESTAMP, 'commit')").run().lastInsertRowid);
      db.exec("CREATE TEMP TABLE exit_writes (status TEXT, verdict TEXT, completed_at TEXT, commit_hash TEXT); CREATE TEMP TRIGGER capture_exit_write AFTER UPDATE OF status ON prompts BEGIN INSERT INTO exit_writes VALUES (NEW.status, NEW.verdict, NEW.completed_at, NEW.commit_verified_hash); END;");
      const written = queue.beginCompletionFinalization(id, { processEnded: true, attributedCommit: hash, startedAt: settledAt });
      const row = db.prepare('SELECT status, verdict, completed_at, commit_verified_hash FROM prompts WHERE id = ?').get(id);
      const writes = db.prepare('SELECT * FROM exit_writes').all();
      process.stdout.write(JSON.stringify({ written, row, writes }));
    `);
    assert.notEqual(result.row.status, 'finalizing');
    assert.notEqual(result.row.status, 'finalizing_blocked');
    assert.equal(result.row.status, 'evidence_incomplete');
    assert.equal(result.row.verdict, 'evidence_incomplete');
    assert.equal(result.row.completed_at, '2026-08-15T23:00:00.000Z');
    assert.equal(result.row.commit_verified_hash, 'fe0b17aa2ebb513555c02880cf5fb6854563f296');
    assert.deepEqual(result.writes, [{
      status: 'evidence_incomplete',
      verdict: 'evidence_incomplete',
      completed_at: '2026-08-15T23:00:00.000Z',
      commit_hash: 'fe0b17aa2ebb513555c02880cf5fb6854563f296',
    }]);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('a run that exits without a commit records the no-commit reason and never waits', async () => {
  const configDir = join(process.cwd(), '.tmp', `exit-attr-none-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const result = await runQueueScript(configDir, `
      const db = queue.getDb();
      const settledAt = '2026-08-15T23:01:00.000Z';
      const id = Number(db.prepare("INSERT INTO prompts (project, content, status, prompt_number, started_at, expected_outcome) VALUES ('orbit', 'exit none fixture', 'running', '6416', CURRENT_TIMESTAMP, 'commit')").run().lastInsertRowid);
      db.exec("CREATE TEMP TABLE exit_writes (status TEXT, verdict TEXT, completed_at TEXT, reason TEXT); CREATE TEMP TRIGGER capture_exit_write AFTER UPDATE OF status ON prompts BEGIN INSERT INTO exit_writes VALUES (NEW.status, NEW.verdict, NEW.completed_at, NEW.terminal_reason); END;");
      const written = queue.beginCompletionFinalization(id, { processEnded: true, startedAt: settledAt });
      const row = db.prepare('SELECT status, verdict, report_status, terminal_reason, completed_at FROM prompts WHERE id = ?').get(id);
      const writes = db.prepare('SELECT * FROM exit_writes').all();
      process.stdout.write(JSON.stringify({ written, row, writes }));
    `);
    assert.notEqual(result.row.status, 'finalizing');
    assert.notEqual(result.row.status, 'evidence_incomplete');
    assert.equal(result.row.verdict, 'failed');
    assert.equal(result.row.status, 'failed');
    assert.notEqual(result.row.status, 'completed');
    assert.notEqual(result.row.report_status, 'Shipped');
    assert.match(String(result.row.terminal_reason || ''), /no-attributable-commit-at-exit|ATTRIBUTION_NONE/);
    assert.equal(result.row.completed_at, '2026-08-15T23:01:00.000Z');
    assert.equal(result.writes.length, 1);
    assert.equal(result.writes[0].status, 'failed');
    assert.match(result.writes[0].reason, /no-attributable-commit-at-exit/);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('recurring lifecycle recheck does not rewrite updated_at on a settled row', async () => {
  const configDir = join(process.cwd(), '.tmp', `exit-attr-idle-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const result = await runQueueScript(configDir, `
      const db = queue.getDb();
      const id = Number(db.prepare("INSERT INTO prompts (project, content, status, prompt_number, started_at, verdict, report_status, completed_at) VALUES ('orbit', 'idle fixture', 'completed', '6416', CURRENT_TIMESTAMP, 'shipped', 'Shipped', CURRENT_TIMESTAMP)").run().lastInsertRowid);
      const before = db.prepare('SELECT updated_at FROM prompts WHERE id = ?').get(id).updated_at;
      queue.scheduleLifecycleRecheck(id, { nextRecheckAt: new Date().toISOString(), incrementReap: true });
      const mid = db.prepare('SELECT updated_at FROM prompts WHERE id = ?').get(id).updated_at;
      queue.scheduleLifecycleRecheck(id, { nextRecheckAt: new Date().toISOString(), incrementReap: true });
      const after = db.prepare('SELECT updated_at FROM prompts WHERE id = ?').get(id).updated_at;
      process.stdout.write(JSON.stringify({ before, mid, after }));
    `);
    assert.equal(result.mid, result.before);
    assert.equal(result.after, result.before);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});
