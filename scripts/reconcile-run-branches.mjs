#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { spawnSync } from '../src/managed-child-process.js';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { loadConfig } from '../src/config.js';
import { queueDb } from '../src/paths.js';
import { initQueue, getDb } from '../src/queue.js';
import { defaultRunGit, resolveCanonicalRef } from '../src/worktree-run-isolation.js';
import { integrateIsolatedRun, recordVerifiedIntegrationTwin } from '../src/worktree-run-integration.js';

const args = new Set(process.argv.slice(2));
const apply = args.has('--apply');
const dryRun = args.has('--dry-run') || !apply;
const slugArg = process.argv.find(value => value.startsWith('--project='))?.split('=', 2)[1] || 'orbit';
const suppliedToken = process.argv.find(value => value.startsWith('--token='))?.split('=', 2)[1] || null;
const outputArg = process.argv.find(value => value.startsWith('--output='))?.split('=', 2)[1] || null;

if (apply && !suppliedToken) {
  console.error('Refusing --apply without --token=<dry-run token>.');
  process.exit(2);
}

function git(repo, gitArgs) {
  return defaultRunGit(repo, gitArgs, { timeout: 60_000 });
}

function stablePatchId(repo, commit) {
  const patch = spawnSync('git', ['show', '--format=', '--binary', commit], {
    cwd: repo, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024,
  });
  if (patch.status !== 0 || !String(patch.stdout || '').trim()) return null;
  const id = spawnSync('git', ['patch-id', '--stable'], {
    cwd: repo, input: patch.stdout, encoding: 'utf8', windowsHide: true,
  });
  if (id.status !== 0) return null;
  return String(id.stdout || '').trim().split(/\s+/)[0] || null;
}

function canonicalPatchMap(repo, canonicalRef) {
  const history = spawnSync('git', ['log', '--max-count=500', '--no-merges', '--pretty=format:%H', '-p', canonicalRef], {
    cwd: repo, encoding: 'utf8', windowsHide: true, maxBuffer: 128 * 1024 * 1024,
  });
  if (history.status !== 0) return new Map();
  const ids = spawnSync('git', ['patch-id', '--stable'], {
    cwd: repo, input: history.stdout, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024,
  });
  const map = new Map();
  if (ids.status !== 0) return map;
  for (const line of String(ids.stdout || '').split(/\r?\n/).filter(Boolean)) {
    const [patchId, hash] = line.trim().split(/\s+/);
    if (!patchId || !hash) continue;
    const list = map.get(patchId) || [];
    list.push(hash.toLowerCase());
    map.set(patchId, list);
  }
  return map;
}

function worktreeMap(repo) {
  const listed = git(repo, ['worktree', 'list', '--porcelain']);
  const map = new Map();
  let path = null;
  for (const line of String(listed.stdout || '').split(/\r?\n/)) {
    if (line.startsWith('worktree ')) path = line.slice(9);
    else if (path && line.startsWith('branch refs/heads/')) map.set(line.slice('branch refs/heads/'.length), path);
  }
  return map;
}

function optionalPromptColumns(db) {
  return new Set(db.prepare('PRAGMA table_info(prompts)').all().map(row => row.name));
}

function rowProjection(db, rowId) {
  const columns = optionalPromptColumns(db);
  const optional = ['run_commit_hash', 'integrated_commit_hash', 'integration_method', 'integration_base_hash', 'integrated_at']
    .map(name => columns.has(name) ? name : `NULL AS ${name}`);
  return db.prepare(`SELECT id, project, prompt_number, authoritative_prompt_number, completed_at,
    commit_verified_hash, commit_verified_at, reported_commit_hash, metadata, ${optional.join(', ')}
    FROM prompts WHERE id = ?`).get(rowId) || null;
}

function lifecycleProjection(db, rowId) {
  try {
    const row = db.prepare('SELECT slug, state, ownership_json, owner_pid, owner_process_started_at FROM worktree_run_lifecycle WHERE queue_row_id = ?').get(rowId);
    if (!row) return null;
    let ownership = null;
    try { ownership = JSON.parse(row.ownership_json); } catch {}
    return { ...row, ownership };
  } catch { return null; }
}

function ownedCommitCandidates(db, rowId, project) {
  try {
    return db.prepare(`SELECT commit_hash FROM prompt_commit_ownership
      WHERE queue_row_id = ? AND project = ? AND is_task_commit = 1
      ORDER BY created_at DESC, rowid DESC`).all(rowId, project)
      .map(row => String(row.commit_hash || '').trim().toLowerCase()).filter(Boolean);
  } catch { return []; }
}

