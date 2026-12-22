// Global managed-root inventory. Empty leftovers are reported by the existing
// worktree-maintenance surface and removed only after an operator confirms the
// exact paths. Directory-only removal is intentionally non-recursive.
import { existsSync, lstatSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { managedWorktreeBaseDirectories, managedWorktreeRoots } from './managed-worktree-locations.js';
import { physicalPathKey } from './physical-path-identity.js';
import { runScanTaskInWorker } from './scan-executor.js';

export const EMPTY_MANAGED_ROOT_MIN_AGE_MS = 24 * 60 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const key = value => physicalPathKey(value) || resolve(String(value || '')).replaceAll('\\', '/').toLowerCase();
const inside = (candidate, parent) => {
  const rel = relative(resolve(parent), resolve(candidate));
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..\\`) && !rel.startsWith('../'));
};
const safeEntries = path => { try { return readdirSync(path, { withFileTypes: true }); } catch { return null; } };

function databaseReferences(db) {
  if (!db?.prepare) return [];
  const found = [];
  const reads = [
    ['SELECT worktree_path AS path FROM worktree_dependency_pool WHERE worktree_path IS NOT NULL', row => row.path],
    ["SELECT ownership_json AS value FROM worktree_run_lifecycle WHERE ownership_json IS NOT NULL AND state <> 'cleaned'", row => {
      try { return JSON.parse(row.value).worktreePath; } catch { return null; }
    }],
    ["SELECT cwd_override AS path, metadata AS value FROM prompts WHERE (cwd_override IS NOT NULL OR metadata IS NOT NULL) AND lower(status) NOT IN ('completed','complete','partial','failed','failed_setup','launch_failed','cancelled','superseded','evidence_incomplete','evidence_conflict','complete_unknown','cleared_error')", row => {
      if (row.path) found.push(row.path);
      try { return JSON.parse(row.value || '{}').worktreeRunOwnership?.worktreePath; } catch { return null; }
    }],
  ];
  for (const [sql, pathOf] of reads) {
    try { for (const row of db.prepare(sql).all()) { const path = pathOf(row); if (path) found.push(path); } } catch { /* schema not mounted */ }
  }
  return found;
}

export function managedRootMaintenanceContext({ projects = {}, db = null, activeSessionWorktreePaths = [] } = {}) {
  const bases = new Map();
  const references = new Map();
  for (const project of Object.values(projects || {})) {
    if (!project?.path || !existsSync(project.path)) continue;
    try {
      for (const base of managedWorktreeBaseDirectories(project.path)) bases.set(key(base), base);
      for (const root of managedWorktreeRoots(project.path)) references.set(key(root), root);
    } catch { /* an unreadable project cannot authorize deletion */ }
  }
  for (const path of [...databaseReferences(db), ...(activeSessionWorktreePaths || [])]) {
    if (path) references.set(key(path), path);
  }
  return { baseDirectories: [...bases.values()], referencedPaths: [...references.values()] };
}

function inspectCandidate(path, { referencedPaths, nowMs, minimumAgeMs }) {
  let info;
  try { info = lstatSync(path); } catch { return null; }
  if (!info.isDirectory() || info.isSymbolicLink()) return null;
  const ageMs = Math.max(0, nowMs - (Number(info.birthtimeMs) || Number(info.ctimeMs) || Number(info.mtimeMs) || nowMs));
  if (ageMs < minimumAgeMs) return null;
  if (referencedPaths.some(reference => inside(reference, path) || inside(path, reference))) return null;
  const children = safeEntries(path);
  if (!children?.length || children.some(child => !child.isDirectory() || child.isSymbolicLink())) return null;
  const childPaths = [];
  const removableFiles = [];
  for (const child of children) {
    const childPath = join(path, child.name);
    let childInfo;
    try { childInfo = lstatSync(childPath); } catch { return null; }
    if (!childInfo.isDirectory() || childInfo.isSymbolicLink()) return null;
    const contents = safeEntries(childPath);
    if (contents == null || contents.length > 1) return null;
    if (contents.length === 1) {
      const markerEntry = contents[0];
      const markerPath = join(childPath, markerEntry.name);
      let markerInfo;
      let marker;
      try {
        markerInfo = lstatSync(markerPath);
        marker = JSON.parse(readFileSync(markerPath, 'utf8'));
      } catch { return null; }
      if (markerEntry.name !== '.orbit-managed-root.json' || !markerInfo.isFile() || markerInfo.isSymbolicLink()
          || marker?.repositoryId !== basename(path) || typeof marker?.projectId !== 'string') return null;
      removableFiles.push(markerPath);
    }
    childPaths.push(childPath);
  }
  return { path, ageMs, ageDays: Math.floor(ageMs / 86_400_000), emptySubfolders: childPaths, removableFiles };
}

export function inspectEmptyManagedRoots({ baseDirectories = [], referencedPaths = [], now = () => Date.now(),
  minimumAgeMs = EMPTY_MANAGED_ROOT_MIN_AGE_MS } = {}) {
  const nowMs = Number(now()) || Date.now();
  const candidates = [];
  const errors = [];
  for (const base of [...new Map(baseDirectories.map(path => [key(path), resolve(path)])).values()]) {
    const entries = safeEntries(base);
    if (entries == null) { if (existsSync(base)) errors.push({ path: base, error: 'managed root is unreadable' }); continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || !UUID.test(entry.name)) continue;
      const candidate = inspectCandidate(join(base, entry.name), { referencedPaths, nowMs, minimumAgeMs });
      if (candidate) candidates.push(candidate);
    }
  }
  return { candidates, count: candidates.length, errors, minimumAgeMs, generatedAt: new Date(nowMs).toISOString() };
}

export function removeEmptyManagedRoots({ paths = [], baseDirectories = [], referencedPaths = [], now = () => Date.now(),
  minimumAgeMs = EMPTY_MANAGED_ROOT_MIN_AGE_MS } = {}) {
  const snapshot = inspectEmptyManagedRoots({ baseDirectories, referencedPaths, now, minimumAgeMs });
  const eligible = new Map(snapshot.candidates.map(candidate => [key(candidate.path), candidate]));
  const allowedBases = baseDirectories.map(path => resolve(path));
  const results = [];
  for (const requested of [...new Set(paths.map(path => resolve(path)))]) {
    const candidate = eligible.get(key(requested));
    if (!candidate || !allowedBases.some(base => inside(requested, base) && resolve(requested) !== base)) {
      results.push({ path: requested, removed: false, reason: 'candidate-changed-or-referenced' });
      continue;
    }
    try {
      for (const file of candidate.removableFiles) unlinkSync(file);
      for (const child of candidate.emptySubfolders) rmdirSync(child);
      rmdirSync(candidate.path);
      results.push({ path: candidate.path, removed: true });
    } catch (error) {
      results.push({ path: candidate.path, removed: false, reason: error?.message || String(error) });
    }
  }
  return { results, removed: results.filter(result => result.removed).length, kept: results.filter(result => !result.removed).length };
}

export async function inspectDependencyPoolSpace({ projectRoot,
  measure = paths => runScanTaskInWorker('working-copy-space', { paths }, { waitForCapacity: true }) } = {}) {
  const pools = [];
  for (const root of managedWorktreeRoots(projectRoot)) {
    const path = join(root, 'dependency-pool');
    let entries;
    try { entries = readdirSync(path, { withFileTypes: true }); } catch { continue; }
    const slots = entries.filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && /^slot-[1-9]\d*$/.test(entry.name));
    if (slots.length) pools.push({ path, slots: slots.length });
  }
  if (!pools.length) return { slots: 0, logicalBytes: 0, reclaimableBytes: 0, roots: [], measurementNote: 'Link destinations are not followed.' };
  let measurements;
  try { measurements = await measure(pools.map(pool => pool.path)); }
  catch (error) { measurements = pools.map(pool => ({ path: pool.path, logicalBytes: null, reclaimableBytes: null, error: error.message })); }
  const roots = pools.map(pool => ({ ...pool, ...(measurements.find(item => key(item.path) === key(pool.path)) || { logicalBytes: null, reclaimableBytes: null, error: 'measurement missing' }) }));
  const total = field => roots.every(root => Number.isFinite(root[field])) ? roots.reduce((sum, root) => sum + root[field], 0) : null;
  return { slots: roots.reduce((sum, root) => sum + root.slots, 0), logicalBytes: total('logicalBytes'),
    reclaimableBytes: total('reclaimableBytes'), roots,
    measurementNote: 'Private disk allocation excludes shared hardlinked files and link destinations.' };
}
