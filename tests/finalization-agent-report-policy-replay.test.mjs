import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';

const execFileAsync = promisify(execFile);
const fixturePath = new URL('./fixtures/finalization/orbit-5450-q9596.json', import.meta.url);
const fixtureFsPath = fileURLToPath(fixturePath);

test('q9596 report ingestion is evidence-only before coordinator finalization', async () => {
  const fixture = JSON.parse(await readFile(fixturePath, 'utf8'));
  assert.equal(fixture.liveRow.id, 9596);
  assert.match(fixture.agentReport.rawDurableEntry, /PROMPT #5450/);
  assert.equal(fixture.agentReport.parsed.status, 'Shipped');
  assert.equal(fixture.agentReport.parsed.commit, '41cd1fab');

  const stateDir = await mkdtemp(join(tmpdir(), 'orbit-q9596-policy-replay-'));
  await writeFile(join(stateDir, 'config.json'), JSON.stringify({
    projects: {
      orbit_commit_only: { path: 'C:/fixture/orbit', gitPublish: { mode: 'commit-only' } },
      orbit_push_upstream: { path: 'C:/fixture/orbit', gitPublish: { mode: 'push-upstream' } },
    },
  }));

  const root = join(import.meta.dirname, '..');
  const localElectron = join(root, 'node_modules', 'electron', 'dist', 'electron.exe');
  const electronNode = existsSync(localElectron)
    ? localElectron
    : join(root, '..', '..', 'node_modules', 'electron', 'dist', 'electron.exe');
  const queueUrl = new URL('../src/queue.js', import.meta.url).href;
  const ingestionUrl = new URL('../src/completion-report-ingestion.js', import.meta.url).href;
  const script = `
    process.env.ORBIT_CONFIG_DIR = ${JSON.stringify(stateDir)};
    const fixture = JSON.parse(await (await import('node:fs/promises')).readFile(${JSON.stringify(fixtureFsPath)}, 'utf8'));
    const queue = await import(${JSON.stringify(queueUrl)});
    const ingestion = await import(${JSON.stringify(ingestionUrl)});
    await queue.initQueue();
    const db = queue.getDb();
    const verifiedCommit = fixture.runResult.commits[0].hash;
    const insert = db.prepare(\`
      INSERT INTO prompts (
        project, content, status, entry_type, prompt_number,
        authoritative_prompt_number, started_at, report_seen_at,
        reported_commit_hash, commit_verified_at, commit_verified_hash,
        error, stderr
      ) VALUES (?, ?, 'running', 'prompt', '5450', '5450', ?, ?, ?, ?, ?, 'stale failure', 'stale stderr')
    \`);
    const seed = (project) => Number(insert.run(
      project,
      '[Orbit] Prompt #5450 — q9596 policy replay',
      fixture.liveRow.started_at,
      fixture.liveRow.completed_at,
      fixture.agentReport.parsed.commit,
      fixture.liveRow.completed_at,
      verifiedCommit,
    ).lastInsertRowid);
    const decision = ingestion.buildReportIngestion({ report: fixture.agentReport.parsed });
    const replay = (project) => {
      const id = seed(project);
      const result = ingestion.applyAgentReportVerdict({ id, project }, decision, queue.setVerdict);
      const row = db.prepare('SELECT status, verdict, report_status, verdict_evidence, reported_commit_hash, commit_verified_hash, error, stderr, terminal_reason FROM prompts WHERE id = ?').get(id);
      return { result, row };
    };
    const output = {
      commitOnly: replay('orbit_commit_only'),
      pushUpstream: replay('orbit_push_upstream'),
    };
    process.stdout.write('REPLAY=' + JSON.stringify(output));
  `;

  try {
    const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
      cwd: root,
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      maxBuffer: 8 * 1024 * 1024,
    });
    const replay = JSON.parse(stdout.slice(stdout.lastIndexOf('REPLAY=') + 7));

    for (const result of [replay.commitOnly, replay.pushUpstream]) {
      assert.equal(result.result.deferred, true);
      assert.equal(result.row.status, 'running');
      assert.equal(result.row.verdict, null);
      assert.equal(result.row.report_status, null);
      assert.equal(result.row.verdict_evidence, null);
      assert.equal(result.row.reported_commit_hash, '41cd1fab');
      assert.equal(result.row.commit_verified_hash, fixture.runResult.commits[0].hash);
    }
  } finally {
    await rm(stateDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 20 });
  }
});
