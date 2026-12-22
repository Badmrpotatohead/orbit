// ── Coordinator Mode routes (Phase 2f modular split) ──────────────────────
// Extracted from src/server.js — see context/audits/audit-1792-server-split.md §52.
//
// Mounts 20 /coordinators/* routes on the passed Express app:
//   • GET  /coordinators                                — list by status
//   • GET  /coordinators/:id                            — get with subtasks + conflict detection
//   • POST /coordinators/:id/retry-decompose            — retry failed-decompose
//   • GET  /coordinators/:id/qa-detail                  — QA detail for the coordinator's prompt
//   • GET  /coordinators/:id/diff                       — integration-branch diff
//   • POST /coordinators/:id/merge                      — merge integration branch into target
//   • GET  /coordinators/:id/subtasks/:subtaskId/stream — SSE stream of subtask output
//   • POST /coordinators/:id/subtasks/:subtaskId/{retry,respond,skip}
//   • POST /coordinators/:id/{retry-failed, skip-failed, cancel, recover, force-reset, cancel-remaining}
//   • POST /coordinators/create                         — direct-create coordinator
//   • POST /coordinators/decompose-preview              — preview a planned decomposition
//   • PATCH /coordinators/:id/plan                      — update plan
//   • POST /coordinators/:id/approve-gate1              — Gate-1 approval
//
// What deliberately STAYS in server.js (per Phase 2f hard rules — anything
// called from queue runner, spawn fast-path, or MCP server stays):
//   • _qaRegistry — Phase 2e left it at createApp scope. NOT actually used
//     inside the coordinator block (verified via grep, 0 references), so it
//     is not a factory param. The user's brief mentioned it defensively.
//   • _coordSubtaskBuffers — Map declared at server.js:5116 (createApp scope).
//     ALSO consumed by spawn-area helpers (server.js:5160-5182). Reference is
//     const-bound on a Map, so passing it directly works (mutation through
//     the captured ref reaches both consumers).
//   • _claudePath — module-level let in server.js (line 194). Set late in
//     startOrbit() preflight (line 28281). Same trap as _startupVersion in
//     Phase 2d: a once-captured value would always read the initial 'claude'
//     fallback. Passed as a getter and called lazily inside the route.
//   • broadcastDeployEvent + spawnClaudeCode — closure-bound. Passed via factory.
//
// Helpers imported directly from peer modules (no closure state):
//   • All queue.js coord helpers (getCoordinator, updateCoordinatorStatus,
//     createSubtaskQueueEntry, approveCoordinatorGate1, etc.) — already
//     standalone exports, no factory wrapping needed.
//   • spawnAgent from spawn-helpers.js
//   • log from logger.js

import express from 'express';
import { spawn } from '../managed-child-process.js';
import { log } from '../logger.js';
import { getAiAccessGate } from '../ai-access-gate.js';
import { computeCoordinatorCostProjection } from '../coordinator-cost-estimate.js';
import { spawnAgent } from '../spawn-helpers.js';
import { tryResolveExemptMergeConflictAsync } from '../completion-log-exempt-merge.js';
import { runGitInWorker } from '../git-executor.js';
import { resolvePublicationContract } from '../publication-contract.js';
import { resolveAuthoritativePublications } from '../authoritative-publication-resolver.js';
import {
  getCoordinator,
  getActiveCoordinators,
  getSubtasksByCoordinator as getCoordinatorSubtasks,
  updateCoordinatorStatus,
  updateSubtaskStatus,
  updateCoordinatorPlan,
  approveCoordinatorGate1,
  stageCoordinatorApproval,
  validateCoordinatorApproval,
  createSubtaskQueueEntry,
  prepareCoordinatorRetry,
  resettleCoordinatorSubtasksFromBranches,
  createCoordinatorWithSubtasks,
  deleteFailedDecomposeCoordinator,
  setCoordinatorDecomposeError,
  skipSubtask as queueSkipSubtask,
  recoverOrphanCoordinator,
  getSubtaskById,
  getById as queueGetById,
  updateStatus as queueUpdateStatus,
  setSubtaskVerification,
  createFollowUpSubtask,
  cancelCoordinatorCascade,
  cleanupCoordinatorWorktreesAsync,
  ensureCoordinatorIntegrationBranchAsync,
  deriveCoordinatorParentState,
} from '../queue.js';

// #4024 — In-process advisory lock: prevents two concurrent merge requests for the
// SAME coordinator from interleaving git operations and corrupting the repo. A second
// request while one is in flight gets a 409 Conflict. Keyed by numeric coordinator id.
const _coordMergeInFlight = new Set();

export const DEFAULT_COORDINATOR_LIST_STATUSES = Object.freeze(['pending_gate1', 'approved_gate1', 'executing', 'pending_gate2', 'pending_gate2_with_failures', 'blocked_by_failed_subtask', 'running', 'merged', 'cancelled']);

// GET /coordinators's read. #8515 — shared with orbit_coordinator_plans_list.
// `statuses` is the route's comma-separated query value (or an array).
export function listCoordinatorsByStatus(statuses, { readCoordinators = getActiveCoordinators } = {}) {
  const statusList = Array.isArray(statuses)
    ? statuses.map(s => String(s).trim()).filter(Boolean)
    : statuses
      ? String(statuses).split(',').map(s => s.trim()).filter(Boolean)
      : [...DEFAULT_COORDINATOR_LIST_STATUSES];
  return readCoordinators(statusList);
}

// GET /coordinators/:id's read model: the coordinator with parsed subtasks,
// server-side file conflicts, cost projection and parent state. Null when the
// coordinator does not exist. #8515 — shared with orbit_coordinator_plan_get.
// SELECTs only; nothing is written.
export function readCoordinatorDetail(id, {
  config,
  readCoordinator = getCoordinator,
  readSubtasks = getCoordinatorSubtasks,
} = {}) {
  const coordinator = readCoordinator(id);
  if (!coordinator) return null;
  const rawSubtasks = readSubtasks(id);

  // Parse JSON fields per subtask
  const subtasks = rawSubtasks.map(st => ({
    ...st,
    files_touched: st.files_touched ? (() => { try { return JSON.parse(st.files_touched); } catch { return []; } })() : [],
    depends_on: st.depends_on ? (() => { try { return JSON.parse(st.depends_on); } catch { return []; } })() : [],
  }));

  // Server-side conflict detection: build file → [subtask] map
  const fileToSubtasks = new Map();
  for (const st of subtasks) {
    for (const f of (st.files_touched || [])) {
      const norm = f.replace(/\\/g, '/');
      if (!fileToSubtasks.has(norm)) fileToSubtasks.set(norm, []);
      fileToSubtasks.get(norm).push(st);
    }
  }

  // Attach per-subtask conflicts
  const enrichedSubtasks = subtasks.map(st => {
    const conflicts = [];
    const seen = new Set();
    for (const f of (st.files_touched || [])) {
      const norm = f.replace(/\\/g, '/');
      for (const other of (fileToSubtasks.get(norm) || [])) {
        if (other.id === st.id) continue;
        const existing = conflicts.find(c => c.subtask_id === other.id);
        if (existing) {
          if (!existing.files.includes(norm)) existing.files.push(norm);
        } else {
          conflicts.push({ subtask_id: other.id, subtask_title: other.title, files: [norm] });
        }
        seen.add(other.id);
      }
    }
    return { ...st, conflicts };
  });

  let advisor = null;
  try { advisor = coordinator.advisor ? JSON.parse(coordinator.advisor) : null; } catch { advisor = null; }
  const costProjection = computeCoordinatorCostProjection({
    subtasks: enrichedSubtasks,
    config,
  });
  const parentState = deriveCoordinatorParentState(enrichedSubtasks);

  return { ...coordinator, advisor, cost_projection: costProjection, parent_state: parentState, subtasks: enrichedSubtasks };
}

