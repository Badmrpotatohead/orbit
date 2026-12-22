// Manual and scheduled reclamation share the pool's existing repair/admission
// CAS and removal authority. No independent delete, timer, lock, or janitor.
import { existsSync, promises as fs } from 'node:fs';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import { managedWorktreeKindFromRelativePath, managedWorktreeRoots, managedWorktreeRootsAsync } from './managed-worktree-locations.js';
import { containedDeleteTargetAsync } from './worktree-delete-containment.js';
import { physicalPathKey, createPhysicalPathCache } from './physical-path-identity.js';
import { projectRepositoryBoundaryAsync } from './project-repository-boundary.js';
import { runScanTaskInWorker } from './scan-executor.js';
import { parseWorktreeListPorcelain } from './worktree-reaper.js';
import { removeOwnedWorktree } from './worktree-removal-authority.js';
import { detectLiveProcessesRootedInWorktree } from './live-worktree-processes.js';
import { listActiveSessionWorktrees } from './session-worktree-isolation.js';
import { setImmediate as yieldToLoop } from 'node:timers/promises';
import {
  _immediateTransaction, claimPoolSlotRepair, defaultRunGitAsync, ensureRunLifecycleSchema,
  inspectMaterialWorktreePaths, poolSlotAbsenceCandidate, poolSlotFolderAbsentAsync, poolSlotRepairOwned, previousPoolOwner,
  resolveCanonicalRefAsync, setPoolSlotState,
} from './worktree-run-isolation.js';

const key = path => physicalPathKey(path);
const same = (a, b) => Boolean(a && b && key(a) === key(b));
const parse = value => { try { return JSON.parse(value || '{}'); } catch { return {}; } };
const kept = (reason, detail = null) => ({ eligible: false, reason, detail });
function removalRoot(projectRoot, path, roots = managedWorktreeRoots(projectRoot)) {
  return roots.find(root => {
    const rel = relative(root, path);
    return rel && rel !== '..' && !rel.startsWith('..\\') && !rel.startsWith('../') && !isAbsolute(rel);
  });
}
const messages = {
  ready: 'Ready to remove.',
  'in-use': 'In use by a run. It will be kept.',
  'repair-active': 'Orbit is preparing or repairing this copy. It will be kept.',
  unfinished: 'Contains unfinished work. It will be kept.',
  'ignored-artifacts': 'Contains saved files outside its package cache. It will be kept.',
  resumable: 'A run or session can still resume here. It will be kept.',
  session: 'Kept for session recovery. End the session to remove it safely.',
  integration: 'Kept so Orbit can finish landing work.',
  cleanup: 'Kept by run cleanup until its work has settled.',
  unregistered: 'Orbit cannot prove it owns this copy. It will be kept.',
  locked: 'Locked by Git or another program. Close the program and try again.',
  unreadable: 'Orbit could not check this copy safely. It will be kept.',
  nested: 'Contains another registered working copy. It will be kept.',
  link: 'This folder is a link. Its destination will be kept.',
  'state-changed': 'This copy changed or was acquired by a run. It will be kept.',
  absent: 'Already removed. Orbit rebuilds this copy only when a run needs it.',
};

async function registeredTrees(projectRoot, runGit) {
  const result = await runGit(projectRoot, ['worktree', 'list', '--porcelain'], { retainFullOutput: true });
  if (!result.ok || result.stdoutTruncated) throw new Error('Orbit could not read its working-copy registrations.');
  return parseWorktreeListPorcelain(result.stdout);
}

function poolRow(db, slug, slotId) {
  return db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ? AND slot_id = ?').get(slug, slotId);
}

function* admissionChecks(db, slug, copy, repair = null, evidence = null) {
  const slot = poolRow(db, slug, copy.slotId);
  if (!slot || !(yield [slot.worktree_path, copy.path])) return kept('unregistered');
  if (slot.owner_queue_row_id || slot.owner_run_token || slot.owner_pid || slot.state === 'owned') return kept('in-use');
  if (repair) {
    if (!poolSlotRepairOwned(db, { slug, slotId: copy.slotId, ...repair })) return kept('state-changed');
  } else {
    if (slot.repair_token) return kept('repair-active');
    if (slot.state !== 'available') return kept(slot.state === 'blocked' ? 'unfinished' : 'cleanup', slot.last_error);
  }
  // A cleared slot owner is insufficient. Original lifecycle and broker resume
  // claims retain authority even when the slot currently has no run attached.
  for (const row of evidence?.lifecycles ?? db.prepare('SELECT * FROM worktree_run_lifecycle WHERE slug = ?').all(slug)) {
    if (row.state !== 'cleaned' && (yield [parse(row.ownership_json).worktreePath, copy.path])) return kept('resumable');
  }
  if (evidence || db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'runner_launch_claims'").get()) {
    const claims = evidence?.claims ?? db.prepare('SELECT worktree_path FROM runner_launch_claims WHERE worktree_path IS NOT NULL').all();
    for (const claim of claims) if (yield [claim.worktree_path, copy.path]) return kept('resumable');
  }
  const previous = previousPoolOwner(copy.path)?.queueRowId || slot.released_from_queue_row_id;
  if (previous) {
    const row = db.prepare('SELECT * FROM prompts WHERE id = ?').get(previous);
    if (!row) return kept('unreadable');
    const recovery = parse(row.metadata).runnerConnectionRecovery;
    if (recovery && !['completed', 'cancelled', 'settled'].includes(recovery.state)) return kept('resumable');
    if (!['completed', 'complete', 'partial', 'failed', 'failed_setup', 'launch_failed', 'cancelled',
      'superseded', 'evidence_incomplete', 'evidence_conflict', 'complete_unknown', 'cleared_error'].includes(row.status)) return kept('resumable');
  }
  return null;
}

