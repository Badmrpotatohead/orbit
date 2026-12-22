#!/usr/bin/env node
// [Orbit] Operator ceremony: admit a project's publication_writer_lane_modes
// lane into AUTHORITY mode, reproducing what the BLC #1243 manual ceremony
// did (context/audits/evidence/single-publication-authority-phase3b-natural-canary-blc-1243.json),
// but through the *current* code, which now also requires the #6600
// exclusive-publication-workspace admission contract
// (src/publication-workspace.js) that postdates that evidence file.
//
// Usage:
//   node scripts/run-electron-node-script.mjs scripts/admit-authority-lane.mjs \
//     --project canary-a --repo "C:\Sivants Projects\canary-a" [--db <path to queue.db>] \
//     [--dry-run | --execute] [--target-remote origin] [--target-ref refs/heads/master] \
//     [--rollback [--pause]]
//
// Must be run through scripts/run-electron-node-script.mjs (or any Node build
// whose ABI matches the checked-in better-sqlite3 binary) because Orbit's
// native SQLite driver is built against Electron's Node ABI, not the system
// Node the interactive shell defaults to.
//
// Default (neither --dry-run nor --execute) is --dry-run. --dry-run performs
// steps (a)-(c) (identity resolution, lane/permit inspection, workspace
// eligibility inspection) and prints exactly what --execute WOULD write,
// without writing anything. --execute performs the real writes: workspace
// generation admission, then the lane-mode transition to AUTHORITY.
//
// This script never fabricates evidence. The eligibility proof is exactly
// what a terminal operator would check by hand: the workspace path exists
// and is a valid git worktree of the right repository (identity/gitCommonDir
// match), the tree is clean, and it is on the expected base commit. Under
// spec v2's trusted-same-operator-account-v1 threat model, the authority's
// own remote-head CAS push and git's own locking already cover what a
// machine-wide process/CWD enumeration would otherwise try to prove, so this
// script no longer performs one.

