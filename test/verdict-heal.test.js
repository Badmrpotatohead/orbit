import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { electronBinary } from '../tests/helpers/electron-binary.mjs';

const execFileAsync = promisify(execFile);
const electronNode = electronBinary;
const queueUrl = new URL('../src/queue.js', import.meta.url).href;
const healUrl = new URL('../src/verdict-heal.js', import.meta.url).href;

async function runElectronScript(script) {
  let stdout;
  try {
    ({ stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
    cwd: process.cwd(),
    windowsHide: true,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    maxBuffer: 8 * 1024 * 1024,
    // On macOS this child has been seen to never exit, which wedged its whole
    // batch in the release gate. Bound it so a hang is a reported test failure.
    timeout: 45000,
    killSignal: 'SIGKILL',
    }));
  } catch (error) {
    // The raw execFile error carries the whole script plus the child's stdout and
    // stderr. On macOS, node:test never finishes reporting an error that size and
    // the file wedges its batch. Report only the tail of the child's stderr.
    throw new Error(`verdict-heal child failed: ${String(error.stderr || error.message).slice(-1500)}`);
  }
  return JSON.parse(stdout.trim().split(/\r?\n/).at(-1));
}

test('verdict split heal covers every legacy class, quarantines blobs, and is idempotent', async () => {
  const configDir = join(process.cwd(), '.tmp', `verdict-heal-${process.pid}-${Date.now()}`);
  await mkdir(configDir, { recursive: true });
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(configDir)};
    process.env.ORBIT_SKIP_VERDICT_HEAL_STARTUP = '1';
    const queue = await import(${JSON.stringify(queueUrl)});
    const heal = await import(${JSON.stringify(healUrl)});
    await queue.initQueue();
    const db = queue.getDb();
    const blob = 'agent transcript\\n' + 'details '.repeat(900);
    const fixtures = [
      ['partial-shipped', 'partial', 'Shipped', null],
      ['completed-partial-lower', 'completed', 'partial', null],
      ['completed-partial-title', 'completed', 'Partial', null],
      ['partial-completed', 'partial', 'completed', JSON.stringify({ state: 'COMMITTED_LOCAL_UNPUSHED' })],
      ['failed-partial', 'failed', 'Partial', null],
      ['failed-shipped-git', 'failed', 'Shipped', null],
      ['completed-failed', 'completed', 'failed', null],
      ['partial-failed', 'partial', 'Failed', null],
      ['blob', 'completed', blob, JSON.stringify({ state: 'SHIPPED' })],
    ];
    const insert = db.prepare(\`INSERT INTO prompts
      (project, content, status, prompt_number, report_status, terminal_reason)
      VALUES ('orbit', ?, ?, ?, ?, ?)\`);
    const ids = {};
    let number = 7000;
    for (const fixture of fixtures) {
      const [name, status, reportStatus, terminalReason] = fixture;
      const result = insert.run(name, status, String(number++), reportStatus, terminalReason);
      ids[name] = Number(result.lastInsertRowid);
    }
    const resolveGit = row => row.id === ids['failed-shipped-git']
      ? { hash: '6e626bf123456789', shortHash: '6e626bf', remoteReachable: true }
      : null;
    const options = {
      db,
      setVerdict: queue.setVerdict,
      normalizeVerdict: queue.normalizeLegacyVerdict,
      projectPathResolver: () => ${JSON.stringify(configDir)},
      gitEvidenceResolver: resolveGit,
      now: () => '2026-07-16T12:00:00.000Z',
    };

    const before = db.prepare('SELECT id, status, report_status, verdict FROM prompts WHERE id >= ? ORDER BY id').all(Math.min(...Object.values(ids)));
    const dryRun = heal.healVerdictSplit({ ...options, dryRun: true });
    const auditExistsAfterDryRun = db.prepare(\`SELECT COUNT(*) AS count FROM sqlite_master
      WHERE type = 'table' AND name = 'prompt_verdict_heal_audit'\`).get().count;
    const afterDryRun = db.prepare('SELECT id, status, report_status, verdict FROM prompts WHERE id >= ? ORDER BY id').all(Math.min(...Object.values(ids)));
    const first = heal.healVerdictSplit(options);
    const afterFirst = db.prepare(\`SELECT id, status, report_status, verdict, verdict_evidence
      FROM prompts WHERE id >= ? ORDER BY id\`).all(Math.min(...Object.values(ids)));
    const audit = db.prepare('SELECT * FROM prompt_verdict_heal_audit ORDER BY prompt_row_id').all();
    const second = heal.healVerdictSplit(options);
    const remaining = heal.collectVerdictHealCandidates(db);
    db.close();
    process.stdout.write(JSON.stringify({
      blob,
      ids,
      before,
      dryRunCandidates: dryRun.candidates.length,
      dryRunCounts: dryRun.classCounts,
      auditExistsAfterDryRun,
      afterDryRun,
      firstCount: first.healedCount,
      afterFirst,
      audit,
      secondCount: second.healedCount,
      remaining: remaining.length,
    }));
    process.exit(0);
  `;

  try {
    const result = await runElectronScript(script);
    assert.equal(result.dryRunCandidates, 9);
    assert.equal(result.auditExistsAfterDryRun, 0);
    assert.deepEqual(result.afterDryRun, result.before);
    assert.equal(result.firstCount, 9);
    assert.equal(result.secondCount, 0);
    assert.equal(result.remaining, 0);
    assert.equal(result.audit.length, 9);
    assert.deepEqual(Object.values(result.dryRunCounts).sort(), [1, 1, 1, 1, 1, 1, 1, 1, 1]);

    const rows = new Map(result.afterFirst.map(row => [row.id, row]));
    const expected = {
      'partial-shipped': 'partial',
      'completed-partial-lower': 'shipped',
      'completed-partial-title': 'shipped',
      'partial-completed': 'partial',
      'failed-partial': 'partial',
      'failed-shipped-git': 'shipped',
      'completed-failed': 'partial',
      'partial-failed': 'partial',
      blob: 'shipped',
    };
    for (const [name, verdict] of Object.entries(expected)) {
      const row = rows.get(result.ids[name]);
      assert.equal(row.verdict, verdict, name);
      assert.equal(row.status, verdict === 'shipped' ? 'completed' : verdict, name);
      assert.equal(row.report_status, verdict === 'shipped' ? 'Shipped' : verdict === 'partial' ? 'Partial' : 'Failed', name);
    }

    const gitAudit = result.audit.find(row => row.prompt_row_id === result.ids['failed-shipped-git']);
    assert.equal(gitAudit.evidence, 'git:6e626bf');
    const blobAudit = result.audit.find(row => row.prompt_row_id === result.ids.blob);
    assert.equal(blobAudit.old_report_status, result.blob);
    assert.equal(blobAudit.evidence, 'blob_quarantined');
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});
