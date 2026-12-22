import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import { FINDINGS_CAPTURE_INSTRUCTION, appendFindingsCaptureInstruction } from '../src/prompt-preamble.js';
import {
  FINDINGS_PTY_CHARACTER_CEILING,
  FINDINGS_PTY_SAFETY_MARGIN,
  prepareProjectFindingsBriefing,
  prepareProjectFindingsBriefingForMode,
  renderFindingsBriefing,
  selectProjectFindingsBriefingMode,
} from '../src/project-findings-briefing.js';
import { backfillProjectFindingsObservedCommits, ensureProjectFindingsSchema, searchProjectFindings } from '../src/project-findings.js';
import { composeQueuedAgentPrompt } from '../src/queued-prompt-composer.js';
import { computeProjectFindingsPilotSummary, getProjectFindingsActivityPage, recordProjectFindingsRunActivity } from '../src/project-findings-wiki.js';

const SCRATCH_ROOT = join(process.cwd(), '.orbit', 'tmp');

function git(cwd, args) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
}

function insertFinding(db, { id, assertion, scope = 'project', evidence, observedCommit }) {
  db.prepare(`INSERT INTO project_findings
    (id, project, assertion, detail, kind, scope, evidence, status, observed_commit, fingerprint)
    VALUES (?, 'orbit', ?, NULL, 'constraint', ?, ?, 'lead', ?, ?)`)
    .run(id, assertion, scope, JSON.stringify(evidence), observedCommit, `fingerprint-${id}`);
}

function repositoryFixture() {
  mkdirSync(SCRATCH_ROOT, { recursive: true });
  const root = mkdtempSync(join(SCRATCH_ROOT, 'findings-briefing-'));
  git(root, ['init', '--initial-branch=master']);
  git(root, ['config', 'user.email', 'findings@example.test']);
  git(root, ['config', 'user.name', 'Findings test']);
  mkdirSync(join(root, 'src'));
  writeFileSync(join(root, 'src', 'kept.js'), 'export const kept = true;\n');
  writeFileSync(join(root, 'src', 'bar.js'), 'export const bar = true;\n');
  writeFileSync(join(root, 'src', 'deleted.js'), 'export const removed = true;\n');
  git(root, ['add', 'src/kept.js', 'src/bar.js', 'src/deleted.js']);
  git(root, ['commit', '-m', 'initial']);
  const observedBeforeDelete = git(root, ['rev-parse', 'HEAD']);
  git(root, ['rm', 'src/deleted.js']);
  git(root, ['commit', '-m', 'delete stale evidence']);
  const master = git(root, ['rev-parse', 'HEAD']);
  git(root, ['checkout', '-b', 'feature/findings-lead']);
  writeFileSync(join(root, 'src', 'feature.js'), 'export const feature = true;\n');
  git(root, ['add', 'src/feature.js']);
  git(root, ['commit', '-m', 'feature-only']);
  const feature = git(root, ['rev-parse', 'HEAD']);
  git(root, ['checkout', 'master']);
  return { root, master, feature, observedBeforeDelete };
}