function commitShape(repo, commit) {
  const parents = git(repo, ['rev-list', '--parents', '-n', '1', commit]);
  const parentCount = parents.ok ? Math.max(0, parents.stdout.split(/\s+/).length - 1) : 0;
  const names = git(repo, ['diff-tree', '--no-commit-id', '--name-status', '-r', '-M', commit]);
  const numstat = git(repo, ['diff-tree', '--no-commit-id', '--numstat', '-r', commit]);
  const lines = names.ok ? names.stdout.split(/\r?\n/).filter(Boolean) : [];
  return {
    parentCount,
    empty: lines.length === 0,
    renameOdd: lines.some(line => /^R\d*\s/.test(line)),
    binaryOnly: Boolean(numstat.ok && numstat.stdout.trim()
      && numstat.stdout.split(/\r?\n/).filter(Boolean).every(line => /^-\s+-\s+/.test(line))),
    changedPaths: lines.map(line => line.split(/\s+/).at(-1)),
  };
}

function buildAudit({ db, project, repo }) {
  const canonicalRef = resolveCanonicalRef({
    projectRoot: repo,
    configuredBranch: project?.settings?.worktree?.canonicalBranch || null,
  });
  const canonicalTip = git(repo, ['rev-parse', `${canonicalRef}^{commit}`]).stdout.toLowerCase();
  const branches = git(repo, ['for-each-ref', '--sort=refname', '--format=%(refname:short)', 'refs/heads/run/*']);
  const branchNames = branches.ok ? branches.stdout.split(/\r?\n/).filter(Boolean) : [];
  const worktrees = worktreeMap(repo);
  const patchCandidates = canonicalPatchMap(repo, canonicalRef);

  const rows = [];
  for (const branch of branchNames) {
    const match = branch.match(/^run\/q(\d+)$/);
    const nominatedRowId = match ? Number(match[1]) : null;
    const row = nominatedRowId ? rowProjection(db, nominatedRowId) : null;
    const lifecycle = nominatedRowId ? lifecycleProjection(db, nominatedRowId) : null;
    const branchTipProbe = git(repo, ['rev-parse', `${branch}^{commit}`]);
    const branchTip = branchTipProbe.ok ? branchTipProbe.stdout.toLowerCase() : null;
    const attributionCandidates = [...new Set([
      row?.run_commit_hash,
      row?.commit_verified_hash,
      row?.commit_verified_at ? row?.reported_commit_hash : null,
      ...ownedCommitCandidates(db, nominatedRowId, row?.project),
    ].map(value => String(value || '').trim().toLowerCase()).filter(value => /^[0-9a-f]{7,64}$/.test(value)))];
    const expectedBranch = lifecycle?.ownership?.runBranch || null;
    const projectOwned = row?.project === slugArg && lifecycle?.slug === slugArg && expectedBranch === branch;
    const storedRunHash = attributionCandidates.find(hash => git(repo, ['merge-base', '--is-ancestor', hash, branch]).ok) || attributionCandidates[0] || null;
    const exactOnBranch = Boolean(storedRunHash && git(repo, ['merge-base', '--is-ancestor', storedRunHash, branch]).ok);
    const shape = storedRunHash && exactOnBranch ? commitShape(repo, storedRunHash) : null;
    const existingIntegrated = row?.integrated_commit_hash || null;
    const exactIntegrated = Boolean(existingIntegrated && git(repo, ['merge-base', '--is-ancestor', existingIntegrated, canonicalRef]).ok);
    const patchId = storedRunHash && exactOnBranch ? stablePatchId(repo, storedRunHash) : null;
    const twins = patchId ? (patchCandidates.get(patchId) || []).filter(hash => hash !== storedRunHash) : [];
    let disposition = 'ready-to-integrate';
    let reason = null;
    if (!row) { disposition = 'manual-review'; reason = 'queue-row-not-found'; }
    else if (!projectOwned) { disposition = 'manual-review'; reason = 'project-or-lifecycle-ownership-mismatch'; }
    else if (!storedRunHash) { disposition = 'manual-review'; reason = 'no-stored-row-attributed-run-hash'; }
    else if (!exactOnBranch) { disposition = 'manual-review'; reason = 'stored-run-hash-not-on-expected-branch'; }
    else if (shape.parentCount > 1 || shape.empty || shape.binaryOnly || shape.renameOdd) {
      disposition = 'manual-review';
      reason = shape.parentCount > 1 ? 'merge-commit' : shape.empty ? 'empty-commit' : shape.binaryOnly ? 'binary-only-commit' : 'rename-odd-commit';
    } else if (exactIntegrated) disposition = 'already-integrated-exact';
    else if (twins.length === 1) disposition = 'patch-equivalent-twin';
    else if (twins.length > 1) { disposition = 'manual-review'; reason = 'ambiguous-patch-equivalent-twins'; }
    rows.push({
      branch, worktree: worktrees.get(branch) || null, nominatedRowId, resolvedRowId: row?.id || null,
      completedAt: row?.completed_at || null,
      rowProject: row?.project || null, expectedBranch, branchTip, runCommitHash: storedRunHash,
      integratedCommitHash: existingIntegrated, candidateMasterTwins: twins, shape,
      attributionCandidates, projectOwned, exactOnBranch, disposition, reason,
    });
  }
  rows.sort((a, b) => String(a.completedAt || '').localeCompare(String(b.completedAt || ''))
    || Number(a.resolvedRowId || a.nominatedRowId || 0) - Number(b.resolvedRowId || b.nominatedRowId || 0));
  const tokenPayload = JSON.stringify({ project: slugArg, canonicalRef, canonicalTip, branches: rows.map(row => [row.branch, row.branchTip, row.runCommitHash, row.disposition]) });
  const token = createHash('sha256').update(tokenPayload).digest('hex');
  return { project: slugArg, repo, canonicalRef, canonicalTip, token, clean: rows.every(row => !['manual-review'].includes(row.disposition)), rows };
}

