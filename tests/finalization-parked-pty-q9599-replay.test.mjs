import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import {
  hasAgentReportVerdict,
  resolveParkedPtyAgentExitCode,
} from '../src/completion-report-ingestion.js';

const execFileAsync = promisify(execFile);
const fixtureUrl = new URL('./fixtures/finalization/orbit-5453-q9599.json', import.meta.url);
const fixturePath = fileURLToPath(fixtureUrl);

test('q9599 safety-net report cannot terminalize before completion evidence', async () => {
  const fixture = JSON.parse(await readFile(fixtureUrl, 'utf8'));
  assert.equal(fixture.runResult.exitCode, 1, 'fixture preserves the bad PTY-shell result');
  assert.match(fixture.provenance.agentReport, /assistant final_answer/);
  assert.equal(fixture.agentReport.parsed.commit, 'f4f9dc18');

  const stateDir = await mkdtemp(join(tmpdir(), 'orbit-q9599-parked-replay-'));
  await writeFile(join(stateDir, 'config.json'), JSON.stringify({
    projects: {
      orbit: { path: 'C:/fixture/orbit', gitPublish: { mode: 'commit-only' } },
      orbit_race: { path: 'C:/fixture/orbit', gitPublish: { mode: 'commit-only' } },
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
    const fixture = JSON.parse(await (await import('node:fs/promises')).readFile(${JSON.stringify(fixturePath)}, 'utf8'));
    const queue = await import(${JSON.stringify(queueUrl)});
    const ingestion = await import(${JSON.stringify(ingestionUrl)});
    await queue.initQueue();
    const db = queue.getDb();
    const fullCommit = fixture.attributedCommit.hash;
    const seed = (project) => Number(db.prepare(\`
      INSERT INTO prompts (
        project, content, status, entry_type, prompt_number, authoritative_prompt_number,
        started_at, report_seen_at, reported_commit_hash, commit_verified_at,
        commit_verified_hash, error, stderr
      ) VALUES (?, ?, 'running', 'prompt', '5453', '5453', ?, ?, ?, ?, ?, 'stale shell failure', 'stale PTY stderr')
    \`).run(
      project,
      '[Orbit] Prompt #5453 — q9599 parked PTY replay',
      fixture.liveRow.started_at,
      fixture.runResult.timestamp,
      fixture.agentReport.parsed.commit,
      fixture.runResult.timestamp,
      fullCommit,
    ).lastInsertRowid);
    const decision = ingestion.buildReportIngestion({ report: fixture.agentReport.parsed });
    const select = id => db.prepare('SELECT status, verdict, report_status, verdict_evidence, reported_commit_hash, commit_verified_hash, error, stderr FROM prompts WHERE id = ?').get(id);

    const safetyFirstId = seed('orbit');
    const safetyFirst = await ingestion.ingestReportBeforeClassification({
      row: { id: safetyFirstId, project: 'orbit' },
      route: 'parked-pty-safety-net',
      ptyReport: fixture.agentReport.parsed,
      applyAgentReportVerdict: (row, value) => ingestion.applyAgentReportVerdict(row, value, queue.setVerdict),
    });

    const raceId = seed('orbit_race');
    queue.setVerdict(raceId, 'failed', { source: 'classifier', evidence: { writer: 'parked-pty-safety-net' }, error: 'PTY shell exited 1' });
    const correction = ingestion.applyAgentReportVerdict({ id: raceId, project: 'orbit_race' }, decision, queue.setVerdict);
    process.stdout.write('REPLAY=' + JSON.stringify({
      safetyFirst: { ingestion: safetyFirst, row: select(safetyFirstId) },
      race: { correction, row: select(raceId) },
    }));
  `;
  try {
    const { stdout } = await execFileAsync(electronNode, ['--input-type=module', '--eval', script], {
      cwd: root,
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      maxBuffer: 8 * 1024 * 1024,
    });
    const replay = JSON.parse(stdout.slice(stdout.lastIndexOf('REPLAY=') + 7));
    assert.equal(replay.safetyFirst.row.status, 'running');
    assert.equal(replay.safetyFirst.row.verdict, null);
    assert.equal(replay.safetyFirst.ingestion.applyResult.deferred, true);
    assert.equal(replay.safetyFirst.ingestion.skipClassifier, true);
    assert.equal(replay.race.row.status, 'finalizing');
    assert.equal(replay.race.row.verdict, null);
    assert.equal(replay.race.correction.deferred, true);
    assert.equal(replay.race.correction.changed, false);
  } finally {
    await rm(stateDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 20 });
  }
});

test('parked exit resolution prefers agent evidence over PTY shell code', () => {
  assert.deepEqual(resolveParkedPtyAgentExitCode({
    markerExitCode: 1,
    reportRecovered: true,
    attributedCommit: 'f4f9dc18',
  }), { ready: true, exitCode: 0, source: 'agent-report' });
  assert.deepEqual(resolveParkedPtyAgentExitCode({ markerExitCode: null }), {
    ready: false, exitCode: null, source: 'pending',
  });
});

test('agent_report evidence is recognized as projection-failure protected', () => {
  assert.equal(hasAgentReportVerdict({ verdict_evidence: JSON.stringify({ source: 'agent_report', evidence: {} }) }), true);
  assert.equal(hasAgentReportVerdict({ verdict_evidence: JSON.stringify({ source: 'classifier', evidence: {} }) }), false);
});