function admissionRefusal(db, slug, copy, repair = null) {
  const checks = admissionChecks(db, slug, copy, repair);
  let step = checks.next();
  while (!step.done) step = checks.next(same(...step.value));
  return step.value;
}

async function inspectAdmission(options, copy, repair) {
  const pathKey = await options.identity.key(copy.path);
  const checks = admissionChecks(options.db, options.slug, copy, repair, options.evidence ? {
    lifecycles: options.evidence.lifecycles.get(pathKey) || [],
    claims: options.evidence.claims.get(pathKey) || [],
  } : null);
  let step = checks.next();
  while (!step.done) step = checks.next(await options.samePath(...step.value));
  return step.value;
}

async function inspectionContext(options) {
  const identity = createPhysicalPathCache(options);
  let boundary = null;
  try { boundary = await projectRepositoryBoundaryAsync(options.projectRoot, identity); } catch { /* legacy fallback */ }
  const roots = await managedWorktreeRootsAsync(options.projectRoot, boundary, identity);
  const kind = async path => {
    for (const root of roots) {
      const rel = (await identity.relative(root, path))?.replaceAll('\\', '/');
      const found = managedWorktreeKindFromRelativePath(rel);
      if (found) return found;
    }
    return null;
  };
  return { ...options, identity, roots, kind, projectRelativePath: boundary?.projectRelativePath || '',
    samePath: async (a, b) => Boolean(a && b && await identity.key(a) === await identity.key(b)) };
}

async function eligibility(options, copy, trees, repair = null) {
  const { projectRoot, runGit, detectProcesses, identity, samePath } = options;
  if (!copy.slotId) {
    for (const session of listActiveSessionWorktrees()) {
      if (await samePath(session.worktreePath, copy.path)) return kept('in-use');
    }
    let lifecycle;
    for (const row of options.evidence?.lifecycles.get(await identity.key(copy.path)) || []) {
      if (await samePath(parse(row.ownership_json).worktreePath, copy.path) && row.state !== 'cleaned') { lifecycle = row; break; }
    }
    if (lifecycle && ['running', 'ready', 'provisioning'].includes(lifecycle.state)) return kept('in-use');
    return kept(copy.kind === 'session' ? 'session' : copy.kind === 'integration' ? 'integration' : 'cleanup');
  }
  const refusal = await inspectAdmission(options, copy, repair);
  if (refusal) return refusal;
  // #8362 — an idle slot whose folder is gone holds nothing to inspect or
  // remove. It is absent capacity, not an unreadable copy. A Git registration
  // left behind for it points at a missing directory, so it is stale.
  if (poolSlotAbsenceCandidate(poolRow(options.db, options.slug, copy.slotId))
      && await poolSlotFolderAbsentAsync(copy.path)) {
    const copyKey = await identity.key(copy.path);
    const staleRegistration = trees.some(tree => tree.physicalKey === copyKey);
    return { eligible: false, reason: 'absent', absent: true,
      detail: staleRegistration ? 'A stale Git registration remains; it is pruned when the copy is rebuilt.' : null };
  }
  try {
    if ((await fs.lstat(copy.path)).isSymbolicLink()) return kept('link');
    const managedRoot = removalRoot(projectRoot, copy.path, options.roots);
    if (!managedRoot) return kept('unregistered');
    try { if (await containedDeleteTargetAsync(copy.path, managedRoot, identity) !== resolve(copy.path)) return kept('link'); }
    catch { return kept('link'); }
    const copyKey = await identity.key(copy.path);
    const tree = trees.find(tree => tree.physicalKey === copyKey);
    if (!tree || await options.kind(copy.path) !== 'pool') return kept('unregistered');
    if (tree.locked) return kept('locked');
    if (trees.some(other => other.physicalKey !== copyKey && other.physicalKey?.startsWith(`${copyKey}/`))) return kept('nested');
    const material = await inspectMaterialWorktreePaths(copy.path, runGit, projectRoot, { raw: true, projectRelativePath: options.projectRelativePath });
    if (!material.ok) return kept('unreadable', material.error);
    if (material.paths.length) return kept('unfinished', material.paths.join(', '));
    // Ignored output is still user content. Only the declared package cache is
    // disposable; even Orbit scratch is kept rather than bypassing salvage.
    const ignored = await runGit(copy.path, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'],
      { trimOutput: false, retainFullOutput: true });
    if (!ignored.ok || ignored.stdoutTruncated) return kept('unreadable');
    const prefix = options.projectRelativePath;
    const packages = prefix ? `${prefix}/node_modules` : 'node_modules';
    const artifacts = String(ignored.stdout || '').split('\0').filter(Boolean)
      .filter(path => path !== packages && !path.startsWith(`${packages}/`));
    if (artifacts.length) return kept('ignored-artifacts', artifacts.join(', '));
    const canonical = await resolveCanonicalRefAsync({ projectRoot, runGit, configuredBranch: options.configuredBranch });
    const integrated = await runGit(copy.path, ['merge-base', '--is-ancestor', 'HEAD', canonical]);
    if (!integrated.ok) return kept('unfinished', 'Commits have not been integrated into the project.');
    const processes = await detectProcesses({ worktreePath: copy.path, includeCommandLine: true });
    if (processes?.diagnostics?.length) return kept('unreadable', processes.diagnostics.join('; '));
    if (!processes || processes.processes?.length) return kept('in-use');
    return { eligible: true, reason: 'ready', detail: null };
  } catch (error) { return kept('unreadable', error.message); }
}

