// Orbit — Sweep convergence gate (Mode A / Mode B)
// Consumes the grounded #4516 reviewer verdict. It never reclassifies Sweep
// findings and never merges; it only queues bounded sandbox fixes and persists
// the final convergence state for a human merge gate.

import { basename, resolve } from 'node:path';
import { normalizePathForContainment, isSameOrInsidePath } from './coordinator-containment.js';
import { buildSubtaskQueueContent, getDb, approvePrompt as queueApprovePrompt, enqueueBuild as queueEnqueueBuild } from './queue.js';

export const DEFAULT_CONVERGENCE_MAX_ITERATIONS = 3;
export const CONVERGENCE_SETTINGS_KEY = 'sweepConvergence';

function _asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function _norm(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .replace(/["'`]+/g, '')
    .trim();
}

function _slugPart(value) {
  return String(value || 'target').replace(/[^a-z0-9._/-]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'target';
}

function _safeSessionName(target, suffix) {
  const t = _slugPart(target).replace(/\//g, '-');
  const s = _slugPart(suffix).replace(/\//g, '-');
  return `convergence/${t}-${s}`.replace(/\/+/g, '/');
}

function _setToSortedArray(set) {
  return Array.from(set || []).sort();
}

function _setKey(set) {
  return _setToSortedArray(set).join('\n');
}

function _isStrictSubset(nextSet, prevSet) {
  if (!(nextSet instanceof Set) || !(prevSet instanceof Set)) return false;
  if (nextSet.size >= prevSet.size) return false;
  for (const fp of nextSet) {
    if (!prevSet.has(fp)) return false;
  }
  return true;
}

function _intersection(a, b) {
  const out = [];
  for (const value of a || []) {
    if (b?.has(value)) out.push(value);
  }
  return out.sort();
}

function _verdictTarget(verdict, fallback = null) {
  return verdict?.target || fallback || null;
}

function _verdictRef(verdict) {
  return verdict?.envelopePath || null;
}

function _actionableFindings(verdict) {
  if (!isGroundedReviewerVerdict(verdict)) return [];
  return verdict.actionable.filter(f => f && typeof f === 'object' && f.dispatchEligible === true);
}

function _ensureFn(deps, name) {
  if (typeof deps?.[name] !== 'function') throw new Error(`convergence gate missing dependency: ${name}`);
  return deps[name];
}

function _autoApproveFn(deps) {
  if (typeof deps?.approvePrompt === 'function') return deps.approvePrompt;
  if (typeof deps?.confirmPendingPrompt === 'function') return deps.confirmPendingPrompt;
  if (typeof queueApprovePrompt === 'function') return queueApprovePrompt;
  return _ensureFn(deps, 'confirmPendingPrompt');
}

function _buildFn(deps) {
  if (typeof deps?.runBuild === 'function') return deps.runBuild;
  const enqueueBuild = typeof deps?.enqueueBuild === 'function' ? deps.enqueueBuild : queueEnqueueBuild;
  if (typeof enqueueBuild === 'function') {
    return async ({ projectSlug, target, sandboxSessionId, iteration, coordinatorId, queueId }) => enqueueBuild(projectSlug, {
      platform: 'sweep-convergence',
      track: target,
      version: `iteration-${iteration}`,
      buildNumber: iteration,
      content: `Sweep convergence rebuild for ${target}`,
      metadata: {
        source: 'sweep-convergence',
        target,
        sandboxSessionId,
        iteration,
        coordinatorId,
        queueId,
      },
    });
  }
  return _ensureFn(deps, 'runBuild');
}

export function ensureConvergenceSchema(db = getDb()) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS convergence_results (
      id                         INTEGER PRIMARY KEY AUTOINCREMENT,
      project                    TEXT NOT NULL,
      target                     TEXT NOT NULL,
      coordinator_id             INTEGER,
      status                     TEXT NOT NULL,
      reason                     TEXT,
      iterations                 INTEGER NOT NULL DEFAULT 0,
      final_verdict_reference    TEXT,
      pending_human_merge        INTEGER NOT NULL DEFAULT 1,
      details                    TEXT,
      created_at                 DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at                 DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(project, target, coordinator_id)
    );
    CREATE INDEX IF NOT EXISTS idx_convergence_results_target ON convergence_results(project, target, updated_at);
    CREATE TRIGGER IF NOT EXISTS convergence_results_updated_at
      AFTER UPDATE ON convergence_results
      BEGIN UPDATE convergence_results SET updated_at = CURRENT_TIMESTAMP WHERE id = NEW.id; END;
  `);
}

function _assertNoActiveConvergenceChildren(db, coordinatorId) {
  const active = db.prepare(`
    SELECT COUNT(*) AS count
      FROM prompts
     WHERE coordinator_id = ?
       AND status IN ('pending','pending_approval','pending_review','pending_confirmation','waiting','launching','running','awaiting_input','needs_input','stuck')
  `).get(coordinatorId)?.count || 0;
  if (active > 0) throw new Error(`queueConvergenceIteration: coordinator #${coordinatorId} already has an active child`);
}

export function queueConvergenceIteration({
  project,
  target,
  prompt,
  title = null,
  coordinatorId = null,
  sandboxSessionId,
  status = 'pending_approval',
  metadata = null,
  baseCommit = null,
  db = getDb(),
} = {}) {
  if (!project || typeof project !== 'string') throw new Error('queueConvergenceIteration: project is required');
  if (String(project).trim().toLowerCase() === 'sweep') throw new Error('queueConvergenceIteration: refusing to queue fixes into sweep');
  if (!target || typeof target !== 'string') throw new Error('queueConvergenceIteration: target is required');
  if (!prompt || typeof prompt !== 'string' || !prompt.trim()) throw new Error('queueConvergenceIteration: prompt is required');
  if (!sandboxSessionId || !Number.isFinite(Number(sandboxSessionId))) throw new Error('queueConvergenceIteration: sandboxSessionId is required');
  if (!['pending', 'pending_approval', 'pending_review'].includes(status)) throw new Error(`queueConvergenceIteration: invalid status '${status}'`);

  return db.transaction(() => {
    let coordId = Number(coordinatorId) || null;
    if (coordId) {
      _assertNoActiveConvergenceChildren(db, coordId);
    } else {
      const coordInfo = db.prepare(
        `INSERT INTO coordinators (project, title, status, base_commit, shared_context, max_parallel)
         VALUES (?, ?, 'running', ?, ?, 1)`,
      ).run(
        project,
        title || `[${project}] Sweep convergence gate - ${target}`,
        baseCommit || null,
        JSON.stringify({ source: 'sweep-convergence', target }),
      );
      coordId = Number(coordInfo.lastInsertRowid);
      try {
        db.prepare(`
          INSERT INTO coordinator_state_audit (coordinator_id, from_status, to_status, source, details)
          VALUES (?, NULL, 'running', 'queueConvergenceIteration', ?)
        `).run(coordId, JSON.stringify({ project, target }));
      } catch {
        // Audit table is additive; queue linkage remains authoritative if audit insert is unavailable.
      }
    }

    const maxPhase = db.prepare('SELECT MAX(phase) AS max_phase FROM subtasks WHERE coordinator_id = ?').get(coordId)?.max_phase;
    const phase = (Number.isFinite(Number(maxPhase)) ? Number(maxPhase) : 0) + 1;
    const subInfo = db.prepare(
      `INSERT INTO subtasks (coordinator_id, title, prompt, phase, status, complexity)
       VALUES (?, ?, ?, ?, 'pending', 'high')`,
    ).run(coordId, title || `Sweep convergence iteration ${phase}`, prompt, phase);
    const subtaskId = Number(subInfo.lastInsertRowid);
    const meta = metadata && typeof metadata === 'object' && !Array.isArray(metadata)
      ? { ...metadata, coordinatorId: coordId, sandboxSessionId: Number(sandboxSessionId) }
      : metadata;
    const queueInfo = db.prepare(
      `INSERT INTO prompts (project, content, metadata, status, coordinator_id, sandbox_session_id)
       VALUES (?, ?, ?, ?, ?, ?)`,
    ).run(
      project,
      buildSubtaskQueueContent(prompt, { complexity: 'high' }),
      meta == null ? null : JSON.stringify(meta),
      status,
      coordId,
      Number(sandboxSessionId),
    );
    const queueId = Number(queueInfo.lastInsertRowid);
    db.prepare(`
      UPDATE subtasks
         SET status = 'pending',
             queue_entry_id = ?,
             error_message = NULL,
             completed_at = NULL
       WHERE id = ?
    `).run(queueId, subtaskId);
    const check = db.prepare('SELECT queue_entry_id FROM subtasks WHERE id = ?').get(subtaskId);
    if (!check || Number(check.queue_entry_id) !== queueId) {
      throw new Error(`queueConvergenceIteration: subtask #${subtaskId} queue linkage failed`);
    }
    return { coordinatorId: coordId, subtaskId, queueId, phase };
  })();
}

export function persistConvergenceResult({
  project,
  target,
  coordinatorId = null,
  status,
  reason = null,
  iterations = 0,
  finalVerdictReference = null,
  pendingHumanMerge = true,
  details = null,
  db = getDb(),
} = {}) {
  if (!project || !target || !status) throw new Error('persistConvergenceResult: project, target, and status are required');
  if (!['clean', 'bound_hit'].includes(status)) throw new Error(`persistConvergenceResult: invalid status '${status}'`);
  ensureConvergenceSchema(db);
  const detailsJson = details == null ? null : JSON.stringify(details);
  const coord = coordinatorId == null ? null : Number(coordinatorId);
  return db.transaction(() => {
    db.prepare(
      `UPDATE convergence_results
          SET pending_human_merge = 0
        WHERE project = ?
          AND target = ?
          AND pending_human_merge = 1
          AND coordinator_id IS NOT ?`,
    ).run(project, target, coord);
    const existing = db.prepare(
      `SELECT id FROM convergence_results
        WHERE project = ? AND target = ? AND coordinator_id IS ?`,
    ).get(project, target, coord);
    if (existing?.id) {
      db.prepare(
        `UPDATE convergence_results
            SET status = ?,
                reason = ?,
                iterations = ?,
                final_verdict_reference = ?,
                pending_human_merge = ?,
                details = ?
          WHERE id = ?`,
      ).run(status, reason, Number(iterations) || 0, finalVerdictReference || null, pendingHumanMerge ? 1 : 0, detailsJson, existing.id);
      return { id: Number(existing.id), updated: true };
    }
    const info = db.prepare(
      `INSERT INTO convergence_results
        (project, target, coordinator_id, status, reason, iterations, final_verdict_reference, pending_human_merge, details)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(project, target, coord, status, reason, Number(iterations) || 0, finalVerdictReference || null, pendingHumanMerge ? 1 : 0, detailsJson);
    return { id: Number(info.lastInsertRowid), updated: false };
  })();
}

export function getConvergenceResult(project, target, coordinatorId = null, db = getDb()) {
  ensureConvergenceSchema(db);
  const row = db.prepare(
    `SELECT * FROM convergence_results
      WHERE project = ? AND target = ? AND coordinator_id IS ?
      ORDER BY updated_at DESC, id DESC
      LIMIT 1`,
  ).get(project, target, coordinatorId == null ? null : Number(coordinatorId));
  if (!row) return null;
  let details = null;
  try { details = row.details ? JSON.parse(row.details) : null; } catch { details = null; }
  return { ...row, pendingHumanMerge: Number(row.pending_human_merge || 0) === 1, details };
}

function _projectSettings(config, projectSlug) {
  return _asObject(_asObject(_asObject(config).projects)?.[projectSlug]?.settings);
}

export function isGroundedReviewerVerdict(value) {
  return !!value
    && value.ok === true
    && Object.prototype.hasOwnProperty.call(value, 'target')
    && Object.prototype.hasOwnProperty.call(value, 'overallVerdict')
    && Array.isArray(value.actionable)
    && value.context && typeof value.context === 'object'
    && Object.prototype.hasOwnProperty.call(value, 'envelopePath');
}

export function convergenceSettingsForTarget(config, projectSlug, targetSlug) {
  const settings = _projectSettings(config, projectSlug);
  const root = _asObject(settings[CONVERGENCE_SETTINGS_KEY]);
  const targets = _asObject(root.targets);
  const keyed = _asObject(targets[targetSlug]);
  const mode = String(keyed.mode || keyed.convergenceMode || 'A').trim().toUpperCase() === 'B' ? 'B' : 'A';
  const rawMax = Number(keyed.maxIterations ?? keyed.max_iterations ?? DEFAULT_CONVERGENCE_MAX_ITERATIONS);
  const maxIterations = Number.isInteger(rawMax) && rawMax > 0 && rawMax <= 20 ? rawMax : DEFAULT_CONVERGENCE_MAX_ITERATIONS;
  return { mode, maxIterations, target: targetSlug, source: keyed.mode ? `${CONVERGENCE_SETTINGS_KEY}.targets.${targetSlug}` : 'default' };
}

export function findingFingerprint(finding) {
  const surface = _norm(finding?.surface ?? finding?.surfaceId ?? finding?.page ?? finding?.route ?? finding?.target);
  const where = _norm(finding?.selector ?? finding?.path ?? finding?.where ?? finding?.locator ?? finding?.location);
  const rule = _norm(finding?.rule ?? finding?.kind ?? finding?.type ?? finding?.category);
  const title = _norm(finding?.title ?? finding?.summary ?? finding?.message);
  return `surface=${surface}|where=${where}|rule=${rule}|title=${title}`;
}

export function actionableFingerprintSet(verdict) {
  return new Set(_actionableFindings(verdict).map(findingFingerprint));
}

export function validateConvergenceDispatchTarget({ projectSlug, projectPath, sweepRepoPath } = {}) {
  if (String(projectSlug || '').trim().toLowerCase() === 'sweep') {
    return { ok: false, reason: "Refusing to dispatch convergence fixes into project slug 'sweep'." };
  }
  const targetPath = normalizePathForContainment(projectPath);
  const sweepPath = normalizePathForContainment(sweepRepoPath);
  if (targetPath && sweepPath && (targetPath === sweepPath || isSameOrInsidePath(targetPath, sweepPath))) {
    return { ok: false, reason: `Refusing to dispatch convergence fixes into the Sweep repo path (${sweepRepoPath}).` };
  }
  return { ok: true };
}

export function buildGroundedFixPrompt({ projectSlug, target, iteration, verdict, findings, fingerprints }) {
  const lines = [];
  lines.push(`[${projectSlug}] Sweep Convergence Fix — ${target} — iteration ${iteration}`);
  lines.push('complexity: high');
  lines.push('');
  lines.push('CONTEXT');
  lines.push('Sweep reviewer returned dispatchEligible regressions for this target. Fix only the grounded findings below.');
  lines.push('');
  lines.push('ACTIONABLE FINDINGS');
  findings.forEach((finding, index) => {
    lines.push(`${index + 1}. ${String(finding.title || finding.summary || finding.id || 'Untitled finding').trim()}`);
    lines.push(`   fingerprint: ${fingerprints[index]}`);
    if (finding.surface || finding.selector || finding.path || finding.where) {
      lines.push(`   where: ${[finding.surface, finding.selector || finding.path || finding.where].filter(Boolean).join(' / ')}`);
    }
    if (finding.rule || finding.kind) lines.push(`   rule: ${finding.rule || finding.kind}`);
    if (finding.evidence) lines.push(`   evidence: ${String(finding.evidence).slice(0, 1000)}`);
  });
  lines.push('');
  lines.push('RULES');
  lines.push('- Fix all listed dispatchEligible findings in one pass.');
  lines.push('- Do not modify Sweep or the reviewer classification logic.');
  lines.push('- Do not merge. Leave the final merge for the human convergence gate.');
  lines.push('- Run focused verification for the changed target and report what was checked.');
  lines.push('');
  lines.push(`Reviewer envelope: ${verdict.envelopePath || '(none)'}`);
  return lines.join('\n');
}

export function makeConvergenceAuditMetadata({ mode, target, iteration, verdict, fingerprints, coordinatorId, sandboxSessionId }) {
  return {
    source: 'sweep-convergence',
    mode,
    target,
    iteration,
    triggeringReviewerEnvelopePath: verdict?.envelopePath || null,
    actionableFingerprints: _setToSortedArray(fingerprints),
    coordinatorId: coordinatorId == null ? null : Number(coordinatorId),
    sandboxSessionId: sandboxSessionId == null ? null : Number(sandboxSessionId),
  };
}

async function _createSandboxSession({ deps, projectSlug, target, iteration }) {
  const createSandboxSession = _ensureFn(deps, 'createSandboxSession');
  const name = _safeSessionName(target, `${Date.now()}-${iteration}`);
  const result = await createSandboxSession({ project: projectSlug, name });
  if (!result?.ok || !result.session?.id) {
    throw new Error(result?.error || 'Sandbox session creation failed');
  }
  return result.session;
}

async function _queueIteration({ deps, mode, projectSlug, target, iteration, verdict, coordinatorId }) {
  const findings = _actionableFindings(verdict);
  const fingerprints = findings.map(findingFingerprint);
  const fpSet = new Set(fingerprints);
  const session = await _createSandboxSession({ deps, projectSlug, target, iteration });
  const prompt = buildGroundedFixPrompt({ projectSlug, target, iteration, verdict, findings, fingerprints });
  const queueConvergenceIterationFn = typeof deps?.queueConvergenceIteration === 'function'
    ? deps.queueConvergenceIteration
    : queueConvergenceIteration;
  const queued = await queueConvergenceIterationFn({
    project: projectSlug,
    target,
    prompt,
    title: `Sweep convergence iteration ${iteration} — ${target}`,
    coordinatorId,
    sandboxSessionId: session.id,
    status: 'pending_approval',
    metadata: makeConvergenceAuditMetadata({
      mode,
      target,
      iteration,
      verdict,
      fingerprints: fpSet,
      coordinatorId,
      sandboxSessionId: session.id,
    }),
  });
  return { ...queued, sandboxSessionId: Number(session.id), fingerprints: fpSet, prompt };
}

async function _persist(deps, result) {
  const persist = typeof deps?.persistConvergenceResult === 'function'
    ? deps.persistConvergenceResult
    : persistConvergenceResult;
  return persist(result);
}

function _boundResult({ projectSlug, target, coordinatorId, reason, iterations, verdict, details }) {
  return {
    project: projectSlug,
    target,
    coordinatorId,
    status: 'bound_hit',
    reason,
    iterations,
    finalVerdictReference: _verdictRef(verdict),
    pendingHumanMerge: true,
    details,
  };
}

function _cleanResult({ projectSlug, target, coordinatorId, iterations, verdict, details }) {
  return {
    project: projectSlug,
    target,
    coordinatorId,
    status: 'clean',
    reason: 'clean',
    iterations,
    finalVerdictReference: _verdictRef(verdict),
    pendingHumanMerge: true,
    details,
  };
}

export async function runConvergenceGate({
  projectSlug,
  initialVerdict,
  config = null,
  projectPath = null,
  sweepRepoPath = null,
  targetSlug = null,
  deps = {},
} = {}) {
  const target = _verdictTarget(initialVerdict, targetSlug);
  if (!projectSlug || !target) throw new Error('runConvergenceGate: projectSlug and reviewer target are required');

  const guard = validateConvergenceDispatchTarget({ projectSlug, projectPath, sweepRepoPath });
  if (!guard.ok) throw new Error(guard.reason);

  if (!isGroundedReviewerVerdict(initialVerdict)) {
    const result = _boundResult({
      projectSlug,
      target,
      coordinatorId: null,
      reason: 'reviewer_error',
      iterations: 0,
      verdict: initialVerdict,
      details: { error: initialVerdict?.error || 'reviewer returned non-verdict' },
    });
    await _persist(deps, result);
    return { mode: 'A', status: 'bound_hit', reason: 'reviewer_error', iterations: 0, queued: [], convergenceResult: result };
  }

  let currentVerdict = initialVerdict;
  let currentSet = actionableFingerprintSet(currentVerdict);
  if (currentSet.size === 0) {
    const clean = _cleanResult({ projectSlug, target, coordinatorId: null, iterations: 0, verdict: currentVerdict, details: { actionableFingerprints: [] } });
    await _persist(deps, clean);
    return { mode: 'A', status: 'clean', reason: 'clean', iterations: 0, queued: [], convergenceResult: clean };
  }

  const settings = convergenceSettingsForTarget(config, projectSlug, target);
  const queued = [];

  if (settings.mode !== 'B') {
    const prepared = await _queueIteration({ deps, mode: 'A', projectSlug, target, iteration: 1, verdict: currentVerdict, coordinatorId: null });
    queued.push(prepared);
    return {
      mode: 'A',
      status: 'prepared',
      reason: 'pending_human_fix_approval',
      iterations: 0,
      queued,
      convergenceResult: null,
    };
  }

  const approvePrompt = _autoApproveFn(deps);
  const waitForFix = _ensureFn(deps, 'waitForFix');
  const runBuild = _buildFn(deps);
  const runReviewerCheck = _ensureFn(deps, 'runReviewerCheck');
  let coordinatorId = null;
  let iterations = 0;
  const resolved = new Set();
  const history = new Set([_setKey(currentSet)]);

  while (currentSet.size > 0) {
    if (iterations >= settings.maxIterations) {
      const result = _boundResult({
        projectSlug,
        target,
        coordinatorId,
        reason: 'max_iterations',
        iterations,
        verdict: currentVerdict,
        details: { maxIterations: settings.maxIterations, actionableFingerprints: _setToSortedArray(currentSet) },
      });
      await _persist(deps, result);
      return { mode: 'B', status: 'bound_hit', reason: 'max_iterations', iterations, queued, convergenceResult: result };
    }

    const iteration = iterations + 1;
    const prepared = await _queueIteration({ deps, mode: 'B', projectSlug, target, iteration, verdict: currentVerdict, coordinatorId });
    coordinatorId = prepared.coordinatorId;
    prepared.metadata = makeConvergenceAuditMetadata({
      mode: 'B',
      target,
      iteration,
      verdict: currentVerdict,
      fingerprints: prepared.fingerprints,
      coordinatorId,
      sandboxSessionId: prepared.sandboxSessionId,
    });
    queued.push(prepared);

    const approval = await approvePrompt(prepared.queueId);
    if (!approval?.ok) {
      const result = _boundResult({
        projectSlug,
        target,
        coordinatorId,
        reason: 'auto_approval_failed',
        iterations,
        verdict: currentVerdict,
        details: { queueId: prepared.queueId, error: approval?.error || 'approval failed' },
      });
      await _persist(deps, result);
      return { mode: 'B', status: 'bound_hit', reason: 'auto_approval_failed', iterations, queued, convergenceResult: result };
    }

    await waitForFix({ projectSlug, target, queueId: prepared.queueId, coordinatorId, sandboxSessionId: prepared.sandboxSessionId, iteration });
    await runBuild({ projectSlug, target, queueId: prepared.queueId, coordinatorId, sandboxSessionId: prepared.sandboxSessionId, iteration });

    iterations = iteration;
    let nextVerdict;
    try {
      nextVerdict = await runReviewerCheck({ projectSlug, targetSlug: target, coordinatorId, iteration });
    } catch (err) {
      const result = _boundResult({
        projectSlug,
        target,
        coordinatorId,
        reason: 'reviewer_error',
        iterations,
        verdict: currentVerdict,
        details: { error: err?.message || String(err) },
      });
      await _persist(deps, result);
      return { mode: 'B', status: 'bound_hit', reason: 'reviewer_error', iterations, queued, convergenceResult: result };
    }
    if (!isGroundedReviewerVerdict(nextVerdict)) {
      const result = _boundResult({
        projectSlug,
        target,
        coordinatorId,
        reason: 'reviewer_error',
        iterations,
        verdict: nextVerdict || currentVerdict,
        details: { error: nextVerdict?.error || 'reviewer returned non-verdict' },
      });
      await _persist(deps, result);
      return { mode: 'B', status: 'bound_hit', reason: 'reviewer_error', iterations, queued, convergenceResult: result };
    }

    const nextSet = actionableFingerprintSet(nextVerdict);
    for (const fp of currentSet) {
      if (!nextSet.has(fp)) resolved.add(fp);
    }
    const reappeared = _intersection(nextSet, resolved);
    if (reappeared.length) {
      const result = _boundResult({
        projectSlug,
        target,
        coordinatorId,
        reason: 'oscillation',
        iterations,
        verdict: nextVerdict,
        details: { reappearedFingerprints: reappeared, actionableFingerprints: _setToSortedArray(nextSet) },
      });
      await _persist(deps, result);
      return { mode: 'B', status: 'bound_hit', reason: 'oscillation', iterations, queued, convergenceResult: result };
    }
    if (nextSet.size === 0) {
      const clean = _cleanResult({
        projectSlug,
        target,
        coordinatorId,
        iterations,
        verdict: nextVerdict,
        details: { actionableFingerprints: [] },
      });
      await _persist(deps, clean);
      return { mode: 'B', status: 'clean', reason: 'clean', iterations, queued, convergenceResult: clean };
    }
    const nextKey = _setKey(nextSet);
    if (!_isStrictSubset(nextSet, currentSet) || history.has(nextKey)) {
      const result = _boundResult({
        projectSlug,
        target,
        coordinatorId,
        reason: 'no_progress',
        iterations,
        verdict: nextVerdict,
        details: {
          previousFingerprints: _setToSortedArray(currentSet),
          actionableFingerprints: _setToSortedArray(nextSet),
        },
      });
      await _persist(deps, result);
      return { mode: 'B', status: 'bound_hit', reason: 'no_progress', iterations, queued, convergenceResult: result };
    }

    history.add(nextKey);
    currentVerdict = nextVerdict;
    currentSet = nextSet;
  }

  const clean = _cleanResult({ projectSlug, target, coordinatorId, iterations, verdict: currentVerdict, details: { actionableFingerprints: [] } });
  await _persist(deps, clean);
  return { mode: 'B', status: 'clean', reason: 'clean', iterations, queued, convergenceResult: clean };
}

export function targetBasename(pathValue) {
  try { return basename(resolve(pathValue)); } catch { return basename(String(pathValue || '')); }
}
