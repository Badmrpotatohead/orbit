import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';

import { electronBinary } from '../tests/helpers/electron-binary.mjs';
import {
  normalizeLegacyVerdict,
  VERDICT_SOURCE_PRECEDENCE,
} from '../src/queue.js';

const execFileAsync = promisify(execFile);
const electronNode = electronBinary;
const queueUrl = new URL('../src/queue.js', import.meta.url).href;

async function runElectronScript(script) {
  const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
    cwd: process.cwd(),
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    maxBuffer: 4 * 1024 * 1024,
  });
  return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
}

test('legacy verdict normalization covers the audit vocabulary exactly', () => {
  const cases = [
    ['Shipped', 'shipped'],
    ['shipped', 'shipped'],
    ['completed', 'shipped'],
    ['Completed', 'shipped'],
    ['Partial', 'partial'],
    ['partial', 'partial'],
    ['Failed', 'failed'],
    ['failed', 'failed'],
    ['✅ Shipped', null],
    ['cleared_error', null],
    ['archived', null],
    ['cancelled', 'cancelled'],
    ['running', null],
    ['stalled', null],
    ['pending', null],
    ['none', null],
    ['Shipped\n' + 'transcript '.repeat(100), null],
    [null, null],
    [undefined, null],
  ];

  for (const [value, expected] of cases) {
    assert.equal(normalizeLegacyVerdict(value), expected, String(value));
  }
  assert.deepEqual(VERDICT_SOURCE_PRECEDENCE, [
    'manual', 'git_truth_reconciler', 'integration_evidence', 'git_commit',
    'phantom_reconcile', 'canonical_git_evidence', 'agent_report',
    'result_file_recovery', 'evidence_timeout', 'classifier', 'completion_log', 'stall_sweep',
  ]);
});

