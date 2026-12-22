import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';

const testDir = join(tmpdir(), `orbit-verified-ownership-${randomUUID()}`);
mkdirSync(testDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = testDir;
// 21c41c53a ("config: refuse to default the projects root in a sandbox run")
// made resolveCanonicalProjectsRoot throw whenever ORBIT_CONFIG_DIR points
// somewhere other than ~/.orbit and no projectsRoot is configured — a sandbox
// run silently resolving to the real ~/Projects had already written into and
// git-committed inside a real user project. Every assignAndEnqueue below goes
// through loadConfig via the prompt-number authority, so this fixture must
// declare a sandbox-only projectsRoot the same way the launcher does. Without
// it the suite dies with PROMPT_NUMBER_AUTHORITY_EVIDENCE_UNAVAILABLE.
writeFileSync(join(testDir, 'config.json'), JSON.stringify({
  projectsRoot: testDir,
  projects: {
    fixture: { path: testDir },
    sequence: { path: testDir },
    legacy: { path: testDir },
  },
}));

const queue = await import('../src/queue.js');
const { parseCompletionReport } = await import('../src/completion-log.js');
const { toViewEntry } = await import('../src/completion-projection.js');
await queue.initQueue();
const db = queue.getDb();

process.on('exit', () => {
  try { rmSync(testDir, { recursive: true, force: true }); } catch {}
});
function insertRun({ project, promptNumber, identity }) {
  const inserted = queue.assignAndEnqueue(
    project,
    `[${project}] PROMPT #${promptNumber} — verified ownership fixture\ncomplexity: high`,
    null,
    'pending',
    null,
    { candidateFactory: () => promptNumber, expectedOutcome: 'commit' },
  );
  const metadata = {
    launchCwd: identity.projectRoot,
    canonicalRunIdentity: identity,
  };
  db.prepare(`
    UPDATE prompts
       SET prompt_number = ?, authoritative_prompt_number = ?, root_queue_row_id = id,
           initial_head = ?, metadata = ?, status = 'running', started_at = ?
     WHERE id = ?
  `).run(promptNumber, promptNumber, identity.baselineCommit, JSON.stringify(metadata), identity.startedAt, inserted.id);
  return inserted.id;
}

test('verified task commit atomically persists full run identity before terminal classification', () => {
  const commitHash = 'a'.repeat(40);
  const identity = {
    project: 'fixture',
    projectRoot: 'C:/fixture/project',
    queueRowId: null,
    promptNumber: '575',
    canonicalRef: 'refs/heads/main',
    baselineCommit: 'b'.repeat(40),
    sourceNode: 'FixtureNode',
    startedAt: '2026-07-18T03:00:00.000Z',
  };
  const rowId = insertRun({ project: 'fixture', promptNumber: '575', identity });
  db.prepare(`UPDATE prompts SET metadata = json_set(metadata, '$.canonicalRunIdentity.queueRowId', ?) WHERE id = ?`).run(rowId, rowId);

  const result = queue.setPtyCommitVerifiedSignal(rowId, {
    commitHash,
    verifiedAt: '2026-07-18T03:05:00.000Z',
  });
  assert.equal(result.ok, true);

  const ownership = db.prepare('SELECT * FROM prompt_commit_ownership WHERE queue_row_id = ?').get(rowId);
  assert.equal(ownership.commit_hash, commitHash);
  assert.equal(ownership.project_root, identity.projectRoot);
  assert.equal(ownership.prompt_number, '575');
  assert.equal(ownership.source_node, identity.sourceNode);
  assert.equal(ownership.canonical_ref, identity.canonicalRef);
  assert.equal(ownership.baseline_commit, identity.baselineCommit);
  assert.equal(ownership.verification_source, 'verified-task-commit');
  assert.equal(ownership.verified_at, '2026-07-18T03:05:00.000Z');

  const row = db.prepare('SELECT commit_verified_hash, metadata FROM prompts WHERE id = ?').get(rowId);
  assert.equal(row.commit_verified_hash, commitHash);
  const association = JSON.parse(row.metadata).canonicalCommitAssociation;
  assert.equal(association.persisted, true);
  assert.equal(association.queueRowId, rowId);
  assert.equal(association.commitHash, commitHash);
  assert.equal(association.sourceNode, identity.sourceNode);
});

test('server persists an attributed commit before result parsing and final verdict classification', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const start = server.indexOf('async function _finalizeQueueStatusThroughGitVerdict');
  const end = server.indexOf('\n  // #2956 / #3980', start);
  const body = server.slice(start, end);
  const ownership = body.indexOf('queueSetPtyCommitVerifiedSignal(row.id');
  const resultBuild = body.indexOf('const resultObj = buildResult(');
  const finalizer = body.indexOf('const finalized = await finalizeRun(');
  assert.ok(ownership > 0);
  assert.ok(ownership < resultBuild);
  assert.ok(ownership < finalizer);
});