function defaults(options) {
  return { runGit: defaultRunGitAsync, detectProcesses: detectLiveProcessesRootedInWorktree,
    measure: paths => runScanTaskInWorker('working-copy-space', { paths }, { waitForCapacity: true }), ...options };
}

export async function inspectWorkingCopies(options) {
  const opts = await inspectionContext(defaults(options));
  const { db, slug, projectRoot, runGit, identity } = opts;
  ensureRunLifecycleSchema(db);
  const trees = await registeredTrees(projectRoot, runGit);
  for (const tree of trees) {
    tree.physicalKey = await identity.key(tree.path);
    await yieldToLoop();
  }
  // Index resume evidence once instead of reparsing every lifecycle per copy.
  // The removal transaction below still reads live rows with synchronous fences.
  opts.evidence = { lifecycles: new Map(), claims: new Map() };
  const lifecycles = db.prepare('SELECT * FROM worktree_run_lifecycle WHERE slug = ?').all(slug);
  const claims = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'runner_launch_claims'").get()
    ? db.prepare('SELECT worktree_path FROM runner_launch_claims WHERE worktree_path IS NOT NULL').all() : [];
  for (const [rows, index, pathOf] of [
    [lifecycles.filter(row => row.state !== 'cleaned'), opts.evidence.lifecycles, row => parse(row.ownership_json).worktreePath],
    [claims, opts.evidence.claims, row => row.worktree_path],
  ]) {
    for (const row of rows) {
      const pathKey = await identity.key(pathOf(row));
      if (!index.has(pathKey)) index.set(pathKey, []);
      index.get(pathKey).push(row);
      await yieldToLoop();
    }
  }
  const slots = db.prepare('SELECT * FROM worktree_dependency_pool WHERE slug = ?').all(slug);
  const copies = new Map();
  for (const tree of trees) {
    await yieldToLoop();
    const kind = await opts.kind(tree.path);
    if (kind) copies.set(await identity.key(tree.path), { path: tree.path, kind });
  }
  for (const slot of slots) {
    await yieldToLoop();
    if (slot.state === 'reclaimed' && !existsSync(slot.worktree_path)) continue;
    // An interrupted/failed removal can leave only the registration or row.
    // Keep that failure visible too, rather than silently dropping the copy.
    copies.set(await identity.key(slot.worktree_path), { path: slot.worktree_path, kind: 'pool', slotId: slot.slot_id });
  }
  const selected = opts.paths ? new Set(await Promise.all(opts.paths.map(path => identity.key(path)))) : null;
  const rows = [];
  for (const copy of copies.values()) {
    if (selected && !selected.has(await identity.key(copy.path))) continue;
    await yieldToLoop();
    const verdict = await eligibility(opts, copy, trees);
    rows.push({ ...copy, name: copy.kind === 'pool' ? `Working copy ${copy.slotId || basename(copy.path)}` : basename(copy.path),
      legacy: (await identity.key(copy.path))?.startsWith(`${await identity.key(resolve(projectRoot, '.worktrees'))}/`),
      ...verdict, message: messages[verdict.reason], lastError: copy.slotId ? poolRow(db, slug, copy.slotId)?.last_error : null,
      logicalBytes: null, reclaimableBytes: null });
  }
  // Nothing exists on disk for an absent copy; it occupies no space.
  for (const copy of rows) if (copy.reason === 'absent') Object.assign(copy, { logicalBytes: 0, reclaimableBytes: 0 });
  const measurable = rows.filter(copy => copy.reason !== 'absent');
  if (opts.measure !== false && measurable.length) {
    try {
      const measurements = await opts.measure(measurable.map(copy => copy.path));
      for (const copy of measurable) {
        const measured = measurements.find(item => item.path === copy.path);
        if (measured) Object.assign(copy, measured, { measurementError: measured.error });
      }
    } catch (error) { for (const copy of measurable) copy.measurementError = error.message; }
  }
  const total = field => rows.every(row => Number.isFinite(row[field])) ? rows.reduce((sum, row) => sum + row[field], 0) : null;
  return { copies: rows, logicalBytes: total('logicalBytes'), reclaimableBytes: total('reclaimableBytes'),
    readyToRemove: rows.filter(row => row.eligible).length, inUse: rows.filter(row => row.reason === 'in-use').length,
    measurementNote: 'Disk allocation excludes shared hardlinked files and link destinations. Only ready copies can be removed. Sizes can change before removal.' };
}