test('build-first: named prompt paths do not exclude a terms-only finding', async () => {
  const { root, master } = repositoryFixture();
  const db = new DatabaseSync(':memory:');
  try {
    ensureProjectFindingsSchema(db);
    insertFinding(db, {
      id: 'terms-only-id',
      assertion: 'amber lattice checksum survives dispatch.',
      observedCommit: master,
      evidence: [{ path: 'src/bar.js', commit: master }],
    });

    const briefing = await prepareProjectFindingsBriefing({
      db, project: 'orbit', runId: 76, canonicalRoot: root,
      promptText: 'Review COMPLETION_LOG.md and src/foo.js for the amber lattice checksum behavior.',
      basePromptCharacters: 1_000,
    });

    assert.match(briefing.block, /terms-only-id/);
    assert.deepEqual(briefing.record.includedIds, ['terms-only-id']);
    assert.equal(briefing.record.candidateCount, 1);
    assert.ok(briefing.record.terms.includes('amber'));
    assert.ok(briefing.record.terms.includes('lattice'));
    assert.ok(briefing.record.terms.includes('checksum'));
    assert.ok(!briefing.record.terms.includes('completion_log.md'));
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('findings search ranks path overlap after distinct term hits and rejects one-hit noise', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureProjectFindingsSchema(db);
    const rows = [
      ['terms-best', 'pre-push ledger gate is enforced.', [{ path: 'src/other.js', commit: 'a'.repeat(40) }]],
      ['path-best', 'pre-push ledger gate is enforced.', [{ path: 'src/foo.js', commit: 'a'.repeat(40) }]],
      ['one-hit', 'pre-push follows ordinary workflow.', [{ path: 'src/other.js', commit: 'a'.repeat(40) }]],
    ];
    for (const [id, assertion, evidence] of rows) insertFinding(db, { id, assertion, evidence, observedCommit: 'a'.repeat(40) });

    const metadata = {};
    const findings = searchProjectFindings(db, {
      project: 'orbit',
      query: 'Review COMPLETION_LOG.md and src/foo.js for the pre-push ledger gate.',
      paths: ['COMPLETION_LOG.md', 'src/foo.js'],
      metadata,
      limit: 10,
    });

    assert.deepEqual(findings.map(row => row.id), ['path-best', 'terms-best']);
    assert.equal(metadata.candidateCount, 2);
    assert.ok(!metadata.terms.includes('completion_log.md'));

    assert.deepEqual(searchProjectFindings(db, {
      project: 'orbit', query: 'dark theme tinting', limit: 10,
    }).map(row => row.id), []);

    const confirmed = 'confirmed-status';
    const lead = 'lead-status';
    insertFinding(db, {
      id: confirmed, assertion: 'suffixed prompt tags are blocked.',
      evidence: [{ path: 'src/status.js', commit: 'a'.repeat(40) }], observedCommit: 'a'.repeat(40),
    });
    insertFinding(db, {
      id: lead, assertion: 'suffixed prompt tags are blocked.',
      evidence: [{ path: 'src/status-other.js', commit: 'a'.repeat(40) }], observedCommit: 'a'.repeat(40),
    });
    db.prepare("UPDATE project_findings SET status = 'confirmed' WHERE id = ?").run(confirmed);
    assert.deepEqual(searchProjectFindings(db, {
      project: 'orbit', query: 'suffixed prompt tags blocked', limit: 10,
    }).map(row => row.id), [confirmed, lead]);
  } finally {
    db.close();
  }
});

test('boilerplate-only searches produce no terms or candidates', () => {
  const db = new DatabaseSync(':memory:');
  try {
    ensureProjectFindingsSchema(db);
    insertFinding(db, {
      id: 'boilerplate-finding', assertion: 'completion workflow notes.',
      evidence: [{ path: 'src/notes.js', commit: 'a'.repeat(40) }], observedCommit: 'a'.repeat(40),
    });
    const metadata = {};
    assert.deepEqual(searchProjectFindings(db, {
      project: 'orbit', query: 'orbit prompt complexity audit board depends_on failure conditions tests register completion commit files changed notes medium false',
      metadata,
    }), []);
    assert.deepEqual(metadata.terms, []);
    assert.equal(metadata.candidateCount, 0);
  } finally {
    db.close();
  }
});

test('observed commit evidence backfill is additive and idempotent', async () => {
  const { root, master } = repositoryFixture();
  const db = new DatabaseSync(':memory:');
  try {
    ensureProjectFindingsSchema(db);
    insertFinding(db, {
      id: 'backfill-id', assertion: 'backfill keeps its evidence commit.',
      evidence: [{ path: 'src/kept.js', commit: master.slice(0, 7) }], observedCommit: null,
    });
    insertFinding(db, {
      id: 'existing-id', assertion: 'existing observed commit is never overwritten.',
      evidence: [{ path: 'src/kept.js', commit: master }], observedCommit: 'a'.repeat(40),
    });

    const resolveCommit = async commit => commit === master.slice(0, 7) ? master : null;
    assert.deepEqual(await backfillProjectFindingsObservedCommits(db, { project: 'orbit', resolveCommit }), { resolved: 1, unresolved: 0 });
    assert.deepEqual(await backfillProjectFindingsObservedCommits(db, { project: 'orbit', resolveCommit }), { resolved: 0, unresolved: 0 });
    const backfilled = db.prepare('SELECT observed_commit, observed_commit_source FROM project_findings WHERE id = \'backfill-id\'').get();
    assert.equal(backfilled.observed_commit, master);
    assert.equal(backfilled.observed_commit_source, 'evidence-backfill');
    const existing = db.prepare('SELECT observed_commit, observed_commit_source FROM project_findings WHERE id = \'existing-id\'').get();
    assert.equal(existing.observed_commit, 'a'.repeat(40));
    assert.equal(existing.observed_commit_source, null);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('lazy briefing confirms landed evidence, preserves branch leads, and stales deleted paths with one briefing git session', async () => {
  const { root, master, feature, observedBeforeDelete } = repositoryFixture();
  const db = new DatabaseSync(':memory:');
  try {
    ensureProjectFindingsSchema(db);
    insertFinding(db, {
      id: 'confirmed-id', assertion: 'kept.js is a canonical fact.', observedCommit: master,
      evidence: [{ path: 'src/kept.js', commit: master }],
    });
    insertFinding(db, {
      id: 'lead-id', assertion: 'kept.js has a feature-branch lead.', scope: 'branch:feature/findings-lead', observedCommit: feature,
      evidence: [{ path: 'src/kept.js', commit: feature }],
    });
    insertFinding(db, {
      id: 'stale-id', assertion: 'deleted.js was removed.', observedCommit: observedBeforeDelete,
      evidence: [{ path: 'src/deleted.js', commit: observedBeforeDelete }],
    });
    insertFinding(db, {
      id: 'backfilled-id', assertion: 'kept.js can confirm from backfilled evidence.', observedCommit: null,
      evidence: [{ path: 'src/kept.js', commit: master }],
    });
    insertFinding(db, {
      id: 'prompt-only-id', assertion: 'review kept.js findings prompt number evidence stays an unverified lead.', observedCommit: null,
      evidence: [{ prompt_number: '11838' }],
    });
    await backfillProjectFindingsObservedCommits(db, {
      project: 'orbit',
      resolveCommit: async commit => commit === master ? master : null,
    });
    insertFinding(db, {
      id: 'ancestry-id', assertion: 'review ancestry findings confirm from path evidence.', observedCommit: null,
      evidence: [{ path: 'src/kept.js', commit: master }],
    });

    const briefing = await prepareProjectFindingsBriefing({
      db, project: 'orbit', runId: 77, canonicalRoot: root,
      promptText: 'Review prompt-only findings, src/kept.js, and src/deleted.js findings.', basePromptCharacters: 1_000,
    });

    assert.match(briefing.block, /Known facts:/);
    assert.match(briefing.block, /confirmed-id/);
    assert.match(briefing.block, /backfilled-id/);
    assert.match(briefing.block, /ancestry-id/);
    assert.match(briefing.block, /Unverified leads:/);
    assert.match(briefing.block, /lead-id \| scope: branch:feature\/findings-lead/);
    assert.match(briefing.block, /prompt-only-id \| scope: project/);
    assert.doesNotMatch(briefing.block, /stale-id/);
    assert.equal(db.prepare("SELECT status FROM project_findings WHERE id = 'confirmed-id'").get().status, 'confirmed');
    const backfilled = db.prepare("SELECT status, observed_commit_source FROM project_findings WHERE id = 'backfilled-id'").get();
    assert.equal(backfilled.status, 'confirmed');
    assert.equal(backfilled.observed_commit_source, 'evidence-backfill');
    const ancestry = db.prepare("SELECT status, observed_commit_source FROM project_findings WHERE id = 'ancestry-id'").get();
    assert.equal(ancestry.status, 'confirmed');
    assert.equal(ancestry.observed_commit_source, 'evidence-ancestry');
    const promptOnly = db.prepare("SELECT status FROM project_findings WHERE id = 'prompt-only-id'").get();
    assert.equal(promptOnly.status, 'lead');
    const stale = db.prepare("SELECT status, status_reason FROM project_findings WHERE id = 'stale-id'").get();
    assert.equal(stale.status, 'stale');
    assert.equal(stale.status_reason, `path missing at ${master}`);
    assert.deepEqual(new Set(briefing.record.includedIds), new Set(['ancestry-id', 'backfilled-id', 'confirmed-id', 'lead-id', 'prompt-only-id']));
    assert.equal(briefing.record.canonicalCommitChecked, master);
    assert.equal(db.prepare("SELECT brief_count FROM project_findings WHERE id = 'confirmed-id'").get().brief_count, 1);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('blob invalidation demotes rewritten confirmed findings, preserves leads, and records every check', async () => {
  const { root, master } = repositoryFixture();
  const db = new DatabaseSync(':memory:');
  try {
    writeFileSync(join(root, 'src', 'kept.js'), 'export const kept = false;\n');
    git(root, ['add', 'src/kept.js']);
    git(root, ['commit', '-m', 'rewrite cited content']);
    const head = git(root, ['rev-parse', 'HEAD']);
    const originalBlob = git(root, ['rev-parse', `${master}:src/kept.js`]);
    const unchangedBlob = git(root, ['rev-parse', `${master}:src/bar.js`]);
    const rewrittenBlob = git(root, ['rev-parse', `${head}:src/kept.js`]);
    assert.notEqual(originalBlob, rewrittenBlob);

    ensureProjectFindingsSchema(db);
    insertFinding(db, {
      id: 'rewritten-confirmed',
      assertion: 'rewritten kept content must be invalidated.',
      observedCommit: master,
      evidence: [
        { path: 'src/kept.js', commit: master },
        { path: 'src/bar.js', commit: master },
      ],
    });
    insertFinding(db, {
      id: 'rewritten-lead',
      assertion: 'rewritten kept content remains an unverified lead.',
      observedCommit: master,
      evidence: [{ path: 'src/kept.js', commit: master }],
    });
    db.prepare("UPDATE project_findings SET status = 'confirmed', checked_commit = ? WHERE id = 'rewritten-confirmed'").run(master);

    let briefingGitProcesses = 0;
    const { spawn } = await import('node:child_process');
    const briefing = await prepareProjectFindingsBriefing({
      db, project: 'orbit', runId: 81, canonicalRoot: root,
      promptText: 'Review src/kept.js rewritten content invalidation findings.', basePromptCharacters: 1_000,
      spawnImpl: (...args) => {
        briefingGitProcesses += 1;
        return spawn(...args);
      },
    });

    assert.equal(briefingGitProcesses, 1);
    const confirmed = db.prepare("SELECT status, status_reason FROM project_findings WHERE id = 'rewritten-confirmed'").get();
    assert.equal(confirmed.status, 'lead');
    assert.equal(confirmed.status_reason, `content changed since ${master}`);
    const lead = db.prepare("SELECT status, status_reason FROM project_findings WHERE id = 'rewritten-lead'").get();
    assert.equal(lead.status, 'lead');
    assert.equal(lead.status_reason, null);
    const event = db.prepare("SELECT action, reason, run_id FROM project_findings_events WHERE finding_id = 'rewritten-confirmed'").get();
    assert.equal(event.action, 'stale');
    assert.equal(event.reason, `content changed since ${master}`);
    assert.equal(event.run_id, 81);
    const checks = briefing.record.blobHashes.filter(check => check.path === 'src/kept.js');
    assert.equal(briefing.record.blobHashes.length, 3);
    assert.ok(checks.some(check => check.findingId === 'rewritten-confirmed' && check.checkedBlobHash === originalBlob && check.canonicalBlobHash === rewrittenBlob && check.changed));
    assert.ok(checks.some(check => check.findingId === 'rewritten-lead' && check.checkedBlobHash === originalBlob && check.canonicalBlobHash === rewrittenBlob && check.changed));
    assert.ok(briefing.record.blobHashes.some(check => check.findingId === 'rewritten-confirmed' && check.path === 'src/bar.js' && check.checkedBlobHash === unchangedBlob && check.canonicalBlobHash === unchangedBlob && !check.changed));
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('blob invalidation checks all cited paths, leaves unchanged confirmed content confirmed, and ignores prompt-only evidence', async () => {
  const { root, master } = repositoryFixture();
  const db = new DatabaseSync(':memory:');
  try {
    const keptBlob = git(root, ['rev-parse', `${master}:src/kept.js`]);
    const barBlob = git(root, ['rev-parse', `${master}:src/bar.js`]);
    ensureProjectFindingsSchema(db);
    insertFinding(db, {
      id: 'unchanged-confirmed',
      assertion: 'kept and bar content remains unchanged.',
      observedCommit: master,
      evidence: [
        { path: 'src/kept.js', commit: master },
        { path: 'src/bar.js', commit: master },
      ],
    });
    insertFinding(db, {
      id: 'prompt-only-blob-check',
      assertion: 'prompt-only evidence is not a blob check.',
      observedCommit: master,
      evidence: [{ prompt_number: '11839' }],
    });
    db.prepare("UPDATE project_findings SET status = 'confirmed', checked_commit = ? WHERE id = 'unchanged-confirmed'").run(master);

    const briefing = await prepareProjectFindingsBriefing({
      db, project: 'orbit', runId: 82, canonicalRoot: root,
      promptText: 'Review unchanged kept and bar content plus prompt-only blob check findings.', basePromptCharacters: 1_000,
    });

    assert.equal(db.prepare("SELECT status FROM project_findings WHERE id = 'unchanged-confirmed'").get().status, 'confirmed');
    assert.equal(db.prepare("SELECT status FROM project_findings WHERE id = 'prompt-only-blob-check'").get().status, 'lead');
    assert.deepEqual(briefing.record.blobHashes.map(check => check.path), ['src/kept.js', 'src/bar.js']);
    assert.deepEqual(briefing.record.blobHashes.map(check => check.checkedBlobHash), [keptBlob, barBlob]);
    assert.ok(briefing.record.blobHashes.every(check => check.changed === false));
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM project_findings_events WHERE finding_id = 'prompt-only-blob-check'").get().n, 0);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('rename detection updates evidence in one batched git query while deleted evidence still goes stale', async () => {
  const { root, master, observedBeforeDelete } = repositoryFixture();
  const db = new DatabaseSync(':memory:');
  try {
    git(root, ['mv', 'src/kept.js', 'src/moved.js']);
    git(root, ['commit', '-m', 'rename cited evidence']);
    const head = git(root, ['rev-parse', 'HEAD']);
    ensureProjectFindingsSchema(db);
    insertFinding(db, {
      id: 'renamed-confirmed',
      assertion: 'the moved file remains a canonical fact.',
      observedCommit: master,
      evidence: [{ path: 'src/kept.js', commit: master }],
    });
    db.prepare("UPDATE project_findings SET status = 'confirmed', checked_commit = ? WHERE id = 'renamed-confirmed'").run(master);
    insertFinding(db, {
      id: 'deleted-still-stale',
      assertion: 'the deleted file must not remain a fact.',
      observedCommit: observedBeforeDelete,
      evidence: [{ path: 'src/deleted.js', commit: observedBeforeDelete }],
    });

    let briefingGitProcesses = 0;
    const { spawn } = await import('node:child_process');
    const briefing = await prepareProjectFindingsBriefing({
      db, project: 'orbit', runId: 83, canonicalRoot: root,
      promptText: 'Review src/kept.js and src/deleted.js evidence.', basePromptCharacters: 1_000,
      spawnImpl: (...args) => {
        briefingGitProcesses += 1;
        return spawn(...args);
      },
    });

    assert.equal(briefingGitProcesses, 2, 'one cat-file session plus one batched rename query');
    const renamed = db.prepare("SELECT status, status_reason, evidence FROM project_findings WHERE id = 'renamed-confirmed'").get();
    assert.equal(renamed.status, 'confirmed');
    assert.equal(renamed.status_reason, null);
    assert.equal(JSON.parse(renamed.evidence)[0].path, 'src/moved.js');
    assert.ok(briefing.record.blobHashes.some(check => check.findingId === 'renamed-confirmed' && check.path === 'src/moved.js'));
    const renameEvent = db.prepare("SELECT action, reason, run_id FROM project_findings_events WHERE finding_id = 'renamed-confirmed'").get();
    assert.equal(renameEvent.action, 'stale');
    assert.equal(renameEvent.reason, 'path renamed src/kept.js -> src/moved.js');
    assert.equal(renameEvent.run_id, 83);
    const deleted = db.prepare("SELECT status, status_reason FROM project_findings WHERE id = 'deleted-still-stale'").get();
    assert.equal(deleted.status, 'stale');
    assert.equal(deleted.status_reason, `path missing at ${head}`);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('symbol resolution moves a finding path and preserves its status', async () => {
  const { root, master } = repositoryFixture();
  const db = new DatabaseSync(':memory:');
  try {
    rmSync(join(root, 'src', 'kept.js'));
    writeFileSync(join(root, 'src', 'moved-symbol.js'), 'export function kept() { return false; }\n');
    git(root, ['add', '-A']);
    git(root, ['commit', '-m', 'move symbol to a new file']);
    ensureProjectFindingsSchema(db);
    insertFinding(db, {
      id: 'symbol-moved',
      assertion: 'the kept symbol remains canonical after its file moved.',
      observedCommit: master,
      evidence: [{ symbol: 'kept', path: 'src/kept.js', commit: master }],
    });
    db.prepare("UPDATE project_findings SET status = 'confirmed', checked_commit = ? WHERE id = 'symbol-moved'").run(master);

    const briefing = await prepareProjectFindingsBriefing({
      db, project: 'orbit', runId: 84, canonicalRoot: root,
      promptText: 'Review the kept symbol in src/kept.js.', basePromptCharacters: 1_000,
      codeSearch: async ({ query, scope, project_slug }) => ({
        likelySymbols: [{ name: query, file: join(root, 'src', 'moved-symbol.js') }],
        scope,
        project_slug,
      }),
    });

    const moved = db.prepare("SELECT status, status_reason, evidence FROM project_findings WHERE id = 'symbol-moved'").get();
    assert.equal(moved.status, 'confirmed');
    assert.equal(moved.status_reason, null);
    assert.equal(JSON.parse(moved.evidence)[0].path, 'src/moved-symbol.js');
    assert.match(briefing.block, /symbol-moved/);
    assert.ok(briefing.record.blobHashes.some(check => check.findingId === 'symbol-moved' && check.path === 'src/moved-symbol.js'));
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('symbol resolution marks removed symbols stale, records ambiguity, and skips unavailable Memtrace', async () => {
  const { root, master } = repositoryFixture();
  const db = new DatabaseSync(':memory:');
  try {
    ensureProjectFindingsSchema(db);
    for (const [id, symbol] of [['symbol-removed', 'removed'], ['symbol-ambiguous', 'ambiguous'], ['symbol-unavailable', 'unavailable']]) {
      insertFinding(db, {
        id,
        assertion: `${symbol} symbol evidence must be checked.`,
        observedCommit: master,
        evidence: [{ symbol, path: 'src/kept.js', commit: master }],
      });
      db.prepare('UPDATE project_findings SET status = \'confirmed\', checked_commit = ? WHERE id = ?').run(master, id);
    }

    const briefing = await prepareProjectFindingsBriefing({
      db, project: 'orbit', runId: 85, canonicalRoot: root,
      promptText: 'Review removed ambiguous unavailable symbols in src/kept.js.', basePromptCharacters: 1_000,
      codeSearch: async ({ query }) => {
        if (query === 'removed') return { likelySymbols: [] };
        if (query === 'ambiguous') return { likelySymbols: [
          { name: query, file: join(root, 'src', 'kept.js'), symbol_id: 'one' },
          { name: query, file: join(root, 'src', 'bar.js'), symbol_id: 'two' },
        ] };
        return { unavailable: true, reason: 'daemon-not-ready' };
      },
    });

    const removed = db.prepare("SELECT status, status_reason FROM project_findings WHERE id = 'symbol-removed'").get();
    assert.equal(removed.status, 'stale');
    assert.equal(removed.status_reason, 'symbol removed');
    const ambiguous = db.prepare("SELECT status, status_reason FROM project_findings WHERE id = 'symbol-ambiguous'").get();
    assert.equal(ambiguous.status, 'confirmed');
    assert.equal(ambiguous.status_reason, null);
    const ambiguousEvent = db.prepare("SELECT reason FROM project_findings_events WHERE finding_id = 'symbol-ambiguous'").get();
    assert.equal(ambiguousEvent.reason, 'symbol resolution ambiguous: ambiguous');
    const unavailable = db.prepare("SELECT status, status_reason FROM project_findings WHERE id = 'symbol-unavailable'").get();
    assert.equal(unavailable.status, 'confirmed');
    assert.equal(unavailable.status_reason, null);
    assert.ok(briefing.record.blobHashes.every(check => check.canonicalBlobHash));
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('the PTY reserve drops findings before it can push a near-ceiling prompt over the ceiling', () => {
  const rendered = renderFindingsBriefing({
    basePromptCharacters: FINDINGS_PTY_CHARACTER_CEILING - FINDINGS_PTY_SAFETY_MARGIN,
    candidates: [{ id: 'near-limit', status: 'confirmed', scope: 'project', assertion: 'must not be added', evidence: [{ path: 'src/a.js', commit: 'a'.repeat(40) }] }],
  });
  assert.equal(rendered.block, '');
  assert.deepEqual(rendered.includedIds, []);
  assert.deepEqual(rendered.excludedForBudgetIds, ['near-limit']);
});

test('a findings-store failure degrades the prompt without blocking dispatch', async () => {
  const logs = [];
  const briefing = await prepareProjectFindingsBriefing({
    db: null, project: 'orbit', runId: 78, canonicalRoot: process.cwd(), promptText: 'anything', basePromptCharacters: 1_000,
    logger: line => logs.push(line),
  });
  assert.equal(briefing.record.degraded, true);
  assert.match(briefing.record.degradedReason, /^TypeError: /);
  assert.deepEqual(logs, [`[findings] briefing degraded for orbit: ${briefing.record.degradedReason}`]);
  assert.match(briefing.block, /Findings briefing unavailable/);
});

test('degraded reasons reach Wiki activity and pilot output', () => {
  const db = new DatabaseSync(':memory:');
  try {
    recordProjectFindingsRunActivity(db, {
      project: 'orbit', runId: 81, mode: 'unavailable', degraded: true,
      degradedReason: 'RangeError: Too few parameter values were provided',
    });
    const activity = getProjectFindingsActivityPage(db, { project: 'orbit' });
    assert.equal(activity.rows[0].mode, 'unavailable');
    assert.equal(activity.rows[0].degraded_reason, 'RangeError: Too few parameter values were provided');
    const pilot = computeProjectFindingsPilotSummary(db, { project: 'orbit' });
    assert.deepEqual(pilot.unavailableReasons, ['RangeError: Too few parameter values were provided']);
    assert.deepEqual(pilot.unavailableByReason, [{ reason: 'RangeError: Too few parameter values were provided', count: 1 }]);
    const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
    assert.match(dashboard, /unavailable: \$\{esc\(row\.reason/);
    assert.match(dashboard, /modeLabel = row\.mode === 'unavailable' && row\.degraded_reason/);
  } finally {
    db.close();
  }
});

test('pilot off skips briefing construction while keeping the capture path independent', async () => {
  const briefing = await prepareProjectFindingsBriefingForMode({
    mode: 'off',
    db: null,
    project: 'orbit',
    runId: 79,
    canonicalRoot: process.cwd(),
    promptText: 'anything',
    basePromptCharacters: 1_000,
  });
  assert.equal(briefing.block, '');
  assert.equal(briefing.record.mode, 'off');
  assert.equal(briefing.record.degraded, false);
});

test('pilot on builds the existing briefing and records on', async () => {
  const { root, master } = repositoryFixture();
  const db = new DatabaseSync(':memory:');
  try {
    ensureProjectFindingsSchema(db);
    for (const [id, assertion, path] of [
      ['on-mode-finding-kept', 'kept.js is a canonical fact for the on-mode pilot.', 'src/kept.js'],
      ['on-mode-finding-bar', 'bar.js is a canonical fact for the on-mode pilot.', 'src/bar.js'],
      ['on-mode-finding-repeat', 'the repeated kept.js fact is a canonical fact for the on-mode pilot.', 'src/kept.js'],
    ]) insertFinding(db, { id, assertion, observedCommit: master, evidence: [{ path, commit: master }] });
    const briefing = await prepareProjectFindingsBriefingForMode({
      mode: 'on', db, project: 'orbit', runId: 80, canonicalRoot: root,
      promptText: 'Review src/kept.js and src/bar.js for on-mode pilot findings.', basePromptCharacters: 1_000,
    });
    assert.match(briefing.block, /Findings briefing/);
    assert.equal(briefing.record.mode, 'on');
    assert.equal(briefing.record.candidateCount, 3);
    assert.equal(briefing.record.includedIds.length, 3);
    assert.equal(briefing.record.degraded, false);
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('alternate selections strictly alternate for 20 sequential dispatches', async () => {
  const db = new DatabaseSync(':memory:');
  const config = { projects: { orbit: { settings: { 'findings.briefing': 'alternate' } } } };
  try {
    const modes = [];
    for (let runId = 1; runId <= 20; runId += 1) {
      modes.push(await selectProjectFindingsBriefingMode({
        config,
        project: 'orbit',
        projectConfig: config.projects.orbit,
        loadConfig: () => structuredClone(config),
        db,
        runId,
      }));
    }
    assert.deepEqual(modes, Array.from({ length: 20 }, (_, index) => index % 2 === 0 ? 'on' : 'off'));
    const cursor = db.prepare('SELECT project, last_mode, updated_by_run FROM project_findings_briefing_cursors').get();
    assert.equal(cursor.project, 'orbit');
    assert.equal(cursor.last_mode, 'off');
    assert.equal(cursor.updated_by_run, 20);
  } finally {
    db.close();
  }
});

test('alternate concurrent selections are serialized by the queue database', async () => {
  const db = new DatabaseSync(':memory:');
  const config = { projects: { orbit: { settings: { 'findings.briefing': 'alternate' } } } };
  try {
    const modes = await Promise.all([1, 2, 3].map(runId => selectProjectFindingsBriefingMode({
      config,
      project: 'orbit',
      projectConfig: config.projects.orbit,
      loadConfig: () => structuredClone(config),
      db,
      runId,
    })));
    assert.deepEqual(modes, ['on', 'off', 'on']);
  } finally {
    db.close();
  }
});

test('alternate cursor survives restart and does not write the legacy config cursor', async () => {
  const root = mkdtempSync(join(SCRATCH_ROOT, 'findings-cursor-'));
  const dbPath = join(root, 'queue.db');
  const config = { projects: { orbit: { settings: {
    'findings.briefing': 'alternate',
    'findings.briefing.lastMode': 'on',
  } } } };
  let db = new DatabaseSync(dbPath);
  try {
    assert.equal(await selectProjectFindingsBriefingMode({
      config,
      project: 'orbit',
      projectConfig: config.projects.orbit,
      loadConfig: () => structuredClone(config),
      db,
      runId: 41,
    }), 'off');
    assert.equal(config.projects.orbit.settings['findings.briefing.lastMode'], 'on');
    db.close();
    db = new DatabaseSync(dbPath);
    assert.equal(await selectProjectFindingsBriefingMode({
      config,
      project: 'orbit',
      projectConfig: config.projects.orbit,
      loadConfig: () => structuredClone(config),
      db,
      runId: 42,
    }), 'on');
  } finally {
    try { db.close(); } catch { /* already closed */ }
    rmSync(root, { recursive: true, force: true });
  }
});

test('the existing managed preamble carries capture guidance into a dispatched prompt', () => {
  const dispatched = composeQueuedAgentPrompt({
    applyAgentPreamble: (_config, _root, prompt) => appendFindingsCaptureInstruction(prompt),
    projectConfig: {}, executionRoot: process.cwd(), promptContent: 'Implement the task.', projectSlug: 'orbit',
  });
  assert.match(dispatched.payload, /orbit_findings_add/);
  assert.match(dispatched.payload, /no findings used/);
  assert.equal(dispatched.payload.split('## AGENT WIKI FINDINGS').length - 1, 1);
  assert.match(FINDINGS_CAPTURE_INSTRUCTION, /orbit_findings_mark/);
});
