import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { electronBinary } from '../tests/helpers/electron-binary.mjs';

const execFileAsync = promisify(execFile);
const electronNode = electronBinary;
const queueUrl = new URL('../src/queue.js', import.meta.url).href;

async function runElectronScript(script) {
  const { stdout } = await execFileAsync(
    electronNode,
    ['--input-type=module', '--eval', script],
    {
      cwd: process.cwd(),
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
    },
  );
  return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
}

function sourceFilesUnder(root) {
  const files = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) files.push(...sourceFilesUnder(path));
    else if (/\.(?:js|mjs|cjs)$/.test(entry.name)) files.push(path);
  }
  return files;
}

test('hostile terminal transition orderings preserve one canonical verdict vocabulary', async () => {
  const configDir = join(process.cwd(), '.tmp', `verdict-invariant-${process.pid}-${Date.now()}`);
  await mkdir(configDir, { recursive: true });
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    await queue.initQueue();
    const db = queue.getDb();
    const id = db.prepare(\`INSERT INTO prompts (project, content, status, prompt_number)
      VALUES ('orbit', 'fixture', 'running', '5328-orderings')\`).run().lastInsertRowid;
    queue.setVerdict(id, 'shipped', { source: 'git_commit', evidence: { commit: 'abc1234' } });
    queue.setVerdict(id, 'failed', { source: 'stall_sweep', evidence: { sweep: 'zombie' } });
    queue.updateStatus(id, 'pending'); // hostile requeue after shipped: refused
    queue.clearVerdict(id, 'explicit fixture requeue');
    queue.updateStatus(id, 'failed', 'fixture failure');
    queue.setVerdict(id, 'partial', { source: 'agent_report', evidence: { report: 'late' } });
    queue.setVerdict(id, 'shipped', { source: 'git_commit', evidence: { commit: 'def5678' } });
    queue.setVerdict(id, 'failed', { source: 'stall_sweep', evidence: { sweep: 'late' } });
    const row = db.prepare('SELECT verdict, status, report_status FROM prompts WHERE id = ?').get(id);
    const result = {
      row,
      resolved: queue.resolveVerdict(row),
      breaches: queue.findVerdictInvariantBreaches(),
    };
    db.close();
    process.stdout.write(JSON.stringify(result));
  `;
  try {
    const result = await runElectronScript(script);
    assert.deepEqual(result.row, { verdict: 'shipped', status: 'completed', report_status: 'Shipped' });
    assert.equal(result.resolved, 'shipped');
    assert.deepEqual(result.breaches, []);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('git-evidenced shipped survives a stall-sweep failed write in row, resolver, and failed filter', async () => {
  const configDir = join(process.cwd(), '.tmp', `verdict-regression-5291-${process.pid}-${Date.now()}`);
  await mkdir(configDir, { recursive: true });
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    await queue.initQueue();
    const db = queue.getDb();
    const id = db.prepare(\`INSERT INTO prompts (project, content, status, prompt_number)
      VALUES ('orbit', 'fixture', 'running', '5291-regression')\`).run().lastInsertRowid;
    queue.setVerdict(id, 'shipped', { source: 'git_commit', evidence: { commit: 'abc1234' } });
    queue.setVerdict(id, 'failed', { source: 'stall_sweep', evidence: { sweep: 'zombie' } });
    const row = db.prepare('SELECT id, verdict, status, report_status FROM prompts WHERE id = ?').get(id);
    const failedRows = db.prepare(\"SELECT id FROM prompts WHERE status = 'failed'\").all();
    db.close();
    process.stdout.write(JSON.stringify({ row, resolved: queue.resolveVerdict(row), failedRows }));
  `;
  try {
    const result = await runElectronScript(script);
    assert.equal(result.row.status, 'completed');
    assert.equal(result.row.report_status, 'Shipped');
    assert.equal(result.resolved, 'shipped');
    assert.equal(result.failedRows.some((row) => row.id === result.row.id), false);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('a contradictory row in an isolated DB copy is detected and emits the loud invariant log', async () => {
  const configDir = join(process.cwd(), '.tmp', `verdict-copy-${process.pid}-${Date.now()}`);
  await mkdir(configDir, { recursive: true });
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    const queue = await import(${JSON.stringify(queueUrl)});
    await queue.initQueue();
    const db = queue.getDb();
    const id = db.prepare(\`INSERT INTO prompts (project, content, status, prompt_number, verdict, report_status)
      VALUES ('orbit', 'copy-only fixture', 'failed', '5328-copy', 'shipped', 'not-a-verdict')\`).run().lastInsertRowid;
    const logs = [];
    const breaches = queue.reportVerdictInvariantBreaches({ reason: 'copy-test', logFn: (line) => logs.push(line) });
    db.close();
    process.stdout.write(JSON.stringify({ id, breaches, logs }));
  `;
  try {
    const result = await runElectronScript(script);
    assert.equal(result.breaches.length, 1);
    assert.equal(result.breaches[0].id, result.id);
    assert.match(result.logs.join('\n'), /ORBIT_VERDICT_INVARIANT_BREACH.*copy-test.*row_ids=/);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('no direct terminal SQL writer exists outside src/queue.js (#5314 audit exceptions are explicit)', () => {
  const root = join(process.cwd(), 'src');
  const queuePath = join(root, 'queue.js');
  const allowlisted = new Set(); // #5314 audit: no remaining direct terminal SQL exceptions.
  const violations = [];
  for (const file of sourceFilesUnder(root)) {
    if (file === queuePath || allowlisted.has(file)) continue;
    const source = readFileSync(file, 'utf8');
    const updates = source.match(/UPDATE\s+prompts\s+SET[\s\S]{0,900}?(?:`|['"])/gi) || [];
    for (const sql of updates) {
      if (/\breport_status\s*=/i.test(sql)
        || /\bstatus\s*=\s*['"](?:completed|partial|failed)['"]/i.test(sql)) {
        violations.push(`${file}: ${sql.slice(0, 160).replace(/\s+/g, ' ')}`);
      }
    }
  }
  assert.deepEqual(violations, []);
});
