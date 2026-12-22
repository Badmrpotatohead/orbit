// #6025 — chain workspace HTTP surface. Thin handlers over the tested chain
// modules; no policy lives here. Mounted from server.js like the other
// route splits. Everything requires localhost.
//
// Routes:
//   GET    /chains/:project                       — list chains + workspace + UI state
//   POST   /chains/:project                       — createChain { members, open, declaredBy }
//   POST   /chains/:project/:chainId/append       — { memberRowId }
//   POST   /chains/:project/:chainId/close
//   POST   /chains/:project/:chainId/cancel       — cancelRemainingChain (dirty → quarantine)
//   POST   /chains/:project/:chainId/merge        — USER-INITIATED clean merge
//   POST   /chains/:project/:chainId/apollo-prepare
//   POST   /chains/:project/:chainId/apollo-outcome  — { succeeded }
//   GET    /chains/:project/:chainId/rollback-plan
//   POST   /chains/:project/:chainId/rollback     — { confirmed: true } required
//   POST   /chains/:project/:chainId/accept-partial — { memberRowId }
//   POST   /chains/:project/:chainId/retry        — { memberRowId }
//   POST   /chains/:project/:chainId/inspect      — manual-inspection lease
//   POST   /chains/:project/:chainId/release-inspection — { leaseToken }

import {
  createChain, appendChainMember, closeChain, getChain,
  reconcileChainCompletionState, detectChainIntegration,
} from '../chain-lifecycle.js';
import { evaluateChainLinearEligibility, getChainWorkspace } from '../chain-eligibility.js';
import {
  classifyMemberTerminal, blockedSuccessors, cancelRemainingChain,
  planRollback, rollbackToBoundary, acceptPartialWorkAndContinue,
  retryInCurrentWorkspace, beginManualInspection, endManualInspection,
  CHAIN_COPY,
} from '../chain-recovery.js';
import { performCleanChainMerge, prepareApolloConflictResolution, resolveApolloMergeOutcome, chainIntegrationUiState } from '../chain-integration.js';
import { recoverChainHeadAfterCrash } from '../chain-workspace.js';
import { defaultRunGit } from '../worktree-run-isolation.js';
import { configuredCanonicalBranchForProject, resolveCanonicalRef } from '../worktree-run-isolation.js';

