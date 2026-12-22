// Operator-facing worktree maintenance — Prompt #7619.
//
// The panel behind these routes NEVER decides reapability. Both endpoints call
// the reaper's own predicate (`inventoryWorktrees` -> `classifyWorktree`), and
// the "kept because" sentence the operator reads is the predicate's
// `keptBecause`, carried through verbatim. The reap endpoint re-runs that same
// predicate at the moment of the request and removes only paths that are BOTH
// still reapable and explicitly confirmed by the operator.

import { resolve } from 'node:path';

import {
  inspectDependencyPoolSpace,
  inspectEmptyManagedRoots,
  managedRootMaintenanceContext,
  removeEmptyManagedRoots,
} from '../managed-root-maintenance.js';

import {
  DEFAULT_WORKTREE_RETENTION_DAYS,
  MAX_WORKTREE_RETENTION_DAYS,
  MIN_WORKTREE_RETENTION_DAYS,
  WORKTREE_REAP_RETENTION_SETTING,
  inventoryWorktrees,
  resolveRetentionDays,
} from '../worktree-reaper.js';

function presentEntry(entry) {
  return {
    path: entry.path,
    kind: entry.kind,
    branch: entry.branch || null,
    head: entry.headCommit || entry.head || null,
    ageDays: Number(entry.ageDays) || 0,
    ageMs: Number(entry.ageMs) || 0,
    owner: entry.owner || null,
    ownerPid: entry.ownerPid ?? null,
    queueRowId: entry.queueRowId ?? null,
    live: entry.live === true,
    unmergedCommits: Number(entry.unmergedCommits) || 0,
    uncommittedFiles: Number(entry.uncommittedFiles) || 0,
    holdsJunction: entry.holdsJunction === true,
    junctionCount: Number(entry.junctionCount) || 0,
    junctionPaths: (entry.junctionPaths || []).slice(0, 10),
    nestedWorktrees: Number(entry.nestedWorktrees) || 0,
    registered: entry.registered !== false,
    reapable: entry.reapable === true,
    keptReason: entry.keptReason || null,
    // Single source: this string is the reaper predicate's, not the panel's.
    keptBecause: entry.keptBecause || null,
    keptDetail: entry.keptDetail || null,
    salvageRefs: entry.salvageRefs || [],
    salvaged: entry.salvaged ?? null,
    salvageError: entry.salvageError || null,
    stateError: entry.stateError || null,
  };
}