export async function reclaimWorkingCopies(options) {
  const opts = defaults(options);
  const { db, slug, projectRoot, runGit, paths = [] } = opts;
  const snapshot = await inspectWorkingCopies({ ...opts, measure: false });
  const results = [];
  for (const path of [...new Set(paths)]) {
    const copy = snapshot.copies.find(row => same(row.path, path));
    if (!copy || !copy.eligible) {
      results.push({ path, removed: false, reason: copy?.reason || 'unregistered', message: copy?.message || messages.unregistered });
      continue;
    }
    // Preview is not authority: admission uses this same SQLite CAS. Recheck
    // owners in its transaction, then eligibility under the held reservation.
    const claim = _immediateTransaction(db, () => {
      const refusal = admissionRefusal(db, slug, copy);
      if (refusal) return { ok: false, ...refusal };
      return claimPoolSlotRepair(db, { slug, slotId: copy.slotId, expectedStates: ['available'],
        targetState: 'rebuilding', expectedOwner: null });
    });
    if (!claim.ok) {
      results.push({ path, removed: false, reason: claim.reason, message: messages[claim.reason] || messages['state-changed'] });
      continue;
    }
    const repair = { generation: claim.generation, token: claim.token };
    const fence = { repairGeneration: claim.generation, repairToken: claim.token, expectedOwner: null, releaseRepair: true };
    let result;
    try {
      const checkOptions = await inspectionContext(opts);
      const trees = await registeredTrees(projectRoot, runGit);
      for (const tree of trees) tree.physicalKey = await checkOptions.identity.key(tree.path);
      const verdict = await eligibility(checkOptions, copy, trees, repair);
      if (!verdict.eligible) result = { removed: false, ...verdict, message: messages[verdict.reason] };
      else {
        const refusal = admissionRefusal(db, slug, copy, repair);
        if (refusal) result = { removed: false, ...refusal, message: messages[refusal.reason] };
        else {
          const managedRoot = removalRoot(projectRoot, copy.path);
          result = managedRoot ? await removeOwnedWorktree({ projectRoot, worktreePath: copy.path, force: true, runGit,
            dependencyModeEffective: 'install', managedRoot,
            ownership: { rowActive: false, ownerPid: null, worktreePath: copy.path } })
            : { removed: false, ...kept('unregistered'), message: messages.unregistered };
        }
      }
    } catch (error) { result = { removed: false, reason: 'unreadable', error: error.message }; }
    const removed = result.ok === true && result.removed === true;
    const locked = /EBUSY|EPERM|EACCES|locked|access.*denied|permission.*denied/i.test(String(result.error || ''));
    const message = removed ? 'Copy removed.' : result.message || messages[result.reason]
      || (result.partiallyRemoved ? 'Removal stopped partway through. This copy still needs cleanup.'
        : locked ? messages.locked : 'Orbit could not remove this copy safely. It has been kept; try again after closing programs using it.');
    // Failed removals remain visible with their reason on the existing row.
    setPoolSlotState(db, slug, copy.slotId, removed ? 'reclaimed' : (result.partiallyRemoved ? 'unavailable' : 'available'), {
      ...fence, expectedState: 'rebuilding', lastError: removed ? null : message,
      ...(removed ? { clearOwner: true, dependencyFingerprint: null, nativeVerification: null } : {}),
    });
    results.push({ ...result, path: copy.path, removed, message });
  }
  return { results, removed: results.filter(result => result.removed).length,
    kept: results.filter(result => !result.removed).length };
}