export function mountCoordinatorRoutes({
  app,
  config,
  requireLocalhost,
  broadcastDeployEvent,
  spawnClaudeCode,
  // Map declared at createApp scope (server.js:5116). Mutation through this
  // reference is visible to the spawn-area producer too.
  _coordSubtaskBuffers,
  // Lazy getter for module-level _claudePath (set late in startOrbit preflight):
  getClaudePath,
  resolveProject,
  getSpawnEnv,
  // Kills a running child subtask's process tree during a cascade cancel.
  // Without it, cancelCoordinatorCascade can't signal live children — they
  // finalize 'detachment_failed' (a non-terminal, still-blocking state) and
  // never leave the pipeline. server.js binds this to _signalCoordinatorChildCancel.
  signalCoordinatorChildCancel = null,
}) {
  const gateCoordinatorAuthority = (id, res) => {
    const authority = validateCoordinatorApproval(id);
    if (authority.allowed) return true;
    res.status(403).json({ error: authority.error, code: authority.code });
    return false;
  };
  const sendCoordinatorError = (res, error) => res.status(
    error.code === 'automated_approval_not_permitted' ? 403
      : error.code === 'COORDINATOR_PLAN_ACTIVE_CHILD' ? 409
      : error.code === 'COORDINATOR_PLAN_INVALID' ? 400 : 500,
  ).json({ error: error.message, ...(error.code ? { code: error.code } : {}) });
  app.post('/coordinators/:id/prepare-native-approval', requireLocalhost, (req, res) => {
    const coordinator = getCoordinator(Number(req.params.id));
    if (!coordinator) return res.status(404).json({ error: 'Coordinator not found' });
    if (coordinator.status !== 'pending_gate1') return res.status(409).json({ error: 'Coordinator is not awaiting plan approval.' });
    return res.json(stageCoordinatorApproval(coordinator.id));
  });
  // ==========================================================================
  // Coordinator Mode endpoints (#470)
  // ==========================================================================

  // GET /coordinators — list coordinators by status (comma-separated query param)
  app.get('/coordinators', (req, res) => {
    try {
      res.json(listCoordinatorsByStatus(req.query.statuses));
    } catch (err) { sendCoordinatorError(res, err); }
  });

  // GET /coordinators/:id — get coordinator with subtasks (includes depends_on + server-side conflict detection)
  app.get('/coordinators/:id', (req, res) => {
    try {
      const detail = readCoordinatorDetail(Number(req.params.id), { config });
      if (!detail) return res.status(404).json({ error: 'Coordinator not found' });
      res.json(detail);
    } catch (err) { sendCoordinatorError(res, err); }
  });

  // POST /coordinators/:id/retry-decompose — re-invoke orbit_decompose for a failed coordinator (#763b)
  app.post('/coordinators/:id/retry-decompose', async (req, res) => {
    try {
      const id = Number(req.params.id);
      const failed = getCoordinator(id);
      if (!failed) return res.status(404).json({ error: 'Coordinator not found' });
      if (failed.status !== 'decompose_failed') {
        return res.status(400).json({ error: `Coordinator ${id} is not in decompose_failed state (status=${failed.status})` });
      }
      let stored = {};
      try { stored = JSON.parse(failed.decompose_error || '{}'); } catch {}
      const task = (req.body && req.body.task) || stored.task;
      const projectSlug = (req.body && req.body.project) || stored.project || failed.project;
      const maxSubtasks = Math.min(Math.max(Math.floor((req.body && req.body.max_subtasks) || stored.max_subtasks || 5), 1), 8);
      if (!task) return res.status(400).json({ error: 'Original task missing — cannot retry.' });

      const { project, error } = resolveProject(projectSlug);
      if (error) return res.status(400).json({ error });
      if (!project.path) return res.status(400).json({ error: `Project '${projectSlug}' has no path configured.` });

      let baseCommit = failed.base_commit;
      // Sprint 3.2: migrated execSync template-string → spawnAgent (shell: false).
      const _bcRes = await spawnAgent({
        cmd: 'git', args: ['rev-parse', 'HEAD'], cwd: project.path, projectRoot: project.path,
        timeoutMs: 10000, label: `git-rev-parse:${projectSlug}`,
      }).catch(() => null);
      if (_bcRes?.code === 0) baseCommit = _bcRes.stdout.trim();

      let claudeMdContent = '';
      try {
        const claudeMdPath = join(project.path, 'CLAUDE.md');
        const stat = statSync(claudeMdPath);
        if (stat.size < 10000) claudeMdContent = (await fs.readFile(claudeMdPath, 'utf8')).trim();
      } catch {}

      const systemPrompt = `You are a task decomposition engine for a software project. Break the given task into ≤${maxSubtasks} parallel subtasks suitable for execution in separate git worktrees.

Rules:
- Each subtask must be independently executable in its own worktree
- Group subtasks into phases (positive integers starting at 1) — subtasks in the same phase run in parallel, higher phases wait for lower phases to complete
- Phase 1 subtasks must not depend on any other subtask
- Each subtask needs a clear, specific title and a detailed prompt that a Claude Code session can execute
- Include shared_context: any information all subtasks need (architecture notes, conventions, etc.)
- Each subtask must include files_touched: list every file the subtask will create, edit, or delete (relative paths from project root). Use [] for read-only subtasks. If genuinely unknown, list the most likely files — do not omit the field.
- Each subtask may include depends_on: array of 0-based subtask indices (from this same response) that must complete before this subtask starts. Use [] if none. This supplements phase ordering for fine-grained dependencies within or across phases.
- Respond ONLY with valid JSON — no markdown, no explanation, no code fences

${claudeMdContent ? `Project CLAUDE.md (conventions/rules):\n${claudeMdContent}\n` : ''}

JSON schema for your response:
{
  "shared_context": "string — context all subtasks need",
  "subtasks": [
    {
      "title": "string — short descriptive title (15-80 chars)",
      "prompt": "string — full detailed prompt for Claude Code (80+ chars)",
      "phase": 1,
      "files_touched": ["src/example.js", "src/other.js"],
      "depends_on": []
    }
  ]
}`;

      const fullInput = `${systemPrompt}\n\n---\n\nTASK:\n${task}`;
      const decomposeModel = 'claude-sonnet-5';

      // Sprint 3.3: migrated raw spawn() → spawnAgent. BUFFERED — full
      // stdout/stderr collected for JSON parsing of the decomposition response.
      // Prompt content delivered via opts.stdin (HIGH-004). getSpawnEnv may
      // include ANTHROPIC_API_KEY when claudeAuthMode=api_key (SECRET pattern),
      // so allowSecretsInEnv: true.
      async function runClaudeDecompose() {
        try {
          const res2 = await spawnAgent({
            cmd: getClaudePath(),
            args: ['--print', '--model', decomposeModel, '--dangerously-skip-permissions'],
            cwd: project.path,
            projectRoot: project.path,
            stdin: fullInput,
            env: getSpawnEnv(projectSlug),
            allowSecretsInEnv: true,
            label: `claude-decompose:${projectSlug}`,
            timeoutMs: 180_000,
          });
          const failPattern = detectClaudeFailure(res2.stdout, res2.stderr);
          if (failPattern && /rate limit/i.test(failPattern.source)) {
            return { ok: false, category: 'rate_limit', message: `Claude Code rate limit: ${failPattern.source}` };
          }
          if (res2.code !== 0) {
            return { ok: false, category: 'cli', message: `Claude Code exited ${res2.code}: ${(res2.stderr || res2.stdout).slice(-300)}` };
          }
          if (failPattern) {
            return { ok: false, category: 'cli', message: `Claude Code failure pattern: ${failPattern.source}` };
          }
          return { ok: true, stdout: res2.stdout };
        } catch (err) {
          if (/timed out/.test(err.message || '')) {
            return { ok: false, category: 'cli', message: 'Claude Code CLI timed out after 180s' };
          }
          return { ok: false, category: 'cli', message: err.message || String(err) };
        }
      }

      const result = await runClaudeDecompose();
      if (!result.ok) {
        const errObj = { category: result.category, message: result.message, task, max_subtasks: maxSubtasks, project: projectSlug };
        try { setCoordinatorDecomposeError(id, errObj); } catch {}
        return res.status(502).json({ error: 'orbit_decompose failed', decompose_error: errObj });
      }

      let parsed;
      try {
        let cleaned = (result.stdout || '').trim();
        const fenceMatch = cleaned.match(/```(?:json)?\s*\n([\s\S]*?)\n?```/);
        if (fenceMatch) cleaned = fenceMatch[1].trim();
        else if (cleaned.startsWith('```')) cleaned = cleaned.replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```\s*$/, '');
        if (!cleaned.startsWith('{')) {
          const braceMatch = cleaned.match(/\{[\s\S]*\}/);
          if (braceMatch) cleaned = braceMatch[0];
        }
        parsed = JSON.parse(cleaned);
      } catch (parseErr) {
        const errObj = { category: 'parse', message: parseErr.message, task, max_subtasks: maxSubtasks, project: projectSlug };
        try { setCoordinatorDecomposeError(id, errObj); } catch {}
        return res.status(502).json({ error: 'Failed to parse decomposition response as JSON.', decompose_error: errObj });
      }

      const subtasks = parsed.subtasks;
      if (!Array.isArray(subtasks) || subtasks.length === 0) {
        const errObj = { category: 'parse', message: 'Decomposition returned 0 subtasks.', task, max_subtasks: maxSubtasks, project: projectSlug };
        try { setCoordinatorDecomposeError(id, errObj); } catch {}
        return res.status(502).json({ error: 'Decomposition returned 0 subtasks.', decompose_error: errObj });
      }
      for (const st of subtasks) {
        if (!st.title || typeof st.title !== 'string') return res.status(502).json({ error: 'Subtask missing title' });
        if (!st.prompt || typeof st.prompt !== 'string') return res.status(502).json({ error: 'Subtask missing prompt' });
        if (!st.phase || typeof st.phase !== 'number' || st.phase < 1) st.phase = 1;
        if (!Array.isArray(st.files_touched)) st.files_touched = [];
        if (!Array.isArray(st.depends_on)) st.depends_on = [];
      }
      const finalSubtasks = subtasks.slice(0, maxSubtasks);

      let dbResult;
      try {
        dbResult = createCoordinatorWithSubtasks({
          project: projectSlug,
          title: task.slice(0, 80).trim(),
          base_commit: baseCommit,
          shared_context: parsed.shared_context || '',
          warnings: [],
          projectPath: project.path,
          subtasks: finalSubtasks.map(st => ({
            title: st.title, prompt: st.prompt, phase: st.phase,
            files_touched: st.files_touched, depends_on: st.depends_on || [],
          })),
        });
      } catch (dbErr) {
        return res.status(500).json({ error: `Database error creating coordinator: ${dbErr.message}` });
      }

      try { deleteFailedDecomposeCoordinator(id); } catch {}

      res.json({ ok: true, coordinatorId: dbResult.coordinatorId });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  });

  // GET /coordinators/:id/qa-detail — integration QA script results for Gate 2
  app.get('/coordinators/:id/qa-detail', (req, res) => {
    try {
      const id = Number(req.params.id);
      const detail = getQaDetailForCoordinator(id);
      res.json(detail || null);
    } catch (err) { sendCoordinatorError(res, err); }
  });

  // GET /coordinators/:id/diff — git diff base_commit..HEAD (or integration_branch if present)
  app.get('/coordinators/:id/diff', async (req, res) => {
    try {
      const id = Number(req.params.id);
      const coordinator = getCoordinator(id);
      if (!coordinator) return res.status(404).json({ error: 'Coordinator not found' });
      if (!coordinator.base_commit) {
        return res.status(400).json({ error: 'Missing base_commit' });
      }
      const project = config.projects[coordinator.project];
      if (!project) return res.status(404).json({ error: 'Project not found' });

      let branchRef;
      if (coordinator.integration_branch) {
        // Fetch to ensure refs are current (best-effort, short timeout so we don't block the diff view)
        await runGitInWorker(project.path, ['fetch', 'origin'], { encoding: 'utf8', timeout: 5_000 });

        // Resolve the integration branch ref — try local, then origin/
        branchRef = coordinator.integration_branch;
        const branchVerify = await runGitInWorker(project.path, ['rev-parse', '--verify', branchRef], {
          encoding: 'utf8', timeout: 5_000,
        });
        if (branchVerify.status !== 0) {
          branchRef = `origin/${coordinator.integration_branch}`;
        }
      } else {
        branchRef = 'HEAD';
      }

      // Check if HEAD == base_commit (no changes)
      const headResult = await runGitInWorker(project.path, ['rev-parse', branchRef], {
        encoding: 'utf8', timeout: 5_000,
      });
      const headSha = (headResult.stdout || '').trim();
      if (headSha === coordinator.base_commit) {
        return res.json({ raw: '', diff: '', empty: true, stderr: '', subtasks: [] });
      }

      // Two-dot diff: all changes from base_commit to branch tip / HEAD
      const result = await runGitInWorker(project.path, [
        'diff', coordinator.base_commit, branchRef,
      ], { encoding: 'utf8', timeout: 30_000 });
      if (result.error) return res.status(500).json({ error: result.error.message });

      // Build per-subtask metadata (files changed, insertions, deletions, file list)
      const subtasks = getCoordinatorSubtasks(id);
      const subtaskMeta = await Promise.all(subtasks.map(async (st) => {
        const meta = {
          id: st.id,
          title: st.title,
          commit: st.commit_hash || null,
          files_changed: 0,
          insertions: 0,
          deletions: 0,
          files: [],
        };
        if (st.commit_hash) {
          // Get stat summary
          const statResult = await runGitInWorker(project.path, [
            'show', '--stat', '--format=', st.commit_hash,
          ], { encoding: 'utf8', timeout: 10_000 });
          if (statResult.status === 0) {
            const lines = (statResult.stdout || '').trim().split('\n').filter(Boolean);
            const summary = lines[lines.length - 1] || '';
            const fm = summary.match(/(\d+) file/);
            const im = summary.match(/(\d+) insertion/);
            const dm = summary.match(/(\d+) deletion/);
            meta.files_changed = fm ? parseInt(fm[1], 10) : 0;
            meta.insertions = im ? parseInt(im[1], 10) : 0;
            meta.deletions = dm ? parseInt(dm[1], 10) : 0;
          }
          // Get file list for jump-to support
          const fileResult = await runGitInWorker(project.path, [
            'show', '--name-only', '--format=', st.commit_hash,
          ], { encoding: 'utf8', timeout: 5_000 });
          if (fileResult.status === 0) {
            meta.files = (fileResult.stdout || '').trim().split('\n').filter(Boolean);
          }
        }
        return meta;
      }));

      const raw = result.stdout || '';
      res.json({ raw, diff: raw, stderr: result.stderr || '', branchRef, subtasks: subtaskMeta });
    } catch (err) { sendCoordinatorError(res, err); }
  });

  // POST /coordinators/:id/merge — merge integration branch into main, or acknowledge direct-commit flow
  app.post('/coordinators/:id/merge', requireLocalhost, async (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) {
      return res.status(400).json({ success: false, error: 'Invalid coordinator id' });
    }
    // #4024 — reject concurrent merges for the same coordinator (avoids git corruption).
    if (_coordMergeInFlight.has(id)) {
      return res.status(409).json({ success: false, error: 'A merge is already in progress for this coordinator.' });
    }
    _coordMergeInFlight.add(id);
    try {
      const coordinator = getCoordinator(id);
      if (!coordinator) return res.status(404).json({ error: 'Coordinator not found' });
      if (!['pending_gate2', 'pending_gate2_with_failures', 'merged'].includes(coordinator.status)) {
        return res.status(400).json({ success: false, error: `Cannot merge coordinator in status '${coordinator.status}'` });
      }
      const project = config.projects[coordinator.project];
      if (!project) return res.status(404).json({ error: 'Project not found' });

      const cwd = project.path;
      const publication = resolvePublicationContract({ projectConfig: project });
      if (publication.mode === 'disabled') return res.status(409).json({ success: false, error: 'Coordinator publication is disabled by project policy.' });
      if (coordinator.status === 'merged') {
        const required = getCoordinatorSubtasks(id).filter(st => st.status !== 'skipped');
        if (!required.length || required.some(st => st.status !== 'completed' || !st.commit_hash)) {
          return res.status(409).json({ success: false, error: 'Merged coordinator has incomplete required child evidence.' });
        }
        const proof = await resolveAuthoritativePublications({ projectRoot: cwd, candidateCommits: required.map(st => st.commit_hash),
          branch: publication.branch || project.settings?.worktree?.canonicalBranch || project.canonicalBranch || project.canonical_branch,
          remote: publication.remote, publicationRequired: publication.publicationRequired, observeDirtyState: false,
          runGit: (root, args, options) => runGitInWorker(root, args, { encoding: 'utf8', ...options }) });
        if (getCoordinator(id)?.status !== 'merged' || proof.results.some(result => result.verdict !== 'shipped')) {
          return res.status(409).json({ success: false, error: 'Merged coordinator lineage is absent from the publication target.', evidence: proof.results });
        }
        return res.json({ success: true, replayed: true });
      }
      const coordinatorIsCancelled = () => (
        String(getCoordinator(id)?.status || '').toLowerCase() === 'cancelled'
      );
      const rejectCancelledAfterAwait = () => {
        if (!coordinatorIsCancelled()) return false;
        res.status(409).json({ success: false, error: `Coordinator #${id} was cancelled while the merge was in progress.` });
        return true;
      };

      // Existing branches can be incomplete. Always assemble and prove every
      // required child's exact commit; unrelated HEAD movement is no evidence.
      const rebuilt = await ensureCoordinatorIntegrationBranchAsync(cwd, id);
      if (rejectCancelledAfterAwait()) return;
      if (!rebuilt.ok || !rebuilt.integrationBranchReady || !rebuilt.requiredChildCommits?.length) {
        return res.status(409).json({ success: false, error: rebuilt.error || 'Required child lineage could not be proved.', conflicts: rebuilt.conflicts });
      }
      coordinator.integration_branch = rebuilt.integrationBranch;

      const branch = coordinator.integration_branch;

      // Fetch origin (best-effort)
      await runGitInWorker(cwd, ['fetch', publication.remote], { encoding: 'utf8', timeout: 30_000 });
      if (rejectCancelledAfterAwait()) return;

      // Detect default branch dynamically — never hardcode 'main' or 'master'.
      // A configured branch always wins below, so only ask Git when none is
      // configured; the probe's answer would be discarded anyway (#7961).
      const configuredBranch = publication.branch || project.settings?.worktree?.canonicalBranch || project.canonicalBranch || project.canonical_branch;
      let defaultBranch = 'main';
      const symrefResult = configuredBranch ? { status: null } : await runGitInWorker(cwd, ['symbolic-ref', `refs/remotes/${publication.remote}/HEAD`], {
        encoding: 'utf8', timeout: 5_000,
      });
      if (rejectCancelledAfterAwait()) return;
      if (configuredBranch) {
        // Configured authority; nothing to detect.
      } else if (symrefResult.status === 0) {
        const ref = (symrefResult.stdout || '').trim();
        if (ref) defaultBranch = ref.replace(`refs/remotes/${publication.remote}/`, '');
      } else {
        // Fall back: check which of main/master exists locally
        const branchList = await runGitInWorker(cwd, ['branch', '--list'], { encoding: 'utf8', timeout: 5_000 });
        if (rejectCancelledAfterAwait()) return;
        const locals = (branchList.stdout || '').split('\n').map(b => b.replace(/^\*\s*/, '').trim()).filter(Boolean);
        if (locals.includes('master') && !locals.includes('main')) defaultBranch = 'master';
        else if (locals.includes('main')) defaultBranch = 'main';
      }
      defaultBranch = configuredBranch || defaultBranch;
      log(`[coordinator] #${id} merge: detected default branch '${defaultBranch}'`);

      // Checkout default branch
      const checkout = await runGitInWorker(cwd, ['checkout', defaultBranch], { encoding: 'utf8', timeout: 10_000 });
      if (rejectCancelledAfterAwait()) return;
      if (checkout.status !== 0) {
        return res.status(500).json({ success: false, error: checkout.stderr || `Failed to checkout ${defaultBranch}` });
      }

      // Pull latest
      await runGitInWorker(cwd, ['pull'], { encoding: 'utf8', timeout: 30_000 });
      if (rejectCancelledAfterAwait()) return;

      // Merge integration branch
      const mergeMsg = `Coordinator #${id}: ${coordinator.title}`;
      const merge = await runGitInWorker(cwd, ['merge', branch, '--no-ff', '-m', mergeMsg], {
        encoding: 'utf8', timeout: 30_000,
      });
      if (coordinatorIsCancelled()) {
        // A failed merge can leave MERGE_HEAD/index state behind. Cancellation
        // still wins, but first restore the repository to a usable clean state.
        if (merge.status !== 0) {
          await runGitInWorker(cwd, ['merge', '--abort'], { encoding: 'utf8', timeout: 10_000 });
        }
        if (rejectCancelledAfterAwait()) return;
      }

      if (merge.status !== 0) {
        // #4367 — a merge conflict confined to the append-only completion logs
        // auto-resolves (accept destination version) and completes instead of
        // failing. Any non-exempt conflicted file makes resolved=false and we
        // abort exactly as before — the exemption never masks a real conflict.
        const exemptResolve = await tryResolveExemptMergeConflictAsync(
          (args, timeout = 10_000) => runGitInWorker(cwd, args, { encoding: 'utf8', timeout }),
        );
        if (coordinatorIsCancelled()) {
          if (!exemptResolve.resolved) {
            await runGitInWorker(cwd, ['merge', '--abort'], { encoding: 'utf8', timeout: 10_000 });
          }
          if (rejectCancelledAfterAwait()) return;
        }
        if (!exemptResolve.resolved) {
          const conflicts = exemptResolve.conflicts;
          // Abort the failed merge
          await runGitInWorker(cwd, ['merge', '--abort'], { encoding: 'utf8', timeout: 10_000 });
          return res.json({ success: false, conflicts, error: merge.stderr || 'Merge failed' });
        }
        log(`[coordinator] #${id} merge conflict confined to completion logs (${exemptResolve.exempt.join(', ')}); auto-resolved and completed`);
        // fall through to the success path below
      }

      // Get merge commit hash
      const hashResult = await runGitInWorker(cwd, ['rev-parse', 'HEAD'], {
        encoding: 'utf8', timeout: 5_000,
      });
      if (rejectCancelledAfterAwait()) return;
      const commitHash = hashResult.stdout.trim();

      const runGit = (root, args, options) => runGitInWorker(root, args, { encoding: 'utf8', ...options });
      const candidates = rebuilt.requiredChildCommits.map(child => child.commit);
      const localProof = await resolveAuthoritativePublications({ projectRoot: cwd, candidateCommits: candidates,
        branch: defaultBranch, remote: publication.remote, publicationRequired: false, observeDirtyState: false, runGit });
      if (rejectCancelledAfterAwait()) return;
      if (localProof.results.some(result => result.verdict !== 'shipped')) {
        return res.status(409).json({ success: false, error: 'Required child content is absent from the integration target.', evidence: localProof.results });
      }
      if (publication.publicationRequired) {
        const pushed = await runGitInWorker(cwd, ['push', publication.remote, `HEAD:refs/heads/${defaultBranch}`], { encoding: 'utf8', timeout: 30_000 });
        if (rejectCancelledAfterAwait()) return;
        if (pushed.status !== 0) return res.status(409).json({ success: false, error: pushed.stderr || 'Coordinator publication failed; child branches and worktrees retained.' });
      }
      const proof = await resolveAuthoritativePublications({ projectRoot: cwd, candidateCommits: candidates,
        branch: defaultBranch, remote: publication.remote, publicationRequired: publication.publicationRequired, observeDirtyState: false, runGit });
      if (rejectCancelledAfterAwait()) return;
      if (proof.results.some(result => result.verdict !== 'shipped')) {
        return res.status(409).json({ success: false, error: 'Required child lineage is not on the configured publication target.', evidence: proof.results });
      }
      if (rejectCancelledAfterAwait()) return;
      updateCoordinatorStatus(id, 'merged', { mergeCommitHash: commitHash || null, requiredChildCommits: candidates, publicationEvidence: proof.results });
      log(`[coordinator] #${id} merged to ${defaultBranch}: ${commitHash}`);
      res.json({ success: true, commitHash, branch, defaultBranch });

      // Clean up worktrees/branches in background (best-effort, never blocks response)
      // #3853: the integration branch is now merged into the default branch, so the
      // queue-runner worktree artifacts (coord-<id>-* dirs, coord-<id>-sub-<id> branches,
      // and feature/coordinator-<id>) are all safe to delete.
      try { await cleanupCoordinatorWorktreesAsync(cwd, id, { deleteBranches: true }); } catch (cwErr) { log(`[coordinator] #${id} cleanupCoordinatorWorktrees error: ${cwErr.message}`); }
    } catch (err) { res.status(500).json({ success: false, error: err.message }); }
    finally { _coordMergeInFlight.delete(id); }
  });

  // GET /coordinators/:id/subtasks/:subtaskId/stream — SSE stream for live subtask output
  app.get('/coordinators/:id/subtasks/:subtaskId/stream', (req, res) => {
    const subtaskId = Number(req.params.subtaskId);
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders();

    const entry = _coordSubtaskBuffers.get(subtaskId);
    if (entry) {
      if (entry.text) res.write(`data: ${JSON.stringify({ type: 'snapshot', text: entry.text })}\n\n`);
      entry.clients.add(res);
    } else {
      res.write(`data: ${JSON.stringify({ type: 'snapshot', text: '' })}\n\n`);
      const fresh = { text: '', clients: new Set([res]) };
      _coordSubtaskBuffers.set(subtaskId, fresh);
    }
    const ping = setInterval(() => {
      if (res.writableEnded) { clearInterval(ping); return; }
      res.write(': heartbeat\n\n');
    }, 30_000);
    const clearPing = () => clearInterval(ping);
    res.on('close', clearPing);
    res.on('finish', clearPing);
    req.on('close', () => {
      clearInterval(ping);
      const e = _coordSubtaskBuffers.get(subtaskId);
      if (e) e.clients.delete(res);
    });
  });

  // POST /coordinators/:id/subtasks/:subtaskId/retry — re-queue a failed/timeout subtask
  app.post('/coordinators/:id/subtasks/:subtaskId/retry', async (req, res) => {
    try {
      const id = Number(req.params.id);
      const subtaskId = Number(req.params.subtaskId);
      const coordinator = getCoordinator(id);
      if (!coordinator) return res.status(404).json({ error: 'Coordinator not found' });
      if (!gateCoordinatorAuthority(id, res)) return;
      const subtasks = getCoordinatorSubtasks(id);
      const subtask = subtasks.find(s => s.id === subtaskId);
      if (!subtask) return res.status(404).json({ error: 'Subtask not found' });
      if (!['failed', 'timeout', 'paused_input'].includes(subtask.status)) {
        return res.status(400).json({ error: `Subtask cannot be retried in status '${subtask.status}'` });
      }

      const newQueueId = await createSubtaskQueueEntry(subtaskId, coordinator.project, subtask.prompt, id);
      spawnClaudeCode(coordinator.project, 'coordinator-retry');
      log(`[coordinator] #${id} ${subtask.title || `subtask #${subtaskId}`} retry → queue entry ${newQueueId}`);
      res.json({ success: true, newQueueId });
    } catch (err) { sendCoordinatorError(res, err); }
  });

  // POST /coordinators/:id/subtasks/:subtaskId/respond — provide user input for a paused_input subtask
  app.post('/coordinators/:id/subtasks/:subtaskId/respond', async (req, res) => {
    try {
      const id = Number(req.params.id);
      const subtaskId = Number(req.params.subtaskId);
      const { response } = req.body;
      if (!response || typeof response !== 'string' || !response.trim()) {
        return res.status(400).json({ error: '`response` is required.' });
      }
      const coordinator = getCoordinator(id);
      if (!coordinator) return res.status(404).json({ error: 'Coordinator not found' });
      if (!gateCoordinatorAuthority(id, res)) return;
      const subtask = getSubtaskById(subtaskId);
      if (!subtask || subtask.coordinator_id !== id) return res.status(404).json({ error: 'Subtask not found' });
      if (subtask.status !== 'paused_input') {
        return res.status(400).json({ error: `Subtask is '${subtask.status}', not paused_input.` });
      }
      const originalEntry = subtask.queue_entry_id ? queueGetById(subtask.queue_entry_id) : null;
      const questionText = subtask.error_message || 'Claude asked a question';
      const baseContent = originalEntry?.content || subtask.prompt || '';
      const continuationContent = `The previous execution of this prompt paused to ask a question.\nQuestion: ${questionText}\nUser response: ${response.trim()}\n\nPlease continue the work from where you stopped. Here is the original prompt:\n\n---\n\n${baseContent}`;
      const newQueueId = await createSubtaskQueueEntry(subtaskId, coordinator.project, continuationContent, id);
      if (originalEntry) queueUpdateStatus(subtask.queue_entry_id, 'cancelled', 'Superseded by user response');
      spawnClaudeCode(coordinator.project, 'coordinator-respond');
      log(`[coordinator] #${id} subtask #${subtaskId} respond → queue entry ${newQueueId}`);
      broadcastDeployEvent({ type: 'queue-updated', project: coordinator.project });
      // Phase 3c-2 (#1881b): typed pipeline:changed — coordinator subtask state transition.
      broadcastDeployEvent({
        type: 'pipeline:changed',
        project: coordinator.project,
        coordinatorId: id,
        phase: coordinator.current_phase || null,
      });
      res.json({ ok: true, newQueueId });
    } catch (err) { sendCoordinatorError(res, err); }
  });

  // POST /coordinators/:id/subtasks/:subtaskId/skip — mark subtask skipped, coordinator continues
  app.post('/coordinators/:id/subtasks/:subtaskId/skip', (req, res) => {
    try {
      const id = Number(req.params.id);
      const subtaskId = Number(req.params.subtaskId);
      const coordinator = getCoordinator(id);
      if (!coordinator) return res.status(404).json({ error: 'Coordinator not found' });
      const subtasks = getCoordinatorSubtasks(id);
      const subtask = subtasks.find(s => s.id === subtaskId);
      if (!subtask) return res.status(404).json({ error: 'Subtask not found' });
      if (!['failed', 'timeout', 'cancelled', 'paused_input'].includes(subtask.status)) {
        return res.status(400).json({ error: `Subtask cannot be skipped in status '${subtask.status}'` });
      }

      queueSkipSubtask(subtaskId);
      log(`[coordinator] #${id} subtask #${subtaskId} skipped`);
      res.json({ success: true });
    } catch (err) { sendCoordinatorError(res, err); }
  });

  // POST /coordinators/:id/retry-failed — retry all failed/timeout subtasks.
  // #7926d — a failed subtask whose own coord branch already holds its
  // verified commit is re-settled by that commit instead of relaunched; only a
  // subtask with no branch commit (or whose agent itself reported Failed) runs
  // again.
  app.post('/coordinators/:id/retry-failed', async (req, res) => {
    try {
      const id = Number(req.params.id);
      const coordinator = getCoordinator(id);
      if (!coordinator) return res.status(404).json({ error: 'Coordinator not found' });
      if (!gateCoordinatorAuthority(id, res)) return;
      const projectRoot = config.projects?.[coordinator.project]?.path || null;
      let resettle = { resettled: [], skipped: [], errors: [], advance: null };
      if (projectRoot) {
        try {
          resettle = await resettleCoordinatorSubtasksFromBranches(id, projectRoot);
        } catch (error) {
          log(`[coordinator] #${id} retry-failed: branch re-settle failed — ${error?.message || error}; relaunching instead`);
        }
      }
      const { subtaskIds } = prepareCoordinatorRetry(id);
      const retryable = getCoordinatorSubtasks(id).filter(s => subtaskIds.includes(Number(s.id)));

      let retriedCount = 0;
      for (const subtask of retryable) {
        await createSubtaskQueueEntry(subtask.id, coordinator.project, subtask.prompt, id);
        retriedCount++;
      }
      const resettledCount = resettle.resettled.length;
      log(`[coordinator] #${id} retry-failed: re-settled ${resettledCount} subtask(s) by branch commit, re-queued ${retriedCount} subtask(s)`);
      if (resettledCount > 0) broadcastDeployEvent({ type: 'queue-updated', project: coordinator.project });
      res.json({
        success: true,
        retriedCount,
        resettledCount,
        resettled: resettle.resettled,
        resettleSkipped: resettle.skipped,
        ...(resettle.errors.length ? { resettleErrors: resettle.errors } : {}),
        ...(resettle.advance ? { advance: resettle.advance } : {}),
      });
    } catch (err) { sendCoordinatorError(res, err); }
  });

  // POST /coordinators/:id/skip-failed — skip all failed/timeout subtasks
  app.post('/coordinators/:id/skip-failed', (req, res) => {
    try {
      const id = Number(req.params.id);
      const coordinator = getCoordinator(id);
      if (!coordinator) return res.status(404).json({ error: 'Coordinator not found' });
      const subtasks = getCoordinatorSubtasks(id);
      const skippable = subtasks.filter(s => s.status === 'failed' || s.status === 'timeout');
      if (skippable.length === 0) return res.json({ success: true, skippedCount: 0 });

      for (const subtask of skippable) {
        queueSkipSubtask(subtask.id);
      }
      log(`[coordinator] #${id} skip-failed: skipped ${skippable.length} subtask(s)`);
      res.json({ success: true, skippedCount: skippable.length });
    } catch (err) { sendCoordinatorError(res, err); }
  });

  // POST /coordinators/:id/cancel — cancel coordinator at any gate, cancelling all pending/running subtasks
  app.post('/coordinators/:id/cancel', async (req, res) => {
    try {
      const id = Number(req.params.id);
      const coordinator = getCoordinator(id);
      if (!coordinator) return res.status(404).json({ error: 'Coordinator not found' });

      const slug = coordinator.project;
      const summary = cancelCoordinatorCascade(id, {
        reason: 'Coordinator cancelled from dashboard',
        source: 'coordinator-route-cancel',
        signalChild: signalCoordinatorChildCancel,
      });
      const cancelledCount = (summary.cancelled?.length || 0) + (summary.cancelRequested?.length || 0);
      const killedCount = summary.cancelRequested?.length || 0;
      log(`[coordinator] #${id} cancelled (${cancelledCount} child row(s) retired/requested, ${summary.detachmentFailed?.length || 0} detach failure(s), ${summary.orphaned?.length || 0} orphaned)`);

      broadcastDeployEvent({ type: 'coordinator-cancelled', coordinatorId: id, project: slug });
      broadcastDeployEvent({ type: 'queue-updated', project: slug });
      // Phase 3c-2 (#1881b): typed pipeline:changed — coordinator cancellation.
      broadcastDeployEvent({
        type: 'pipeline:changed',
        project: slug,
        coordinatorId: id,
        phase: coordinator.current_phase || null,
      });

      res.json({ success: true, cancelledCount, killedCount, cascade: summary });

      // Clean up worktrees/branches in background (best-effort, never blocks response)
      const project = config.projects[slug];
      if (project?.path) {
        // #3853: terminal sweep for the queue-runner worktree model — removes any
        // coord-<id>-* worktree dirs, prunes refs, and deletes the per-subtask +
        // integration branches (cancel is terminal, so branches are no longer needed).
        try { await cleanupCoordinatorWorktreesAsync(project.path, id, { deleteBranches: true }); } catch (cwErr) { log(`[coordinator] #${id} cleanupCoordinatorWorktrees error: ${cwErr.message}`); }
        import('../coordinator/OrbitNativeCoordinator.js').then(({ OrbitNativeCoordinator }) => {
          const executor = new OrbitNativeCoordinator();
          executor.cleanupWorktrees(id, project.path).catch(err => {
            log(`[coordinator] #${id} cleanupWorktrees error: ${err.message}`);
          });
        }).catch(() => {});
      }
    } catch (err) { sendCoordinatorError(res, err); }
  });

  // POST /coordinators/:id/recover — recover stuck 'executing' coordinator (orphan recovery)
  app.post('/coordinators/:id/recover', (req, res) => {
    try {
      const id = Number(req.params.id);
      const coordinator = getCoordinator(id);
      if (!coordinator) return res.status(404).json({ error: 'Coordinator not found' });

      const recovered = recoverOrphanCoordinator(id);
      if (recovered) {
        log(`[coordinator] #${id} recovered from executing state`);
        res.json({ success: true, recovered: true });
      } else {
        res.json({ success: false, recovered: false, message: 'Coordinator is not in executing state' });
      }
    } catch (err) { sendCoordinatorError(res, err); }
  });

  // POST /coordinators/:id/force-reset — force reset coordinator status to approved_gate1 for retry (no subtask changes)
  app.post('/coordinators/:id/force-reset', requireLocalhost, (req, res) => {
    try {
      const id = Number(req.params.id);
      const coordinator = getCoordinator(id);
      if (!coordinator) return res.status(404).json({ error: 'Coordinator not found' });
      if (!gateCoordinatorAuthority(id, res)) return;

      // Only reset if coordinator is stuck (executing, cancelled, failed, approved_gate1, or stuck in gate2)
      if (!['executing', 'cancelled', 'failed', 'approved_gate1', 'pending_gate2', 'pending_gate2_with_failures'].includes(coordinator.status)) {
        return res.status(400).json({ error: `Cannot reset coordinator with status "${coordinator.status}"` });
      }

      updateCoordinatorStatus(id, 'approved_gate1');
      log(`[coordinator] #${id} force reset to approved_gate1 (status was ${coordinator.status})`);
      res.json({ success: true });
    } catch (err) { sendCoordinatorError(res, err); }
  });

  // POST /coordinators/create — manual coordinator creation (#472)
  app.post('/coordinators/create', async (req, res) => {
    try {
      const { project, title, maxParallel, maxSubtaskRetries, sharedContext, subtasks } = req.body || {};

      // Validate
      if (!title || !title.trim()) return res.status(400).json({ error: 'Title is required' });
      const mp = parseInt(maxParallel) || 4;
      if (mp < 1 || mp > 10) return res.status(400).json({ error: 'maxParallel must be 1–10' });
      const maxRetries = parseInt(maxSubtaskRetries) || 3;
      if (maxRetries < 1 || maxRetries > 10) return res.status(400).json({ error: 'maxSubtaskRetries must be 1–10' });
      if (!Array.isArray(subtasks) || subtasks.length === 0) return res.status(400).json({ error: 'At least one subtask is required' });
      if (subtasks.length > 8) return res.status(400).json({ error: 'Maximum 8 subtasks allowed' });
      for (let i = 0; i < subtasks.length; i++) {
        const s = subtasks[i];
        if (!s.title || !s.title.trim()) return res.status(400).json({ error: `Subtask ${i + 1} title is required` });
        if (!s.prompt || !s.prompt.trim()) return res.status(400).json({ error: `Subtask ${i + 1} prompt is required` });
      }

      const proj = config.projects[project];
      if (!proj) return res.status(404).json({ error: 'Project not found' });

      // Get git HEAD as base_commit
      const gitHead = await runGitInWorker(proj.path, ['rev-parse', 'HEAD'], { encoding: 'utf8', timeout: 5_000 });
      const base_commit = gitHead.status === 0 ? gitHead.stdout.trim() : null;

      const result = createCoordinatorWithSubtasks({
        project,
        title: title.trim(),
        base_commit,
        shared_context: sharedContext?.trim() || '',
        warnings: [],
        projectPath: proj.path,
        max_parallel: mp,
        max_subtask_retries: maxRetries,
        subtasks: subtasks.map(s => ({
          title: s.title.trim(),
          prompt: s.prompt.trim(),
          phase: parseInt(s.phase) || 1,
        })),
      });

      log(`[coordinator] #${result.coordinatorId} created manually (${subtasks.length} subtask(s), maxParallel=${mp}, maxSubtaskRetries=${maxRetries})`);
      res.json({ coordinatorId: result.coordinatorId, status: 'pending_gate1' });
    } catch (err) { sendCoordinatorError(res, err); }
  });

  // POST /coordinators/decompose-preview — AI decomposition preview, no DB write (#473)
  app.post('/coordinators/decompose-preview', async (req, res) => {
    try {
      const { task, project: projectSlug, max_subtasks: maxSubtasksRaw } = req.body || {};
      if (!task || !task.trim()) return res.status(400).json({ error: 'Task is required' });
      if (task.trim().length < 20) return res.status(400).json({ error: 'Task must be at least 20 characters' });

      const { project, error } = resolveProject(projectSlug);
      if (error) return res.status(400).json({ error });
      if (!project.path) return res.status(400).json({ error: `Project has no path configured` });

      const maxSubtasks = Math.min(Math.max(Math.floor(maxSubtasksRaw || 5), 1), 8);

      // Read CLAUDE.md if exists and <10k chars
      let claudeMdContent = '';
      try {
        const claudeMdPath = join(project.path, 'CLAUDE.md');
        const stat = statSync(claudeMdPath);
        if (stat.size < 10000) {
          claudeMdContent = (await fs.readFile(claudeMdPath, 'utf8')).trim();
        }
      } catch { /* missing or too large — skip */ }

      // #8581 — decomposition is not an allowed paid call type; the AI access
      // gate refuses it before the key is read or any request is sent.
      try {
        await getAiAccessGate().authorizeOwnKey({ callType: 'coordinator_decompose', provider: 'anthropic', project: projectSlug || null });
      } catch (err) {
        return res.status(403).json({ error: err.message, code: err.code });
      }

      // 3. Get Anthropic API key from vault (Sonnet — reliable planning)
      let apiKey = getSecret('anthropic', projectSlug) || getSecret('anthropic');
      if (!apiKey) {
        return res.status(400).json({ error: 'Anthropic API key required — add to Vault (service name: "anthropic").' });
      }

      const systemPrompt = `You are a task decomposition engine for a software project. Break the given task into ≤${maxSubtasks} parallel subtasks suitable for execution in separate git worktrees.

Rules:
- Each subtask must be independently executable in its own worktree
- Group subtasks into phases (positive integers starting at 1) — subtasks in the same phase run in parallel, higher phases wait for lower phases to complete
- Phase 1 subtasks must not depend on any other subtask
- Each subtask needs a clear, specific title and a detailed prompt that a Claude Code session can execute
- Include shared_context: any information all subtasks need (architecture notes, conventions, etc.)
- Each subtask must include files_touched: list every file the subtask will create, edit, or delete (relative paths from project root). Use [] for read-only subtasks. If genuinely unknown, list the most likely files — do not omit the field.
- Each subtask may include depends_on: array of 0-based subtask indices (from this same response) that must complete before this subtask starts. Use [] if none. This supplements phase ordering for fine-grained dependencies within or across phases.
- Respond ONLY with valid JSON — no markdown, no explanation, no code fences

${claudeMdContent ? `Project CLAUDE.md (conventions/rules):\n${claudeMdContent}\n` : ''}

JSON schema for your response:
{
  "shared_context": "string — context all subtasks need",
  "subtasks": [
    {
      "title": "string — short descriptive title (15-80 chars)",
      "prompt": "string — full detailed prompt for Claude Code (80+ chars)",
      "phase": 1,
      "files_touched": ["src/example.js", "src/other.js"],
      "depends_on": []
    }
  ]
}`;

      let rawResponse;
      try {
        const anthModel = 'claude-sonnet-5';
        const apiRes = await fetch('https://api.anthropic.com/v1/messages', {
          method: 'POST',
          headers: {
            'x-api-key': apiKey,
            'anthropic-version': '2023-06-01',
            'content-type': 'application/json'
          },
          body: JSON.stringify({
            model: anthModel,
            max_tokens: 4096,
            system: systemPrompt,
            messages: [{ role: 'user', content: task }],
          }),
          signal: AbortSignal.timeout(60000),
        });

        if (!apiRes.ok) {
          const txt = await apiRes.text().catch(() => '');
          if (apiRes.status === 429) return res.status(429).json({ error: `Anthropic rate limit exceeded. Try again in a moment.` });
          if (apiRes.status === 401 || apiRes.status === 403) return res.status(401).json({ error: `Anthropic auth error (${apiRes.status}). Check your Anthropic API key in Vault.` });
          return res.status(502).json({ error: `Anthropic API error ${apiRes.status}: ${txt.slice(0, 300)}` });
        }

        const data = await apiRes.json();
        rawResponse = (data.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
      } catch (netErr) {
        if (netErr.name === 'TimeoutError' || netErr.name === 'AbortError') {
          return res.status(504).json({ error: 'Anthropic API request timed out after 60s. Try a shorter task.' });
        }
        return res.status(502).json({ error: `Could not reach Anthropic API — check your connection. (${netErr.message})` });
      }

      // Parse JSON response
      let parsed;
      try {
        let cleaned = rawResponse.trim();
        if (cleaned.startsWith('```')) {
          cleaned = cleaned.replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```\s*$/, '');
        }
        parsed = JSON.parse(cleaned);
      } catch (parseErr) {
        return res.status(502).json({ error: `Failed to parse decomposition response as JSON. ${parseErr.message}` });
      }

      const subtasks = parsed.subtasks;
      if (!Array.isArray(subtasks) || subtasks.length === 0) {
        return res.status(502).json({ error: 'Decomposition returned 0 subtasks.' });
      }
      for (const st of subtasks) {
        if (!st.title || typeof st.title !== 'string') return res.status(502).json({ error: 'Subtask missing title.' });
        if (!st.prompt || typeof st.prompt !== 'string') return res.status(502).json({ error: 'Subtask missing prompt.' });
        if (!st.phase || typeof st.phase !== 'number' || st.phase < 1) st.phase = 1;
        if (!Array.isArray(st.files_touched)) st.files_touched = [];
        if (!Array.isArray(st.depends_on)) st.depends_on = [];
      }

      const finalSubtasks = subtasks.slice(0, maxSubtasks);

      // Build warnings (same logic as orbit_decompose)
      const warnings = [];
      const filePattern = /(?:^|\s)([\w./\\-]+\.\w{1,8})(?:\s|$|[,;:])/g;
      const fileMentions = new Map();
      for (let i = 0; i < finalSubtasks.length; i++) {
        const st = finalSubtasks[i];
        // Prefer explicit files_touched; fall back to regex on prompt+title
        const explicitFiles = st.files_touched.length > 0 ? st.files_touched : null;
        if (explicitFiles) {
          for (const fp of explicitFiles) {
            const normalized = fp.replace(/\\/g, '/');
            if (!fileMentions.has(normalized)) fileMentions.set(normalized, []);
            fileMentions.get(normalized).push(i);
          }
          continue;
        }
        const text = st.prompt + ' ' + st.title;
        let match;
        while ((match = filePattern.exec(text)) !== null) {
          const fp = match[1].replace(/\\/g, '/');
          if (!fileMentions.has(fp)) fileMentions.set(fp, []);
          fileMentions.get(fp).push(i);
        }
        filePattern.lastIndex = 0;
      }
      for (const [fp, indices] of fileMentions) {
        if (indices.length >= 2) {
          warnings.push({
            type: 'same_file_conflict',
            message: `File "${fp}" mentioned in subtasks ${indices.map(i => i + 1).join(', ')} — potential merge conflict.`,
            subtasks: indices,
          });
        }
      }
      for (let i = 0; i < finalSubtasks.length; i++) {
        const st = finalSubtasks[i];
        if (st.prompt.length < 80) {
          warnings.push({ type: 'vague_prompt', message: `Subtask ${i + 1} ("${st.title}") has a very short prompt (${st.prompt.length} chars).`, subtasks: [i] });
        }
        if (st.title.length < 15) {
          warnings.push({ type: 'vague_title', message: `Subtask ${i + 1} has a very short title: "${st.title}"`, subtasks: [i] });
        }
      }

      res.json({
        coordinator_title: task.trim().slice(0, 80),
        shared_context: parsed.shared_context || '',
        subtasks: finalSubtasks.map((st, i) => ({ idx: i, title: st.title, prompt: st.prompt, phase: st.phase, files_touched: st.files_touched || [], depends_on: st.depends_on || [] })),
        warnings,
      });
    } catch (err) { sendCoordinatorError(res, err); }
  });

  // POST /coordinators/:id/cancel-remaining — cancel only pending/running subtasks
  app.post('/coordinators/:id/cancel-remaining', (req, res) => {
    try {
      const id = Number(req.params.id);
      const coordinator = getCoordinator(id);
      if (!coordinator) return res.status(404).json({ error: 'Coordinator not found' });
      const subtasks = getCoordinatorSubtasks(id);

      // Cancel pending and running subtasks (and their associated queue entries)
      let cancelledCount = 0;
      for (const subtask of subtasks) {
        if (subtask.status === 'pending' || subtask.status === 'running') {
          if (subtask.queue_entry_id) {
            try { queueUpdateStatus(subtask.queue_entry_id, 'cancelled'); } catch { /* ignore */ }
          }
          updateSubtaskStatus(subtask.id, 'cancelled');
          cancelledCount++;
        }
      }

      // Re-fetch subtasks to determine final coordinator state
      const updatedSubtasks = getCoordinatorSubtasks(id);
      const allTerminal = updatedSubtasks.every(s =>
        s.status === 'completed' || s.status === 'failed' || s.status === 'cancelled' || s.status === 'skipped',
      );
      const anyCompleted = updatedSubtasks.some(s => s.status === 'completed');

      if (allTerminal) {
        const newStatus = anyCompleted ? 'pending_gate2' : 'cancelled';
        updateCoordinatorStatus(id, newStatus);
        log(`[coordinator] #${id} cancel-remaining: all terminal → ${newStatus}`);
      }

      log(`[coordinator] #${id} cancel-remaining: cancelled ${cancelledCount} subtask(s)`);
      res.json({ success: true, cancelledCount });
    } catch (err) { sendCoordinatorError(res, err); }
  });

  // PATCH /coordinators/:id/plan — update shared context + subtasks (#469)
  app.patch('/coordinators/:id/plan', (req, res) => {
    try {
      const id = Number(req.params.id);
      const coordinator = getCoordinator(id);
      if (!coordinator) return res.status(404).json({ error: 'Coordinator not found' });

      const { sharedContext, subtasks } = req.body;
      if (!Array.isArray(subtasks) || subtasks.length === 0) {
        return res.status(400).json({ error: 'At least one subtask is required' });
      }
      for (const sub of subtasks) {
        if (!sub.title || !sub.title.trim()) return res.status(400).json({ error: 'Each subtask must have a non-empty title' });
        if (!sub.prompt || !sub.prompt.trim()) return res.status(400).json({ error: 'Each subtask must have a non-empty prompt' });
        if (!sub.phase || sub.phase < 1) return res.status(400).json({ error: 'Each subtask must have a valid phase (≥1)' });
      }

      const result = updateCoordinatorPlan(id, { sharedContext, subtasks });
      result.cost_projection = computeCoordinatorCostProjection({
        subtasks: result.subtasks || [],
        config,
      });
      log(`[coordinator] #${id} plan updated (${result.subtasks.length} subtasks)`);
      res.json(result);
    } catch (err) { sendCoordinatorError(res, err); }
  });

  // POST /coordinators/:id/approve-gate1 — approve plan and queue execution (#469)
  app.post('/coordinators/:id/approve-gate1', async (req, res) => {
    try {
      const id = Number(req.params.id);
      const coordinator = getCoordinator(id);
      if (!coordinator) return res.status(404).json({ error: 'Coordinator not found' });
      if (coordinator.status !== 'pending_gate1') {
        return res.status(400).json({ error: `Coordinator is not pending gate 1 approval (status: ${coordinator.status})` });
      }

      if (!gateCoordinatorAuthority(id, res)) return;
      broadcastDeployEvent({ type: 'coordinator-gate1-approved', coordinatorId: id, phase: 1, slug: coordinator.project });
      const result = await approveCoordinatorGate1(id, coordinator.project, coordinator.title);
      log(`[coordinator] #${id} approved at Gate 1 → executing (${result.queueEntryIds.length} subtask(s) queued)`);
      res.json({ status: 'executing', success: true, queueEntryIds: result.queueEntryIds });
    } catch (err) { sendCoordinatorError(res, err); }
  });

  // ==========================================================================
  // Apollo Phase 6 — Coordinator Verification (#2264)
  // ==========================================================================

  // GET /api/coordinator/:runId/verification — verification reports for a run.
  // Returns { subtasks: [...reports] }, or { pending: true } while any subtask
  // verification is still in-flight, or { error } if the run is not found.
  app.get('/api/coordinator/:runId/verification', async (req, res) => {
    try {
      const runId = Number(req.params.runId);
      const coordinator = getCoordinator(runId);
      if (!coordinator) return res.json({ error: 'Coordinator run not found' });

      let isVerificationInFlight;
      try {
        ({ isVerificationInFlight } = await import('../apollo/bindings/verify.js'));
      } catch {
        isVerificationInFlight = () => false;
      }
      if (isVerificationInFlight(runId)) return res.json({ pending: true });

      const subtasks = getCoordinatorSubtasks(runId);
      const reports = subtasks
        .filter(s => s.status === 'completed')
        .map(s => {
          if (s.verification) {
            try { return JSON.parse(s.verification); } catch { /* fall through */ }
          }
          // Completed but no report persisted yet (verification not run, or a
          // brief race before the auto-trigger landed). Synthesize NO_CLAIMS so
          // the UI stays consistent and the merge button is never blocked.
          return {
            subtaskId: s.id,
            subtaskTitle: s.title,
            claimsChecked: 0,
            divergences: 0,
            status: 'NO_CLAIMS',
            deterministicChecks: [],
            interpretiveFindings: [],
            interpretiveStatus: 'ok',
            diffStatFiles: [],
          };
        });
      res.json({ subtasks: reports });
    } catch (err) {
      res.json({ error: err.message });
    }
  });

  // POST /coordinators/:id/verification/accept — mark a divergence intentional.
  // Body: { subtaskId, divergenceKey }. Persisted in the verification report
  // and logged to the [apollo-verify] audit trail (the Gate 2 approval record).
  app.post('/coordinators/:id/verification/accept', (req, res) => {
    try {
      const id = Number(req.params.id);
      const { subtaskId, divergenceKey } = req.body || {};
      if (!subtaskId || !divergenceKey || typeof divergenceKey !== 'string') {
        return res.status(400).json({ error: 'subtaskId and divergenceKey are required' });
      }
      const subtask = getSubtaskById(Number(subtaskId));
      if (!subtask || subtask.coordinator_id !== id) {
        return res.status(404).json({ error: 'Subtask not found in this coordinator run' });
      }
      let report = null;
      try { report = subtask.verification ? JSON.parse(subtask.verification) : null; } catch { report = null; }
      if (!report) return res.status(400).json({ error: 'No verification report for this subtask' });

      if (!Array.isArray(report.acceptedDivergences)) report.acceptedDivergences = [];
      if (!report.acceptedDivergences.includes(divergenceKey)) {
        report.acceptedDivergences.push(divergenceKey);
      }
      setSubtaskVerification(Number(subtaskId), report);
      log(`[apollo-verify] run_${id} subtask_${subtaskId} divergence accepted at Gate 2: ${divergenceKey.slice(0, 140)}`);
      res.json({ success: true });
    } catch (err) { sendCoordinatorError(res, err); }
  });

  // POST /coordinators/:id/subtasks/follow-up — queue a new follow-up subtask.
  // Used by the Gate 2 "Send back" action after the user reviews the prefilled
  // divergence template in the Coordinator prompt editor.
  app.post('/coordinators/:id/subtasks/follow-up', async (req, res) => {
    try {
      const id = Number(req.params.id);
      const { title, prompt } = req.body || {};
      if (!title || !String(title).trim()) return res.status(400).json({ error: 'Title is required' });
      if (!prompt || !String(prompt).trim()) return res.status(400).json({ error: 'Prompt is required' });
      const coordinator = getCoordinator(id);
      if (!coordinator) return res.status(404).json({ error: 'Coordinator not found' });
      if (!gateCoordinatorAuthority(id, res)) return;

      const result = await createFollowUpSubtask(id, coordinator.project, String(title).trim(), String(prompt).trim());
      spawnClaudeCode(coordinator.project, 'coordinator-followup');
      log(`[coordinator] #${id} follow-up subtask #${result.subtaskId} created (queue entry ${result.queueId})`);
      broadcastDeployEvent({ type: 'queue-updated', project: coordinator.project });
      broadcastDeployEvent({
        type: 'pipeline:changed',
        project: coordinator.project,
        coordinatorId: id,
        phase: coordinator.current_phase || null,
      });
      res.json({ success: true, subtaskId: result.subtaskId, queueId: result.queueId });
    } catch (err) { sendCoordinatorError(res, err); }
  });
}