export function mountWorktreeMaintenanceRoutes({
  app,
  requireLocalhost,
  express,
  getProjects,
  getDb = () => null,
  runGit = undefined,
  getActiveSessionWorktreePaths = () => [],
  isSessionClaimed = () => false,
  runReapSweep = null,
  log = () => {},
  inspectPoolSpace = inspectDependencyPoolSpace,
  inspectEmptyRoots = inspectEmptyManagedRoots,
  removeEmptyRoots = removeEmptyManagedRoots,
} = {}) {
  const poolSnapshots = new Map();
  const projectFor = slug => {
    const projects = getProjects() || {};
    const project = projects[slug];
    return project?.path ? project : null;
  };

  const buildInventory = async (slug, project, retentionDays = null) => inventoryWorktrees({
    projectRoot: resolve(project.path),
    projectEntry: project,
    db: getDb(),
    ...(runGit ? { runGit } : {}),
    activeSessionWorktreePaths: getActiveSessionWorktreePaths(),
    isSessionClaimed,
    retentionDays,
    // The confirmation path repeats the inventory with the full junction scan.
    // Listing avoids walking every dependency tree, which caused Orbit's own
    // panel to exceed 120 seconds. Removal remains fail-closed.
    scanJunctions: false,
    // Enumerate the managed root directly. `git worktree list` on Orbit's
    // historical registry exceeded its 60-second command bound and hid every
    // run/session folder from the panel.
    diskFirst: true,
  });

  const poolSpaceFor = async project => {
    const projectRoot = resolve(project.path);
    const cacheKey = projectRoot.toLowerCase();
    let state = poolSnapshots.get(cacheKey);
    if (!state) {
      state = { value: null, promise: null };
      state.promise = Promise.resolve(inspectPoolSpace({ projectRoot })).then(value => (state.value = value, value));
      poolSnapshots.set(cacheKey, state);
    }
    if (state.value) return state.value;
    // The route has a measured 30-second requirement. Reserve ten seconds for
    // Git inventory/serialization and let the allocation walk continue in the
    // shared cache if it needs longer than the remaining twenty.
    return Promise.race([
      state.promise,
      new Promise(resolvePending => {
        const timer = setTimeout(() => resolvePending({ measurementPending: true, slots: null,
          logicalBytes: null, reclaimableBytes: null, roots: [], measurementNote: 'Pool measurement is still running; refresh to read the cached result.' }), 20_000);
        timer.unref?.();
      }),
    ]);
  };

  const emptyRootContext = () => managedRootMaintenanceContext({
    projects: getProjects() || {},
    db: getDb(),
    activeSessionWorktreePaths: getActiveSessionWorktreePaths(),
  });

  // GET /api/worktree-maintenance/:slug — the panel's whole data source.
  app.get('/api/worktree-maintenance/:slug', requireLocalhost, async (req, res) => {
    const slug = String(req.params.slug || '').trim();
    const project = projectFor(slug);
    if (!project) return res.status(404).json({ ok: false, error: 'Project not found.' });
    try {
      const [inventory, poolSpace] = await Promise.all([buildInventory(slug, project), poolSpaceFor(project)]);
      if (!inventory.ok) return res.status(503).json({ ok: false, error: inventory.error });
      const emptyRoots = inspectEmptyRoots(emptyRootContext());
      const entries = inventory.entries.map(presentEntry);
      return res.json({
        ok: true,
        project: slug,
        projectRoot: inventory.projectRoot,
        generatedAt: inventory.generatedAt,
        canonicalRef: inventory.canonicalRef,
        comparisonRefResolved: inventory.comparisonRefResolved !== false,
        retention: {
          days: inventory.retentionDays,
          setting: WORKTREE_REAP_RETENTION_SETTING,
          default: DEFAULT_WORKTREE_RETENTION_DAYS,
          min: MIN_WORKTREE_RETENTION_DAYS,
          max: MAX_WORKTREE_RETENTION_DAYS,
          configured: resolveRetentionDays(project),
        },
        counts: {
          total: entries.length,
          reapable: entries.filter(entry => entry.reapable).length,
          kept: entries.filter(entry => !entry.reapable).length,
          withJunctions: entries.filter(entry => entry.holdsJunction).length,
          unregistered: inventory.unregistered.length,
        },
        entries,
        poolSpace,
        emptyLeftoverRoots: emptyRoots.candidates,
        emptyLeftoverRootErrors: emptyRoots.errors,
        // Reported as a separate finding, never reaped by this surface.
        unregistered: inventory.unregistered,
      });
    } catch (error) {
      log(`[worktree-maintenance] ${slug}: inventory failed — ${error?.message || error}`);
      return res.status(500).json({ ok: false, error: error?.message || String(error) });
    }
  });

  app.post('/api/worktree-maintenance/:slug/reap-empty-roots', requireLocalhost, express.json(), async (req, res) => {
    const slug = String(req.params.slug || '').trim();
    if (!projectFor(slug)) return res.status(404).json({ ok: false, error: 'Project not found.' });
    if (req.body?.confirm !== true) {
      return res.status(400).json({ ok: false, error: 'Empty leftover root removal is irreversible and requires explicit operator confirmation.' });
    }
    const paths = Array.isArray(req.body?.paths) ? req.body.paths.map(String).filter(Boolean) : [];
    if (!paths.length) return res.status(400).json({ ok: false, error: 'No empty leftover roots were confirmed, so nothing was removed.' });
    try {
      const result = removeEmptyRoots({ ...emptyRootContext(), paths });
      log(`[worktree-maintenance] empty leftover roots confirmed=${paths.length} removed=${result.removed} kept=${result.kept}`);
      return res.json({ ok: true, ...result });
    } catch (error) {
      log(`[worktree-maintenance] empty leftover root removal failed — ${error?.message || error}`);
      return res.status(500).json({ ok: false, error: error?.message || String(error) });
    }
  });

  // POST /api/worktree-maintenance/:slug/reap — reap everything currently
  // reapable. `confirm: true` plus the exact paths the operator saw in the
  // confirmation are both required; a request without them changes nothing, so
  // cancelling the dialog leaves every tree untouched.
  app.post('/api/worktree-maintenance/:slug/reap', requireLocalhost, express.json(), async (req, res) => {
    const slug = String(req.params.slug || '').trim();
    const project = projectFor(slug);
    if (!project) return res.status(404).json({ ok: false, error: 'Project not found.' });
    if (req.body?.confirm !== true) {
      return res.status(400).json({ ok: false, error: 'This action is irreversible and requires an explicit confirmation.' });
    }
    const confirmedPaths = Array.isArray(req.body?.paths) ? req.body.paths.map(String).filter(Boolean) : [];
    if (!confirmedPaths.length) {
      return res.status(400).json({ ok: false, error: 'No worktrees were confirmed, so nothing was removed.' });
    }
    if (typeof runReapSweep !== 'function') {
      return res.status(503).json({ ok: false, error: 'The worktree reaper is not available in this process.' });
    }
    try {
      const results = await runReapSweep('operator-panel', { slug, onlyPaths: confirmedPaths });
      const forProject = (Array.isArray(results) ? results : []).find(entry => entry?.slug === slug) || null;
      const reap = forProject?.reap || null;
      if (!reap?.ok) {
        return res.status(503).json({ ok: false, error: reap?.error || forProject?.error || 'The reap pass did not complete.' });
      }
      return res.json({
        ok: true,
        project: slug,
        removed: reap.reaped.map(item => item.path),
        refused: reap.refusals,
        parked: reap.parked,
        summary: reap.summary,
      });
    } catch (error) {
      log(`[worktree-maintenance] ${slug}: reap failed — ${error?.message || error}`);
      return res.status(500).json({ ok: false, error: error?.message || String(error) });
    }
  });
}