test('canonical verdict migration is additive, row-preserving, and idempotent on a queue.db copy', async () => {
  const root = join(process.cwd(), '.tmp', `verdict-migration-${process.pid}-${Date.now()}`);
  const sourceDir = join(root, 'source');
  const copyDir = join(root, 'copy');
  await mkdir(sourceDir, { recursive: true });
  await mkdir(copyDir, { recursive: true });

  const script = `
    import { copyFileSync } from 'node:fs';
    import { createRequire } from 'node:module';
    import { join } from 'node:path';
    const sourceDir = ${JSON.stringify(sourceDir)};
    const copyDir = ${JSON.stringify(copyDir)};
    const sourcePath = join(sourceDir, 'queue.db');
    const copyPath = join(copyDir, 'queue.db');
    process.env.ORBIT_CONFIG_DIR = copyDir;
    const require = createRequire(import.meta.url);
    const Database = require('better-sqlite3');
    const sourceDb = new Database(sourcePath);
    sourceDb.exec(\`CREATE TABLE prompts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      status TEXT NOT NULL,
      report_status TEXT
    )\`);
    sourceDb.prepare('INSERT INTO prompts (status, report_status) VALUES (?, ?)').run('completed', 'Partial');
    sourceDb.prepare('INSERT INTO prompts (status, report_status) VALUES (?, ?)').run('failed', 'Shipped');
    const sourceRows = sourceDb.prepare('SELECT * FROM prompts ORDER BY id').all();
    sourceDb.close();
    copyFileSync(sourcePath, copyPath);

    const queue = await import(${JSON.stringify(queueUrl)});
    const copiedDb = new Database(copyPath);
    const beforeCount = copiedDb.prepare('SELECT COUNT(*) AS count FROM prompts').get().count;
    const firstRun = queue.ensureCanonicalVerdictMigration(copiedDb);
    const afterFirstVersion = copiedDb.pragma('schema_version', { simple: true });
    const columns = copiedDb.prepare('PRAGMA table_info(prompts)').all().map(row => row.name);
    const rowsAfterFirst = copiedDb.prepare('SELECT * FROM prompts ORDER BY id').all();
    const secondRun = queue.ensureCanonicalVerdictMigration(copiedDb);
    const afterSecondVersion = copiedDb.pragma('schema_version', { simple: true });
    const afterCount = copiedDb.prepare('SELECT COUNT(*) AS count FROM prompts').get().count;
    copiedDb.close();
    process.stdout.write(JSON.stringify({
      sourceRows,
      rowsAfterFirst,
      beforeCount,
      afterCount,
      firstRun,
      secondRun,
      afterFirstVersion,
      afterSecondVersion,
      columns,
    }));
  `;

  try {
    const result = await runElectronScript(script);
    assert.equal(result.firstRun, true);
    assert.equal(result.secondRun, false);
    assert.equal(result.beforeCount, 2);
    assert.equal(result.afterCount, 2);
    assert.equal(result.afterSecondVersion, result.afterFirstVersion);
    assert.deepEqual(result.columns.slice(3), ['verdict', 'verdict_evidence', 'verdict_written_at', 'verdict_write_seq', 'verdict_rank', 'verdict_source_canonical']);
    assert.deepEqual(
      result.rowsAfterFirst.map(({ verdict, verdict_evidence, verdict_written_at, verdict_write_seq, verdict_rank, verdict_source_canonical, ...row }) => row),
      result.sourceRows,
    );
    assert.ok(result.rowsAfterFirst.every(row => row.verdict == null));
    assert.ok(result.rowsAfterFirst.every(row => row.verdict_evidence == null));
    assert.ok(result.rowsAfterFirst.every(row => row.verdict_written_at == null));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('setVerdict atomically persists failure evidence and rejects invalid values without writing', async () => {
  const configDir = join(process.cwd(), '.tmp', `verdict-setter-${process.pid}-${Date.now()}`);
  await mkdir(configDir, { recursive: true });

  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    await queue.initQueue();
    const db = queue.getDb();
    const inserted = db.prepare(\`
      INSERT INTO prompts (project, content, status, prompt_number, report_status)
      VALUES ('orbit', 'fixture', 'running', '5305-test', NULL)
    \`).run();
    const id = inserted.lastInsertRowid;
    const result = queue.setVerdict(id, 'failed', {
      evidence: { reason: 'fixture failure' },
      source: 'classifier',
    });
    const afterValid = db.prepare(\`
      SELECT verdict, verdict_evidence, verdict_written_at, status, report_status,
             terminal_reason, verdict_source
        FROM prompts WHERE id = ?
    \`).get(id);
    const validSnapshot = JSON.stringify(afterValid);

    let invalidVerdictError = null;
    try {
      queue.setVerdict(id, 'not-a-verdict', { evidence: 'classifier', source: 'classifier' });
    } catch (error) {
      invalidVerdictError = error.message;
    }
    const afterInvalidVerdict = db.prepare(\`
      SELECT verdict, verdict_evidence, verdict_written_at, status, report_status,
             terminal_reason, verdict_source
        FROM prompts WHERE id = ?
    \`).get(id);

    let longReportError = null;
    try {
      queue.applyCanonicalVerdict(id, {
        verdict: 'failed',
        evidence: 'classifier',
        source: 'classifier',
        reportStatus: 'x'.repeat(33),
      });
    } catch (error) {
      longReportError = error.message;
    }
    const afterLongReport = db.prepare(\`
      SELECT verdict, verdict_evidence, verdict_written_at, status, report_status,
             terminal_reason, verdict_source
        FROM prompts WHERE id = ?
    \`).get(id);
    db.close();
    process.stdout.write(JSON.stringify({
      resultChanged: result.changed,
      afterValid,
      validSnapshot,
      invalidVerdictError,
      afterInvalidVerdict,
      longReportError,
      afterLongReport,
    }));
  `;

  try {
    const result = await runElectronScript(script);
    assert.equal(result.resultChanged, true);
    assert.equal(result.afterValid.verdict, 'failed');
    const envelope = JSON.parse(result.afterValid.verdict_evidence);
    assert.equal(envelope.source, 'classifier');
    assert.equal(envelope.evidence.reason, 'fixture failure');
    assert.match(result.afterValid.verdict_written_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    assert.equal(result.afterValid.status, 'failed');
    assert.equal(result.afterValid.report_status, 'Failed');
    assert.equal(result.afterValid.verdict_source, 'inferred');
    assert.equal(JSON.parse(result.afterValid.terminal_reason).state, 'FAILED');
    assert.match(result.invalidVerdictError, /Invalid canonical verdict/);
    assert.equal(JSON.stringify(result.afterInvalidVerdict), result.validSnapshot);
    assert.match(result.longReportError, /exceeds 32 characters/);
    assert.equal(JSON.stringify(result.afterLongReport), result.validSnapshot);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('stall verdict is logged and cannot overwrite a canonical Partial decision', async () => {
  const configDir = join(process.cwd(), '.tmp', `verdict-precedence-${process.pid}-${Date.now()}`);
  await mkdir(configDir, { recursive: true });
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    await queue.initQueue();
    const db = queue.getDb();
    const id = db.prepare(\`INSERT INTO prompts (project, content, status, prompt_number)
      VALUES ('orbit', 'fixture', 'running', '5314-precedence')\`).run().lastInsertRowid;
    queue.setVerdict(id, 'partial', { source: 'git_commit', evidence: { reason: 'incomplete fixture' } });
    const dropped = queue.setVerdict(id, 'failed', { source: 'stall_sweep', evidence: { sweep: 'zombie' } });
    const row = db.prepare('SELECT verdict, status, report_status, verdict_evidence FROM prompts WHERE id = ?').get(id);
    const history = queue.getVerdictHistoryForRow(id);
    db.close();
    process.stdout.write(JSON.stringify({ dropped, row, history }));
  `;
  try {
    const result = await runElectronScript(script);
    assert.equal(result.dropped.dropped, true);
    assert.equal(result.dropped.changed, false);
    assert.equal(result.row.verdict, 'partial');
    assert.equal(result.row.status, 'partial');
    assert.equal(result.row.report_status, 'Partial');
    assert.equal(JSON.parse(result.row.verdict_evidence).source, 'git_commit');
    assert.ok(result.history.some(entry => {
      const detail = JSON.parse(entry.message);
      return detail.reason === 'agent-word-is-final' && detail.attemptedVerdict === 'failed'
        && detail.recordedVerdict === 'partial';
    }));
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('requeue refuses a canonical row until the reset path clears its verdict with history', async () => {
  const configDir = join(process.cwd(), '.tmp', `verdict-requeue-${process.pid}-${Date.now()}`);
  await mkdir(configDir, { recursive: true });
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    await queue.initQueue();
    const db = queue.getDb();
    const id = db.prepare(\`INSERT INTO prompts (project, content, status, prompt_number)
      VALUES ('orbit', 'fixture', 'running', '5314-requeue')\`).run().lastInsertRowid;
    queue.setVerdict(id, 'failed', { source: 'classifier', evidence: { reason: 'fixture' } });
    const refused = queue.updateStatus(id, 'pending');
    const beforeReset = db.prepare('SELECT verdict, status, report_status FROM prompts WHERE id = ?').get(id);
    queue.resetToPending(id);
    const afterReset = db.prepare(\`SELECT verdict, verdict_evidence, verdict_written_at, verdict_source,
      status, report_status, terminal_reason FROM prompts WHERE id = ?\`).get(id);
    const history = queue.getVerdictHistoryForRow(id);
    db.close();
    process.stdout.write(JSON.stringify({ refused, beforeReset, afterReset, history }));
  `;
  try {
    const result = await runElectronScript(script);
    assert.equal(result.refused, false);
    assert.deepEqual(result.beforeReset, { verdict: 'failed', status: 'failed', report_status: 'Failed' });
    assert.equal(result.afterReset.status, 'pending');
    for (const field of ['verdict', 'verdict_evidence', 'verdict_written_at', 'verdict_source', 'report_status', 'terminal_reason']) {
      assert.equal(result.afterReset[field], null, field);
    }
    assert.ok(result.history.some(entry => entry.message.includes('Verdict cleared for explicit requeue/retry')));
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('PTY report signal rejects a 5KB scan blob and stores only normalized terminal vocabulary', async () => {
  const configDir = join(process.cwd(), '.tmp', `verdict-pty-${process.pid}-${Date.now()}`);
  await mkdir(configDir, { recursive: true });
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    await queue.initQueue();
    const db = queue.getDb();
    const id = db.prepare(\`INSERT INTO prompts (project, content, status, prompt_number)
      VALUES ('orbit', 'fixture', 'running', '5314-pty')\`).run().lastInsertRowid;
    const blob = 'transcript '.repeat(500) + '✅ Shipped';
    queue.setPtyReportSignal(id, { status: blob, summary: 'raw scan' });
    const afterBlob = db.prepare('SELECT verdict, status, report_status, report_seen_at FROM prompts WHERE id = ?').get(id);
    queue.setPtyReportSignal(id, { status: 'Shipped', summary: 'done' });
    const afterValid = db.prepare('SELECT verdict, status, report_status, verdict_evidence FROM prompts WHERE id = ?').get(id);
    db.close();
    process.stdout.write(JSON.stringify({ afterBlob, afterValid, blobLength: blob.length }));
  `;
  try {
    const result = await runElectronScript(script);
    assert.ok(result.blobLength > 5000);
    assert.equal(result.afterBlob.verdict, null);
    assert.equal(result.afterBlob.status, 'running');
    assert.equal(result.afterBlob.report_status, null);
    assert.ok(result.afterBlob.report_seen_at);
    // Intake records the agent's word; only settlement can terminalize it.
    assert.equal(result.afterValid.verdict, null);
    assert.equal(result.afterValid.status, 'running');
    assert.equal(result.afterValid.report_status, 'Shipped');
    assert.equal(result.afterValid.verdict_evidence, null);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

function sourceFilesUnder(root) {
  const files = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...sourceFilesUnder(path));
    else if (/\.(?:js|mjs|cjs)$/.test(entry.name)) files.push(path);
  }
  return files;
}

test('terminal SQL stays in queue authority or documented projection and repair sites', () => {
  const queuePath = join(process.cwd(), 'src', 'queue.js');
  const files = [
    ...sourceFilesUnder(join(process.cwd(), 'src')),
    ...sourceFilesUnder(join(process.cwd(), 'scripts')),
  ].filter(path => path !== queuePath);
  const violations = [];
  for (const file of files) {
    let source = readFileSync(file, 'utf8');
    if (file === join(process.cwd(), 'src', 'verdict-heal.js')) {
      // Audited corrupt-report repair runs in the canonical writer transaction.
      source = source.replace("UPDATE prompts SET report_status = NULL WHERE id = ?", '');
    }
    if (file === join(process.cwd(), 'scripts', 'concurrent-launch-recovery-6801.mjs')) {
      // Standalone recovery stress fixture, using its own temporary database.
      source = source.replace("UPDATE prompts SET status = 'completed' WHERE id = ?", '');
    }
    if (file === join(process.cwd(), 'src', 'server.js')) {
      // Build siblings use provisional lifecycle projections before the group's
      // ship coordinator persists a verdict; these calls do not write verdict.
      source = source.replace("queueUpdateStatusRaw(row.id, 'failed', buildError, buildError)", '')
        .replace("queueUpdateStatusRaw(row.id, 'completed')", '')
        .replace("queueUpdateStatusRaw(row.id, 'failed', errorMessage, stderrJoined.slice(-5000))", '');
    }
    const sqlBlocks = source.match(/UPDATE\s+prompts[\s\S]{0,1200}?(?=\`\)|['"]\)|;)/gi) || [];
    for (const sql of sqlBlocks) {
      if (/\breport_status\s*=/i.test(sql)
          || /\bstatus\s*=\s*['"](?:completed|partial|failed)['"]/i.test(sql)) {
        violations.push(`${file}: ${sql.slice(0, 120).replace(/\s+/g, ' ')}`);
      }
    }
    if (/queueUpdateStatusRaw\([^\n]*(?:['"]completed['"]|['"]partial['"]|['"]failed['"])/.test(source)) {
      violations.push(`${file}: raw terminal updateStatus call`);
    }
  }
  assert.deepEqual(violations, []);
});