import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { dirname, normalize, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';

import { getDatabase } from '../src/db-driver.js';
import { queueDb as defaultQueueDbPath } from '../src/paths.js';
import { loadConfig } from '../src/config.js';
import { resolveRepositorySerializationIdentity } from '../src/publication-shadow.js';
import {
  collectPublicationWorkspaceInventory,
  inspectPublicationWorkspace,
  admitPublicationWorkspace,
  PublicationWorkspaceStore,
} from '../src/publication-workspace.js';
import { LANE_MODES, PublicationWriterGateStore } from '../src/publication-writer-gate.js';
import { defaultPublishRunGit } from '../src/git-publish-state.js';
import { integrationWorktreePathFor } from '../src/worktree-run-integration.js';
import { deriveAuthorityWorkspaceEligibility } from '../src/finalization-publish.js';

// ── small utilities ─────────────────────────────────────────────────────────

const writesPerformed = [];
function recordWrite(description) {
  writesPerformed.push(description);
}

function fail(step, message, detail = undefined) {
  console.error(`\n[FAIL] step ${step}: ${message}`);
  if (detail !== undefined) console.error(JSON.stringify(detail, null, 2));
  console.error(`\nWRITES PERFORMED BEFORE FAILURE (${writesPerformed.length}):`);
  for (const w of writesPerformed) console.error(`  - ${w}`);
  if (writesPerformed.length === 0) console.error('  (none)');
  process.exit(1);
}

function section(title) {
  console.log(`\n=== ${title} ===`);
}

function show(label, value) {
  console.log(`${label}:`);
  console.log(JSON.stringify(value, null, 2));
}

// publication-workspace.js's own default runGit wraps defaultPublishRunGit
// with an `ok` field the raw helper does not provide; every contract
// function this script calls (collectPublicationWorkspaceInventory,
// inspectPublicationWorkspace, admitPublicationWorkspace) expects that
// wrapped shape, so this script uses the identical wrapper everywhere.
function runGit(cwd, cmdArgs, options = {}) {
  const result = defaultPublishRunGit(cwd, cmdArgs, { timeoutMs: Math.max(1, Number(options.timeout) || 10_000) });
  return { ...result, ok: result?.ok ?? result?.status === 0 };
}

function comparablePath(value) {
  const path = normalize(resolve(String(value || ''))).replaceAll(sep, '/').replace(/\/$/, '');
  return process.platform === 'win32' || process.platform === 'darwin' ? path.toLowerCase() : path;
}

// Reproduces publication-workspace.js's unexported laneRootFromCommonDir():
// the canonical checkout root is the parent of a `.git` common directory.
function canonicalRootFromCommonDir(gitCommonDir) {
  return normalize(gitCommonDir).replaceAll(sep, '/').toLowerCase().endsWith('/.git') ? dirname(gitCommonDir) : null;
}

function normalizeTargetRef(value) {
  const ref = String(value || '').trim();
  if (!ref) throw new TypeError('--target-ref is required');
  return ref.startsWith('refs/') ? ref : `refs/heads/${ref}`;
}

// authorityGeneration has no dedicated counter table anywhere in the
// codebase (see src/publication-writer-gate.js, src/product-publication-authority.js,
// src/publication-authority-receipts.js) — it is always caller-supplied and
// only ever checked for equality against publication_writer_lane_modes. This
// derives the next value the same way the lane's own generation counter
// would: highest authority_generation ever recorded for this repository
// identity, plus one; 1 if the lane has never carried an authority
// generation before.
function deriveNextAuthorityGeneration(db, repositoryIdentity) {
  const row = db.prepare(`SELECT MAX(authority_generation) AS maxGen FROM publication_writer_lane_modes WHERE repository_identity = ?`)
    .get(repositoryIdentity);
  const max = Number(row?.maxGen);
  return Number.isSafeInteger(max) && max > 0 ? max + 1 : 1;
}

function unfinishedPermitCount(db, repositoryIdentity, laneGeneration) {
  const row = db.prepare(`SELECT COUNT(*) AS count
    FROM publication_writer_permits p
    LEFT JOIN publication_writer_permit_completions c ON c.permit_id = p.permit_id
    WHERE p.repository_identity = ? AND p.lane_generation = ? AND c.permit_id IS NULL`)
    .get(repositoryIdentity, laneGeneration);
  return Number(row?.count || 0);
}

// ── argument parsing ────────────────────────────────────────────────────────

const { values: args } = parseArgs({
  options: {
    project: { type: 'string' },
    repo: { type: 'string' },
    db: { type: 'string' },
    'dry-run': { type: 'boolean', default: false },
    execute: { type: 'boolean', default: false },
    'target-remote': { type: 'string', default: 'origin' },
    'target-ref': { type: 'string', default: 'refs/heads/master' },
    rollback: { type: 'boolean', default: false },
    pause: { type: 'boolean', default: false },
  },
});

if (!args.project) fail('args', '--project <slug> is required');
if (args.execute && args['dry-run']) fail('args', '--dry-run and --execute are mutually exclusive');
const mode = args.execute ? 'execute' : 'dry-run'; // default is dry-run
const targetRemote = String(args['target-remote'] || '').trim();
const targetRef = normalizeTargetRef(args['target-ref']);

let repositoryPath = args.repo ? resolve(args.repo) : null;
if (!repositoryPath) {
  let config;
  try { config = loadConfig(); } catch (error) { fail('args', `--repo not supplied and config could not be loaded: ${error?.message || error}`); }
  const configuredPath = config?.projects?.[args.project]?.path;
  if (!configuredPath) fail('args', `--repo not supplied and project "${args.project}" has no configured path`);
  repositoryPath = resolve(configuredPath);
}
if (!existsSync(repositoryPath)) fail('args', `repository path does not exist: ${repositoryPath}`);

const dbPath = args.db ? resolve(args.db) : defaultQueueDbPath;
if (!existsSync(dbPath)) fail('args', `database does not exist: ${dbPath}`);

console.log(`admit-authority-lane: project=${args.project} repo=${repositoryPath} db=${dbPath} mode=${args.rollback ? (args.pause ? 'pause' : 'rollback') : mode}`);

const db = getDatabase(dbPath);
const gateStore = new PublicationWriterGateStore(db, { authorityAvailable: true });
const workspaceStore = new PublicationWorkspaceStore(db);

// ── step (a): resolve repository identity via the gate's OWN resolver ─────
section('(a) repository identity');
// This is an explicit operator CLI, not a server/request path. Supply its
// bounded synchronous runner deliberately now that the shared resolver no
// longer has a hidden main-thread Git fallback.
const identity = resolveRepositorySerializationIdentity({ repositoryPath, runGit });
show('identity', identity);
if (!identity.ok) fail('a', `repository identity could not be resolved: ${identity.status}`, identity);

const repositoryIdentity = identity.repositoryIdentity;
const gitCommonDir = identity.gitCommonDir;
const canonicalRoot = canonicalRootFromCommonDir(gitCommonDir) || repositoryPath;

// ── step (b): current lane row + unfinished permits ────────────────────────
section('(b) current lane + unfinished permits');
const laneBefore = gateStore.latestLane(repositoryIdentity);
show('laneBefore', laneBefore);
const unfinishedBefore = laneBefore ? unfinishedPermitCount(db, repositoryIdentity, laneBefore.generation) : 0;
console.log(`unfinishedPermits: ${unfinishedBefore}`);

// ═══════════════════════════════ ROLLBACK PATH ═════════════════════════════
if (args.rollback) {
  section(args.pause ? '(rollback --pause) pause lane immediately' : '(rollback) transition lane to LEGACY');
  if (!laneBefore) fail('rollback', `lane for ${repositoryIdentity} does not exist; nothing to roll back`);
  if (args.pause) {
    if (laneBefore.mode === LANE_MODES.PAUSED) {
      console.log('lane is already PAUSED; no-op replay');
    } else if (mode === 'dry-run') {
      console.log('DRY RUN: would call gateStore.pauseLaneImmediately(...)');
    } else {
      const paused = gateStore.pauseLaneImmediately({
        repositoryIdentity, gitCommonDir, expectedGeneration: laneBefore.generation,
        createdBy: 'operator-ceremony', reason: `pause ${args.project} via operator ceremony`,
      });
      show('pauseLaneImmediately result', paused);
      if (!paused.ok) fail('rollback', `pauseLaneImmediately refused: ${paused.result}`, paused);
      recordWrite(`publication_writer_lane_modes: paused ${repositoryIdentity} at generation ${paused.generation}`);
    }
  } else if (laneBefore.mode === LANE_MODES.LEGACY) {
    console.log('lane is already LEGACY; no-op replay');
  } else if (mode === 'dry-run') {
    console.log('DRY RUN: would call gateStore.transitionLaneMode(..., nextMode: LEGACY)');
  } else {
    const rolledBack = gateStore.transitionLaneMode({
      repositoryIdentity, gitCommonDir, expectedGeneration: laneBefore.generation, nextMode: LANE_MODES.LEGACY,
      createdBy: 'operator-ceremony', reason: `rollback ${args.project} from ${laneBefore.mode} to legacy via operator ceremony`,
    });
    show('transitionLaneMode result', rolledBack);
    if (!rolledBack.ok) fail('rollback', `transitionLaneMode refused: ${rolledBack.result || rolledBack.reason}`, rolledBack);
    recordWrite(`publication_writer_lane_modes: ${repositoryIdentity} -> LEGACY at generation ${rolledBack.generation}`);
  }
  const laneAfter = gateStore.latestLane(repositoryIdentity);
  section('final lane row');
  show('laneAfter', laneAfter);
  process.exit(0);
}

// ═══════════════════════════════ ADMISSION PATH ════════════════════════════

// ── step (c): inspect/create the publication workspace ─────────────────────
section('(c) publication workspace inspection');

const workspacePath = integrationWorktreePathFor(canonicalRoot);
console.log(`computed workspacePath (per #6600 contract, integrationWorktreePathFor): ${workspacePath}`);

const expectedBaseResult = runGit(canonicalRoot, ['rev-parse', '--verify', targetRef]);
if (!expectedBaseResult.ok) fail('c', `could not resolve targetRef ${targetRef} in ${canonicalRoot}`, expectedBaseResult);
const expectedBase = String(expectedBaseResult.stdout || '').trim().toLowerCase();
console.log(`expectedBase (tip of ${targetRef}): ${expectedBase}`);

// Build the inventory lane the #6600 contract expects, through the real
// contract code (collectPublicationWorkspaceInventory), supplying the
// operator-specified target remote/ref rather than trusting the project's
// persisted gitPublish config (which may be commit-only / unconfigured for
// this project) — nothing about repository identity or worktree state is
// fabricated, only the target-ref intent is operator-supplied, exactly as
// this ceremony script's own contract requires.
const branchName = targetRef.replace(/^refs\/heads\//, '');
const inventory = collectPublicationWorkspaceInventory({
  projects: { [args.project]: { path: canonicalRoot, gitPublish: { mode: 'push-upstream', remote: targetRemote, branch: branchName } } },
  runGit,
});
const inventoryLane = inventory.repositoryLanes.find(lane => lane.repositoryIdentity === repositoryIdentity);
show('inventoryLane', inventoryLane);
if (!inventoryLane) fail('c', 'inventory produced no matching repository lane', inventory);
if (!comparablePathEquals(inventoryLane.workspacePath, workspacePath)) {
  fail('c', 'inventory workspacePath disagrees with locally computed workspacePath', { inventory: inventoryLane.workspacePath, computed: workspacePath });
}

if (!existsSync(workspacePath)) {
  console.log(`workspace does not exist yet; creating detached worktree at ${workspacePath} (base ${expectedBase})`);
  if (mode === 'dry-run') {
    console.log('DRY RUN: would run `git worktree add --detach <workspacePath> <expectedBase>`');
  } else {
    const created = runGit(canonicalRoot, ['worktree', 'add', '--detach', workspacePath, expectedBase]);
    show('git worktree add result', created);
    if (!created.ok) fail('c', 'failed to create the publication workspace worktree', created);
    recordWrite(`git worktree: created detached worktree at ${workspacePath}`);
  }
} else {
  console.log('workspace already exists; will be inspected as-is (no worktree write performed)');
}

const owner = {
  pid: process.pid,
  processStartedAt: new Date(Date.now() - Math.floor(process.uptime() * 1000)).toISOString(),
  leaseId: `admit-authority-lane:${randomUUID()}`,
  leaseExpiresAt: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
};
show('owner', owner);

const inspection = await inspectPublicationWorkspace({
  inventoryLane, workspacePath, expectedBase, owner, runGit,
});
show('inspection', { ...inspection, cleanliness: inspection.cleanliness });
console.log(`inspection.eligible=${inspection.eligible}`);
if (!inspection.eligible) show('inspection.blockers', inspection.blockers);

if (mode === 'dry-run') {
  section('(d)-(g) DRY RUN — writes that WOULD happen');
  if (!inspection.eligible) {
    console.log('Workspace is NOT eligible for admission. --execute would stop here (admitPublicationWorkspace returns admitted:false) with no writes.');
    process.exit(0);
  }
  console.log('Workspace IS eligible. --execute would then:');
  console.log('  (d) call admitPublicationWorkspace(...) -> new/reused publication_workspace_generations row + event');
  const nextAuthorityGeneration = deriveNextAuthorityGeneration(db, repositoryIdentity);
  console.log(`  (e) derive authorityGeneration = ${nextAuthorityGeneration} (MAX(authority_generation) for this lane, +1)`);
  console.log(`  (f) call gateStore.transitionLaneMode(..., nextMode: AUTHORITY, authorityGeneration: ${nextAuthorityGeneration}, workspaceGeneration: <admitted generation>) -> new publication_writer_lane_modes row, generation ${(laneBefore?.generation || 0) + 1}`);
  console.log('  (g) re-read lane; verify deriveAuthorityWorkspaceEligibility(...) computes eligible: true');
  process.exit(0);
}

// mode === 'execute' from here on. Eligibility of the fresh, live inspection
// is enforced inside step (d) below — but only on the path that actually
// needs it (no durably-recorded, still-valid prior generation to replay).

// ── step (d): admit the workspace ───────────────────────────────────────────
section('(d) admit publication workspace');

// This ceremony script is invoked fresh per run and mints a new lease/owner
// identity every time (see `owner` above). admitPublicationWorkspace()'s own
// reuse path (`restart-reverified`) only fires for the *exact same* owner
// (pid + processStartedAt + leaseId), and its reclaim path only fires once
// the prior owner's lease has expired — neither is true for "run this CLI
// twice in a row". A durably-recorded, already-eligible generation for the
// same repository/workspacePath/expectedBase is still valid proof (it is the
// exact evidence src/finalization-publish.js's deriveAuthorityWorkspaceEligibility
// itself trusts, without re-inspecting the workspace on every read), so this
// script treats that case as a clean replay instead of re-running the live
// admission inspection. A first-time or stale/mismatched generation always
// goes through the real, non-fabricated admission gate below.
const existingGeneration = workspaceStore.latestGeneration(repositoryIdentity);
const generationReusable = existingGeneration
  && comparablePathEquals(existingGeneration.workspacePath, workspacePath)
  && existingGeneration.expectedBase === expectedBase
  && existingGeneration.admittedProof?.eligible === true;

let admission;
if (generationReusable) {
  console.log(`an eligible publication_workspace_generations row (generation ${existingGeneration.generation}, ${existingGeneration.generationId}) already exists for this repository/workspacePath/expectedBase; replaying it rather than re-running live admission`);
  admission = { admitted: true, reclaimed: false, reused: true, generationId: existingGeneration.generationId, generation: existingGeneration.generation, inspection: existingGeneration.admittedProof };
} else {
  if (!inspection.eligible) {
    fail('d', 'no reusable prior generation exists and the fresh inspection is not eligible; refusing to proceed', inspection.blockers);
  }
  admission = await admitPublicationWorkspace({
    store: workspaceStore, owner, writerGateStore: gateStore, inventoryLane, workspacePath, expectedBase, runGit,
  });
}
show('admission', admission);
if (!admission.admitted) fail('d', 'admitPublicationWorkspace refused admission', admission);
if (admission.reused) console.log(`workspace generation ${admission.generation} REUSED (replay) — no new row written`);
else recordWrite(`publication_workspace_generations: generation ${admission.generation} (${admission.generationId}) for ${repositoryIdentity}`);

// ── step (e): derive the authority generation ───────────────────────────────
section('(e) derive authority generation');
const laneNow = gateStore.latestLane(repositoryIdentity);
show('laneNow (before transition)', laneNow);

const alreadyAdmitted = laneNow
  && laneNow.mode === LANE_MODES.AUTHORITY
  && Number(laneNow.workspaceGeneration) === Number(admission.generation)
  && Number.isSafeInteger(Number(laneNow.authorityGeneration)) && Number(laneNow.authorityGeneration) > 0;

let laneAfter = laneNow;
if (alreadyAdmitted) {
  console.log(`lane is already AUTHORITY at workspaceGeneration=${laneNow.workspaceGeneration} authorityGeneration=${laneNow.authorityGeneration} — this is a clean replay/no-op; skipping (f).`);
} else {
  const authorityGeneration = deriveNextAuthorityGeneration(db, repositoryIdentity);
  console.log(`derived authorityGeneration = ${authorityGeneration}`);

  // ── step (f): transition the lane to AUTHORITY ─────────────────────────────
  section('(f) transition lane to AUTHORITY');
  if (!laneNow) fail('f', `no lane exists yet for ${repositoryIdentity}; expected initializeLane() to have run at queue startup`);
  const transition = gateStore.transitionLaneMode({
    repositoryIdentity, gitCommonDir, expectedGeneration: laneNow.generation, nextMode: LANE_MODES.AUTHORITY,
    authorityGeneration, workspaceGeneration: admission.generation,
    createdBy: 'operator-ceremony', reason: `admit ${args.project} to authority mode via operator ceremony`,
  });
  show('transitionLaneMode result', transition);
  if (!transition.ok) fail('f', `transitionLaneMode refused: ${transition.result || transition.reason}`, transition);
  recordWrite(`publication_writer_lane_modes: ${repositoryIdentity} -> AUTHORITY at generation ${transition.generation} (authorityGeneration=${authorityGeneration}, workspaceGeneration=${admission.generation})`);
  laneAfter = gateStore.latestLane(repositoryIdentity);
}

// ── step (g): re-read lane + verification block ─────────────────────────────
section('(g) final lane row + verification');
show('laneAfter', laneAfter);

const eligibility = deriveAuthorityWorkspaceEligibility({
  db, repositoryIdentity, worktreePath: workspacePath, workspaceGeneration: laneAfter?.workspaceGeneration,
});
show('deriveAuthorityWorkspaceEligibility(laneAfter)', eligibility);

console.log(`\nRESULT: lane.mode=${laneAfter?.mode} lane.generation=${laneAfter?.generation} authorityGeneration=${laneAfter?.authorityGeneration} workspaceGeneration=${laneAfter?.workspaceGeneration} eligible=${eligibility.eligible}`);
console.log(`\nWRITES PERFORMED (${writesPerformed.length}):`);
for (const w of writesPerformed) console.log(`  - ${w}`);
if (writesPerformed.length === 0) console.log('  (none — this run was a full replay of already-admitted state)');

function comparablePathEquals(a, b) {
  return comparablePath(a) === comparablePath(b);
}