export function mountChainRoutes({ app, requireLocalhost, getDb, getProjectEntry, log = () => {} }) {
  const projectContext = (req, res) => {
    const slug = String(req.params.project || '').trim().toLowerCase();
    const entry = getProjectEntry(slug);
    if (!entry?.path) {
      res.status(404).json({ error: `unknown project ${slug}` });
      return null;
    }
    let canonicalRef = null;
    try {
      canonicalRef = resolveCanonicalRef({
        projectRoot: entry.path,
        configuredBranch: configuredCanonicalBranchForProject(entry),
      });
    } catch { /* surfaced per-route where integration state is needed */ }
    return { slug, entry, projectRoot: entry.path, canonicalRef };
  };

  const memberStatuses = (db, chain) => {
    const statuses = {};
    for (const rowId of chain.orderedMemberIds) {
      const row = db.prepare('SELECT id, status FROM prompts WHERE id = ?').get(Number(rowId));
      statuses[rowId] = classifyMemberTerminal(row);
    }
    return statuses;
  };

  const chainPayload = (db, ctx, chainId) => {
    const chain = getChain(db, chainId);
    if (!chain) return null;
    const workspace = getChainWorkspace(db, chainId);
    const statuses = memberStatuses(db, chain);
    const blocking = blockedSuccessors(chain, new Map(chain.orderedMemberIds.map(id => [id, db.prepare('SELECT status FROM prompts WHERE id = ?').get(Number(id))])));
    let ui = null;
    if (ctx.canonicalRef) {
      try {
        // Reconcile completion/integration state from detected reality first.
        reconcileChainCompletionState(db, chainId, {
          memberStatuses: statuses,
          integrationProbe: () => detectChainIntegration({ projectRoot: ctx.projectRoot, chainId, canonicalRef: ctx.canonicalRef }),
        });
        ui = chainIntegrationUiState(db, { projectRoot: ctx.projectRoot, chainId, canonicalRef: ctx.canonicalRef });
      } catch (err) {
        ui = { state: 'ui-state-unavailable', detail: err.message, offerMergeButton: false, offerApollo: false };
      }
    }
    return {
      ...getChain(db, chainId),
      workspace,
      memberStatuses: statuses,
      blockedMemberRowIds: blocking.blocked,
      blockingMemberRowId: blocking.blockingMember,
      ui,
      copy: { enabled: CHAIN_COPY.enabled },
    };
  };

  app.get('/chains/:project', requireLocalhost, (req, res) => {
    const ctx = projectContext(req, res);
    if (!ctx) return;
    const db = getDb();
    const rows = db.prepare('SELECT chain_id FROM chain_lifecycle WHERE project = ? ORDER BY created_at DESC').all(ctx.slug);
    res.json({ chains: rows.map(r => chainPayload(db, ctx, r.chain_id)).filter(Boolean) });
  });

  app.post('/chains/:project', requireLocalhost, (req, res) => {
    const ctx = projectContext(req, res);
    if (!ctx) return;
    const db = getDb();
    try {
      const members = Array.isArray(req.body?.members) ? req.body.members.map(Number) : [];
      const chainId = createChain(db, {
        projectId: ctx.slug,
        open: req.body?.open !== false,
        declaredBy: req.body?.declaredBy || 'api',
        initialMemberRowIds: members,
      });
      const eligibility = evaluateChainLinearEligibility(db, chainId);
      res.json({ ok: true, chainId, eligibility, chain: chainPayload(db, ctx, chainId) });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/chains/:project/:chainId/append', requireLocalhost, (req, res) => {
    const ctx = projectContext(req, res);
    if (!ctx) return;
    const db = getDb();
    try {
      const result = appendChainMember(db, req.params.chainId, Number(req.body?.memberRowId), {
        memberDeps: Array.isArray(req.body?.memberDeps) ? req.body.memberDeps.map(Number) : null,
      });
      res.json({ ok: true, ...result, eligibility: evaluateChainLinearEligibility(db, req.params.chainId) });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/chains/:project/:chainId/close', requireLocalhost, (req, res) => {
    const ctx = projectContext(req, res);
    if (!ctx) return;
    try {
      res.json({ ok: true, ...closeChain(getDb(), req.params.chainId) });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/chains/:project/:chainId/cancel', requireLocalhost, (req, res) => {
    const ctx = projectContext(req, res);
    if (!ctx) return;
    try {
      const result = cancelRemainingChain(getDb(), {
        chainId: req.params.chainId, projectRoot: ctx.projectRoot, confirmedBy: req.body?.confirmedBy || 'api',
      });
      res.json(result);
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  // USER-INITIATED merge. Never called automatically anywhere.
  app.post('/chains/:project/:chainId/merge', requireLocalhost, async (req, res) => {
    const ctx = projectContext(req, res);
    if (!ctx) return;
    if (!ctx.canonicalRef) return res.status(400).json({ ok: false, error: 'canonical branch unresolvable' });
    const db = getDb();
    const chain = getChain(db, req.params.chainId);
    if (!chain) return res.status(404).json({ ok: false, error: 'unknown chain' });
    const result = await performCleanChainMerge({
      db, projectRoot: ctx.projectRoot, project: { ...ctx.entry, slug: req.params.project }, chainId: req.params.chainId,
      canonicalRef: ctx.canonicalRef, memberStatuses: memberStatuses(db, chain), log,
    });
    res.status(result.ok ? 200 : 409).json({ ...result, chain: chainPayload(db, ctx, req.params.chainId) });
  });

  app.post('/chains/:project/:chainId/apollo-prepare', requireLocalhost, (req, res) => {
    const ctx = projectContext(req, res);
    if (!ctx) return;
    if (!ctx.canonicalRef) return res.status(400).json({ ok: false, error: 'canonical branch unresolvable' });
    const result = prepareApolloConflictResolution({
      projectRoot: ctx.projectRoot, chainId: req.params.chainId, canonicalRef: ctx.canonicalRef,
    });
    res.status(result.ok ? 200 : 409).json(result);
  });

  app.post('/chains/:project/:chainId/apollo-outcome', requireLocalhost, async (req, res) => {
    const ctx = projectContext(req, res);
    if (!ctx) return;
    if (!ctx.canonicalRef) return res.status(400).json({ ok: false, error: 'canonical branch unresolvable' });
    const db = getDb();
    const chain = getChain(db, req.params.chainId);
    if (!chain) return res.status(404).json({ ok: false, error: 'unknown chain' });
    const result = await resolveApolloMergeOutcome({
      db, projectRoot: ctx.projectRoot, project: { ...ctx.entry, slug: req.params.project }, chainId: req.params.chainId, canonicalRef: ctx.canonicalRef,
      apolloSucceeded: req.body?.succeeded === true,
      memberStatuses: memberStatuses(db, chain), log,
    });
    res.status(result.ok ? 200 : 409).json({ ...result, chain: chainPayload(db, ctx, req.params.chainId) });
  });

  app.get('/chains/:project/:chainId/rollback-plan', requireLocalhost, (req, res) => {
    const ctx = projectContext(req, res);
    if (!ctx) return;
    const memberRowId = req.query?.memberRowId ? Number(req.query.memberRowId) : null;
    res.json(planRollback(getDb(), { chainId: req.params.chainId, memberRowId }));
  });

  app.post('/chains/:project/:chainId/rollback', requireLocalhost, (req, res) => {
    const ctx = projectContext(req, res);
    if (!ctx) return;
    const result = rollbackToBoundary(getDb(), {
      chainId: req.params.chainId,
      memberRowId: req.body?.memberRowId ? Number(req.body.memberRowId) : null,
      confirmed: req.body?.confirmed === true,
      confirmedBy: req.body?.confirmedBy || 'api',
    });
    res.status(result.ok ? 200 : 400).json(result);
  });

  app.post('/chains/:project/:chainId/accept-partial', requireLocalhost, (req, res) => {
    const ctx = projectContext(req, res);
    if (!ctx) return;
    res.json(acceptPartialWorkAndContinue(getDb(), {
      chainId: req.params.chainId, memberRowId: Number(req.body?.memberRowId),
      confirmedBy: req.body?.confirmedBy || 'api', note: req.body?.note || null,
    }));
  });

  app.post('/chains/:project/:chainId/retry', requireLocalhost, (req, res) => {
    const ctx = projectContext(req, res);
    if (!ctx) return;
    res.json(retryInCurrentWorkspace(getDb(), {
      chainId: req.params.chainId, memberRowId: Number(req.body?.memberRowId),
    }));
  });

  // Crash recovery: a server restart between a member's commit and its
  // finalize leaves the workspace HEAD ahead of the recorded currentHead —
  // reuse verification then quarantines by design. This advances the record
  // iff the worktree HEAD DESCENDS from the recorded head (never a guess),
  // then lifts the quarantine so the next member can claim.
  app.post('/chains/:project/:chainId/recover-head', requireLocalhost, (req, res) => {
    const ctx = projectContext(req, res);
    if (!ctx) return;
    const db = getDb();
    const workspace = getChainWorkspace(db, req.params.chainId);
    if (!workspace?.worktreePath) return res.status(404).json({ ok: false, reason: 'no-workspace' });
    const head = defaultRunGit(workspace.worktreePath, ['rev-parse', 'HEAD'], { timeout: 10_000 });
    if (!head.ok) return res.status(409).json({ ok: false, reason: 'head-unreadable' });
    const verifiedCommit = String(req.body?.verifiedCommit || head.stdout.trim()).toLowerCase();
    const result = recoverChainHeadAfterCrash({
      db, chainId: req.params.chainId, projectRoot: ctx.projectRoot, verifiedCommit,
    });
    if (result.ok) {
      db.prepare(`UPDATE chain_workspaces SET state = 'provisioned',
          lease_holder_row_id = NULL, lease_token = NULL, lease_kind = NULL,
          lease_acquired_at = NULL, lease_heartbeat_at = NULL,
          lease_process_identity = NULL, lease_boot_id = NULL,
          updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
        WHERE chain_id = ?`).run(String(req.params.chainId));
    }
    res.status(result.ok ? 200 : 409).json({ ...result, chain: chainPayload(db, ctx, req.params.chainId) });
  });

  app.post('/chains/:project/:chainId/inspect', requireLocalhost, (req, res) => {
    const ctx = projectContext(req, res);
    if (!ctx) return;
    res.json(beginManualInspection(getDb(), { chainId: req.params.chainId, declaredBy: req.body?.declaredBy || 'api' }));
  });

  app.post('/chains/:project/:chainId/release-inspection', requireLocalhost, (req, res) => {
    const ctx = projectContext(req, res);
    if (!ctx) return;
    res.json(endManualInspection(getDb(), { chainId: req.params.chainId, leaseToken: String(req.body?.leaseToken || '') }));
  });
}