function markdown(audit) {
  const lines = [
    '# Prompt #5570 — Run-branch integration audit', '',
    `- Project: ${audit.project}`,
    `- Canonical ref: ${audit.canonicalRef}`,
    `- Canonical tip: ${audit.canonicalTip}`,
    `- Dry-run token: ${audit.token}`,
    `- Dry-run clean: ${audit.clean ? 'yes' : 'no'}`, '',
    '| Branch | Worktree | Row | Run hash | Candidate canonical twin(s) | Disposition |',
    '|---|---|---:|---|---|---|',
  ];
  for (const row of audit.rows) {
    lines.push(`| ${row.branch} | ${row.worktree || 'none'} | ${row.resolvedRowId || 'unresolved'} | ${row.runCommitHash || 'unresolved'} | ${row.candidateMasterTwins.join(', ') || 'none'} | ${row.disposition}${row.reason ? ` (${row.reason})` : ''} |`);
  }
  lines.push('', '## Machine-readable dry-run', '', '```json', JSON.stringify(audit, null, 2), '```', '');
  return lines.join('\n');
}

const config = loadConfig();
const project = config.projects?.[slugArg];
if (!project?.path) {
  console.error(`Unknown project ${slugArg}.`);
  process.exit(2);
}
const repo = resolve(project.path);
let readDb = new DatabaseSync(queueDb, { readOnly: true });
const audit = buildAudit({ db: readDb, project, repo });
readDb.close();

console.log(JSON.stringify({ mode: dryRun && !apply ? 'dry-run' : 'apply-preflight', ...audit }, null, 2));
if (outputArg) writeFileSync(resolve(outputArg), markdown(audit), 'utf8');
if (!apply) process.exit(audit.clean ? 0 : 3);
if (suppliedToken !== audit.token) {
  console.error('Refusing apply: canonical or run-branch tips changed since dry-run.');
  process.exit(4);
}
if (!audit.clean) {
  console.error('Refusing apply: dry-run contains manual-review dispositions.');
  process.exit(5);
}

await initQueue();
const db = getDb();
for (const item of audit.rows) {
  const twin = item.disposition === 'patch-equivalent-twin' ? item.candidateMasterTwins[0]
    : item.disposition === 'already-integrated-exact' ? item.integratedCommitHash : null;
  const row = rowProjection(db, item.resolvedRowId);
  const outcome = twin
    ? recordVerifiedIntegrationTwin({
      db, projectRoot: repo, queueRowId: item.resolvedRowId,
      integratedCommit: twin, patchIdForCommit: stablePatchId,
    })
    : await integrateIsolatedRun({
      db, projectRoot: repo, queueRowId: item.resolvedRowId,
      attributedCommit: item.runCommitHash,
      promptNumber: row?.authoritative_prompt_number || row?.prompt_number || null,
      worktreeConfig: project.settings?.worktree || null,
    });
  console.log(JSON.stringify({ branch: item.branch, outcome }, null, 2));
  if (!['integrated', 'already-done'].includes(outcome.state)) {
    console.error(`Stopping after unresolved outcome on ${item.branch}.`);
    process.exit(7);
  }
}
