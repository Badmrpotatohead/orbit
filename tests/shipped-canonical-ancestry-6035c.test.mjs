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

test('commit-bearing completion cannot ship without matching canonical ancestry evidence', async () => {
  const configDir = join(process.cwd(), '.tmp', `shipped-ancestry-6035c-${process.pid}`);
  await mkdir(configDir, { recursive: true });
  try {
    const result = await runQueueScript(configDir, `
      const db = queue.getDb();
      const runHash = 'a'.repeat(40);
      const otherHash = 'b'.repeat(40);
      const insert = (number, expectedOutcome = 'file_write', runCommit = null, method = null, integrated = null) => Number(db.prepare(\`
        INSERT INTO prompts
          (project, content, status, prompt_number, started_at, expected_outcome,
           finalization_evaluated_at, finalization_evaluation_source,
           run_commit_hash, integration_method, integrated_commit_hash)
        VALUES ('orbit', 'fixture', 'finalizing', ?, CURRENT_TIMESTAMP, ?,
                CURRENT_TIMESTAMP, 'test', ?, ?, ?)
      \`).run(number, expectedOutcome, runCommit, method, integrated).lastInsertRowid);
      const settle = (id, canonicalHash = null) => queue.applyCanonicalVerdict(id, {
        verdict: 'shipped',
        source: 'result_file_recovery',
        evidence: canonicalHash ? {
          commit: canonicalHash,
          canonicalVerdict: {
            terminalState: 'SHIPPED',
            commitEvidence: { attributed: true, reachable: true, hash: canonicalHash },
          },
        } : { writer: 'completion-finalization-coordinator', commit: null },
        terminalReason: canonicalHash ? {
          state: 'SHIPPED', headline: 'Verified', evidence: {
            canonicalVerdict: {
              terminalState: 'SHIPPED',
              commitEvidence: { attributed: true, reachable: true, hash: canonicalHash },
            },
          },
        } : { state: 'SHIPPED', headline: 'Completion file said completed', evidence: {} },
      });

      const noProof = insert('6035c-a', 'file_write', runHash, 'commits_already_reachable', otherHash);
      settle(noProof);
      const mismatched = insert('6035c-b', 'commit', runHash, 'fast_forward', runHash);
      settle(mismatched, otherHash);
      const matched = insert('6035c-c', 'commit', runHash, 'fast_forward', runHash);
      settle(matched, runHash);
      const cherryPicked = insert('6035c-d', 'commit', runHash, 'cherry_pick', otherHash);
      settle(cherryPicked, otherHash);
      const explicitNone = insert('6035c-e', 'none');
      settle(explicitNone);

      const legacyCommit = Number(db.prepare(\`
        INSERT INTO prompts
          (project, content, status, prompt_number, started_at, expected_outcome, run_commit_hash)
        VALUES ('orbit', 'fixture', 'completed', '6035c-f', CURRENT_TIMESTAMP, 'commit', ?)
      \`).run(runHash).lastInsertRowid);
      const legacyNone = Number(db.prepare(\`
        INSERT INTO prompts
          (project, content, status, prompt_number, started_at, expected_outcome)
        VALUES ('orbit', 'fixture', 'completed', '6035c-g', CURRENT_TIMESTAMP, 'none')
      \`).run().lastInsertRowid);
      queue.importLegacyTerminalVerdicts(db);

      const row = id => db.prepare('SELECT status, verdict, terminal_reason FROM prompts WHERE id = ?').get(id);
      console.log(JSON.stringify({
        noProof: row(noProof), mismatched: row(mismatched), matched: row(matched),
        cherryPicked: row(cherryPicked), explicitNone: row(explicitNone),
        legacyCommit: row(legacyCommit), legacyNone: row(legacyNone),
      }));
    `);

    assert.equal(result.noProof.verdict, 'partial');
    assert.equal(result.mismatched.verdict, 'partial');
    assert.equal(result.matched.verdict, 'shipped');
    assert.equal(result.cherryPicked.verdict, 'shipped');
    // Preserve the existing central gate behavior: a bare expected_outcome:none
    // declaration is not itself sufficient evidence to publish a verdict.
    assert.equal(result.explicitNone.verdict, null);
    assert.equal(result.legacyCommit.verdict, 'partial');
    assert.equal(JSON.parse(result.legacyCommit.terminal_reason).state, 'EVIDENCE_INCOMPLETE');
    assert.equal(result.legacyNone.verdict, 'shipped');
  } finally {
    await rm(configDir, { recursive: true, force: true });
  }
});