test('template-first parser failure and failed terminal row cannot erase verified ownership', () => {
  const commitHash = 'c'.repeat(40);
  const identity = {
    projectRoot: 'C:/fixture/project',
    canonicalRef: 'refs/heads/main',
    baselineCommit: 'd'.repeat(40),
    sourceNode: 'FixtureNode',
    startedAt: '2026-07-18T03:10:00.000Z',
  };
  const rowId = insertRun({ project: 'fixture', promptNumber: '575b', identity });
  assert.equal(queue.setPtyCommitVerifiedSignal(rowId, { commitHash }).ok, true);

  const leakedTemplateOnly = `<completion_report>\nSTATUS: [Shipped|Partial|Failed]\nSUMMARY: [what changed]`;
  parseCompletionReport(leakedTemplateOnly);
  db.prepare(`UPDATE prompts SET status = 'failed', error = 'report parse failed' WHERE id = ?`).run(rowId);

  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM prompt_commit_ownership WHERE queue_row_id = ? AND commit_hash = ?').get(rowId, commitHash).count, 1);
  assert.equal(db.prepare('SELECT commit_verified_hash FROM prompts WHERE id = ?').get(rowId).commit_verified_hash, commitHash);
});

test('full report-template, real-report, commit, exit, and shipped-display sequence stays attributed', () => {
  const commitHash = '9'.repeat(40);
  const identity = {
    projectRoot: 'C:/fixture/sequence', canonicalRef: 'refs/heads/main',
    baselineCommit: '8'.repeat(40), sourceNode: 'FixtureNode',
    promptNumber: '575c', startedAt: '2026-07-18T03:15:00.000Z',
  };
  const rowId = insertRun({ project: 'sequence', promptNumber: '575c', identity });
  const transcript = [
    '<completion_report>',
    'STATUS: [Shipped|Partial|Failed]',
    'SUMMARY: [what changed]',
    'FILES: [paths]',
    'COMMIT: [hash|none]',
    'NOTES: [notes]',
    '</completion_report>',
    '<completion_report>',
    'STATUS: Shipped',
    'SUMMARY: Implemented the requested work.',
    'FILES: src/feature.js',
    `COMMIT: ${commitHash}`,
    'NOTES: none',
    '</completion_report>',
  ].join('\n');
  const parsed = parseCompletionReport(transcript);
  assert.equal(parsed.report.COMMIT, commitHash);
  queue.setPtyReportSignal(rowId, { commitHash, status: 'shipped', summary: parsed.report.SUMMARY });
  assert.equal(queue.setPtyCommitVerifiedSignal(rowId, { commitHash }).ok, true);
  db.prepare(`UPDATE prompts SET status = 'completed', verdict = 'shipped', completed_at = CURRENT_TIMESTAMP WHERE id = ?`).run(rowId);

  const display = toViewEntry({
    number: '575c', queueRowId: rowId, status: 'completed', finalState: 'SHIPPED',
    commit: commitHash, hasImplementationCommit: true, source: 'queue-stub',
  });
  assert.match(display.status, /Shipped/i);
  assert.equal(db.prepare('SELECT queue_row_id FROM prompt_commit_ownership WHERE commit_hash = ?').get(commitHash).queue_row_id, rowId);
});

test('repeated verification is idempotent and a competing row cannot receive the signal', () => {
  const commitHash = 'e'.repeat(40);
  const identity = {
    projectRoot: 'C:/fixture/project', canonicalRef: 'refs/heads/main',
    baselineCommit: 'f'.repeat(40), sourceNode: 'FixtureNode',
    startedAt: '2026-07-18T03:20:00.000Z',
  };
  const ownerId = insertRun({ project: 'exclusive', promptNumber: '8001', identity });
  const otherId = insertRun({ project: 'exclusive', promptNumber: '8002', identity: { ...identity, startedAt: '2026-07-18T03:21:00.000Z' } });

  assert.equal(queue.setPtyCommitVerifiedSignal(ownerId, { commitHash }).ok, true);
  assert.equal(queue.setPtyCommitVerifiedSignal(ownerId, { commitHash }).ok, true);
  const conflict = queue.setPtyCommitVerifiedSignal(otherId, { commitHash });
  assert.equal(conflict.ok, false);
  assert.equal(conflict.code, 'ATTRIBUTION_CONFLICT');
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM prompt_commit_ownership WHERE project = ? AND commit_hash = ?').get('exclusive', commitHash).count, 1);
  assert.equal(db.prepare('SELECT commit_verified_hash FROM prompts WHERE id = ?').get(otherId).commit_verified_hash, null);
});

