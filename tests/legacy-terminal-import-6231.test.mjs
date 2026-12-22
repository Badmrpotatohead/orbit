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

test('legacy terminal import excludes live finalization and preserves legacy evidence', async () => {
  const configDir = join(process.cwd(), '.tmp', `legacy-terminal-import-6231-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const result = await runQueueScript(configDir, `
      const db = queue.getDb();
      // Make these fixtures older than the migration's first-run watermark.
      db.prepare(\`INSERT OR REPLACE INTO maintenance_sweep_watermarks
        (sweep_key, successful_at, project_heads_json)
        VALUES ('legacy-terminal-verdict-import-v2', '2099-01-01T00:00:00.000Z', '{}')\`).run();
      const insert = db.prepare(\`
        INSERT INTO prompts (project, content, status, report_status, started_at, expected_outcome, run_commit_hash, terminal_reason)
        VALUES ('orbit', 'fixture', ?, ?, '2026-01-01T00:00:00.000Z', 'commit', ?, ?)
      \`);
      const live = Number(insert.run('finalizing', 'Shipped', 'a'.repeat(40), null).lastInsertRowid);
      db.prepare(\`INSERT INTO run_integration_transactions
        (queue_row_id, project, canonical_ref, run_branch, run_commit_hash, observed_canonical_tip, state, created_at, updated_at)
        VALUES (?, 'orbit', 'master', 'run/live', ?, ?, 'applying', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')\`)
        .run(live, 'a'.repeat(40), 'b'.repeat(40));
      const legacy = Number(insert.run('completed', 'Shipped', 'c'.repeat(40), null).lastInsertRowid);
      const originalReason = JSON.stringify({ state: 'COMMITTED_NOT_PUSHED', headline: 'Finalizer evidence must survive', evidence: { publish: 'pending' } });
      const preserved = Number(insert.run('completed', 'Shipped', 'd'.repeat(40), originalReason).lastInsertRowid);
      queue.importLegacyTerminalVerdicts(db);
      const row = id => db.prepare('SELECT status, verdict, terminal_reason FROM prompts WHERE id = ?').get(id);
      console.log(JSON.stringify({ live: row(live), legacy: row(legacy), preserved: row(preserved), originalReason }));
    `);

    assert.equal(result.live.verdict, null);
    assert.equal(result.live.status, 'finalizing');
    assert.equal(result.legacy.verdict, 'partial');
    assert.equal(JSON.parse(result.legacy.terminal_reason).evidence.source, 'legacy-compatibility-import');
    assert.equal(result.preserved.verdict, 'partial');
    assert.equal(result.preserved.terminal_reason, result.originalReason);
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});

test('legacy compatibility repair promotes only commits reachable from canonical master', async () => {
  const configDir = join(process.cwd(), '.tmp', `legacy-terminal-repair-6231-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const result = await runQueueScript(configDir, `
      const db = queue.getDb();
      const stub = JSON.stringify({
        state: 'EVIDENCE_INCOMPLETE',
        headline: 'Legacy completion is awaiting canonical commit verification.',
        evidence: { source: 'legacy-compatibility-import', claimedVerdict: 'shipped' },
      });
      const insert = db.prepare(\`
        INSERT INTO prompts (project, content, status, report_status, verdict, terminal_reason, started_at, expected_outcome, integrated_commit_hash)
        VALUES ('orbit', 'fixture', 'partial', 'Partial', 'partial', ?, '2026-01-01T00:00:00.000Z', 'commit', ?)
      \`);
      const reachable = Number(insert.run(stub, '5b0a816fc8da62a5115f12c0df3dac6fcf0bf5e0').lastInsertRowid);
      const unreachable = Number(insert.run(stub, 'f'.repeat(40)).lastInsertRowid);
      const repair = queue.repairLegacyCompatibilityImportedVerdicts(db, {
        resolveProjectRoot: () => process.cwd(),
      });
      const row = id => db.prepare('SELECT verdict, status, terminal_reason, verdict_evidence FROM prompts WHERE id = ?').get(id);
      console.log(JSON.stringify({ repair, reachable: row(reachable), unreachable: row(unreachable) }));
    `);

    assert.equal(result.repair.repaired, 1);
    assert.equal(result.repair.unreachable, 1);
    assert.equal(result.reachable.verdict, 'shipped');
    assert.equal(JSON.parse(result.reachable.terminal_reason).evidence.commit, '5b0a816fc8da62a5115f12c0df3dac6fcf0bf5e0');
    assert.equal(JSON.parse(result.reachable.verdict_evidence).source, 'git_truth_reconciler');
    assert.equal(result.unreachable.verdict, 'partial');
    assert.equal(JSON.parse(result.unreachable.terminal_reason).evidence.source, 'legacy-compatibility-import');
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});
