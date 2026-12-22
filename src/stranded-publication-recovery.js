// #6477 — bounded, idempotent recovery for rows stranded in
// integration_push_state='integrated-awaiting-push'.
//
// Root cause: the boot-integrity guard treated an UNREADABLE diagnostic as a
// found defect and permanently blocked publication. A single boot-time sweep
// stamped 15 rows in ~350ms; every later retry hit the same posture defect.
//
// This pass re-derives publication truth per row and records the outcome:
//   healed — the integrated commit is confirmed on the configured upstream,
//            was pushed by this pass, or publication is not required by the
//            project's gitPublish policy; the row leaves awaiting-push.
//   named  — the row cannot be healed automatically (no commit recorded,
//            commit missing from the repository, content absent from the
//            canonical branch and upstream, fetch failure, push rejected);
//            the reason is recorded on the row and in the recovery log, and
//            the row surfaces as a Needs You item.
//
// Idempotent by construction: stranded rows leave the candidate set after
// settlement, and the bounded verdict backfill selects only non-shipped rows
// with a settled integration transaction. Verdict corrections go through the
// canonical verdict writer and require fresh authoritative remote ancestry.

import { publishAndInspectCommit, normalizeGitPublishPolicy } from './git-publish-state.js';
import { projectConfigForPublicationContract, resolvePublicationContract } from './publication-contract.js';
import { recordIntegrationPush, setTransactionState } from './worktree-run-integration.js';
import { resolveAuthoritativePublication } from './authoritative-publication-resolver.js';
import { findCanonicalPatchEquivalents } from './canonical-patch-equivalence.js';
import {
  authoritativeRemoteAncestryProof,
  listPublicationVerdictBackfillRows,
  rederiveAncestryConfirmedPublicationVerdict,
} from './publication-verdict-heal.js';

export const STRANDED_RECOVERY_DEFAULTS = Object.freeze({
  maxRowsPerProject: 200,
  fetchTimeoutMs: 60_000,
  pushTimeoutMs: 60_000,
  cherryTimeoutMs: 30_000,
});

const COMMIT_RE = /^[0-9a-f]{7,64}$/i;

export function ensureStrandedRecoverySchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS stranded_publication_recovery_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      queue_row_id INTEGER NOT NULL,
      project TEXT,
      outcome TEXT NOT NULL,
      category TEXT,
      reason TEXT NOT NULL,
      evidence_json TEXT,
      healed_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_stranded_recovery_row
      ON stranded_publication_recovery_log(queue_row_id, id);
  `);
}

export function listStrandedPublicationRows(db, { projectFilter = null } = {}) {
  ensureStrandedRecoverySchema(db);
  const promptColumns = new Set(db.prepare('PRAGMA table_info(prompts)').all().map(column => column.name));
  const columns = [
    'id', 'prompt_number', 'authoritative_prompt_number', 'project', 'status', 'verdict',
    'integrated_commit_hash', 'integration_push_state', 'push_confirmed_at',
    'push_result', 'push_error', 'run_commit_hash', 'updated_at',
    promptColumns.has('content') ? 'content' : 'NULL AS content',
    promptColumns.has('metadata') ? 'metadata' : 'NULL AS metadata',
  ];
  const where = projectFilter
    ? `WHERE integration_push_state = 'integrated-awaiting-push' AND push_confirmed_at IS NULL AND project = ?`
    : `WHERE integration_push_state = 'integrated-awaiting-push' AND push_confirmed_at IS NULL`;
  const args = projectFilter ? [projectFilter] : [];
  const hasTransactions = !!db.prepare(`SELECT 1 FROM sqlite_schema
    WHERE type = 'table' AND name = 'run_integration_transactions'`).get();
  const transactionColumns = hasTransactions
    ? `, (SELECT canonical_ref FROM run_integration_transactions tx WHERE tx.queue_row_id = prompts.id) AS integration_canonical_ref,
         (SELECT state FROM run_integration_transactions tx WHERE tx.queue_row_id = prompts.id) AS integration_transaction_state`
    : ', NULL AS integration_canonical_ref, NULL AS integration_transaction_state';
  return db.prepare(`SELECT ${columns.join(', ')}${transactionColumns} FROM prompts ${where} ORDER BY project, id`).all(...args);
}

// A stranded row's publication commit lives in prompts.integrated_commit_hash,
// but that column is not always populated even when the run committed and its
// hashes were durably recorded in prompt_run_commits. Reading only the column
// left such rows permanently unhealable: every pass named them "nothing to
// publish" while the commit was recorded the whole time, one table over. Fall
// back to the run-commit ledger so those rows can be evaluated on their real
// content. The source is carried through so recovery evidence stays honest
// about where the hash came from.
export function resolveStrandedRowCommit(db, row) {
  const declared = String(row?.integrated_commit_hash || '').trim().toLowerCase();
  if (COMMIT_RE.test(declared)) return { commit: declared, source: 'integrated_commit_hash' };
  try {
    const fallback = db.prepare(`
      SELECT commit_hash FROM prompt_run_commits
      WHERE queue_row_id = ? AND commit_hash IS NOT NULL
      ORDER BY commit_sequence DESC, id DESC LIMIT 1
    `).get(row?.id);
    const candidate = String(fallback?.commit_hash || '').trim().toLowerCase();
    if (COMMIT_RE.test(candidate)) return { commit: candidate, source: 'prompt_run_commits' };
  } catch {
    // prompt_run_commits is absent on older databases; fall through to no commit.
  }
  return { commit: '', source: 'none' };
}

function normalizeResult(result) {
  const ok = result?.ok === true || result?.status === 0;
  return {
    ok,
    status: Number.isInteger(result?.status) ? result.status : (ok ? 0 : -1),
    stdout: String(result?.stdout || '').trim(),
    stderr: String(result?.stderr || result?.error?.message || ''),
  };
}

function nowIso(now) {
  return new Date(now()).toISOString();
}

function canonicalRefFor(project, row = null) {
  const configured = String(
    row?.integration_canonical_ref
    || project?.gitPublish?.branch
    || project?.settings?.worktree?.canonicalBranch
    || project?.worktree?.canonicalBranch
    || project?.canonicalBranch
    || '',
  ).trim();
  if (!configured) return null;
  if (configured.startsWith('refs/')) return configured;
  return `refs/heads/${configured}`;
}

function branchFromRef(value) {
  return String(value || '').trim()
    .replace(/^refs\/heads\//, '')
    .replace(/^refs\/remotes\/[^/]+\//, '') || null;
}

function remoteFor(project) {
  return String(project?.gitPublish?.remote || '').trim() || 'origin';
}

function logRecoveryRow(db, { queueRowId, project, outcome, category, reason, evidence, now }) {
  ensureStrandedRecoverySchema(db);
  db.prepare(`
    INSERT INTO stranded_publication_recovery_log (
      queue_row_id, project, outcome, category, reason, evidence_json, healed_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    Number(queueRowId),
    project || null,
    outcome,
    category || null,
    String(reason).slice(0, 2000),
    evidence ? JSON.stringify(evidence) : null,
    nowIso(now),
    nowIso(now),
  );
}

function setRowPushError(db, queueRowId, error) {
  db.prepare(`UPDATE prompts SET push_error = ? WHERE id = ?`)
    .run(String(error).slice(0, 4000), Number(queueRowId));
}

// Record a settled publication directly (used when the integration
// transaction cannot be transitioned by recordIntegrationPush, e.g. the
// integrated commit was superseded by a rebase and is no longer reachable
// from the canonical ref).
function recordSettledPublicationDirect(db, { queueRowId, category, reason, now }) {
  const pushResult = JSON.stringify({
    attempted: false,
    confirmed: true,
    category,
    reason,
  });
  db.prepare(`
    UPDATE prompts
       SET integration_push_state = 'pushed',
           push_confirmed_at = COALESCE(push_confirmed_at, ?),
           push_result = ?,
           push_error = NULL
     WHERE id = ?
  `).run(nowIso(now), pushResult, Number(queueRowId));
}

// #7177a — a rejected push must be reconciled against what actually landed
// BEFORE the row is recorded as stranded, not discovered by a later sweep.
// #7133 held a dependency-pool slot for 4+ hours as integrated-awaiting-push
// while its work was on origin/master the whole time, under a different
// hash: the original push was rejected, but the identical patch was
// re-committed and pushed by a separate process shortly after. Every later
// pass kept re-stranding the same row because the equivalence check this
// file already had (`git cherry`, below) only runs when the commit is not an
// ancestor of the LOCAL canonical ref — a push-rejected row is typically
// already on the local branch, so that check was unreachable from here.
//
// Patch equivalence alone is never landing (a same-message commit with
// different content is not a twin, and a patch-identical commit that never
// reached canonical is not either): the candidate found by
// canonical-patch-equivalence.js is re-verified through the same
// authoritative remote-ancestry proof every other heal in this file relies
// on before it is ever recorded as this row's published commit.
async function reconcileRejectedPushAgainstCanonical({
  projectRoot, commit, canonicalRef, upstreamRef, policy, remote, runGit, resolvePublication, timeoutMs,
}) {
  let equivalents = null;
  try {
    equivalents = await findCanonicalPatchEquivalents(projectRoot, [commit], upstreamRef, { runGit, timeoutMs });
  } catch {
    equivalents = null;
  }
  if (equivalents === null) {
    return { checked: false, landedCommit: null, reason: 'canonical-patch-equivalence check could not run' };
  }
  const twin = equivalents.get(commit) || null;
  if (!twin) {
    return { checked: true, landedCommit: null, reason: `canonical-patch-equivalence check ran against ${upstreamRef} and found no equivalent commit` };
  }
  const twinVerdict = await resolvePublication({
    projectRoot,
    candidateCommit: twin,
    canonicalRef,
    policy,
    remote,
    publicationRequired: true,
    runGit,
    timeoutMs,
  });
  const twinProof = authoritativeRemoteAncestryProof(twinVerdict, twin);
  if (!twinProof.proven) {
    return { checked: true, landedCommit: null, reason: `canonical-patch-equivalence found commit ${twin}, but it is not confirmed as an ancestor of ${upstreamRef} by remote authority` };
  }
  return { checked: true, landedCommit: twin, reason: null, publicationVerdict: twinVerdict };
}

/**
 * Re-run publication for every stranded row and record the outcome per row.
 *
 * runGit(projectRoot, args, options) -> { ok, status, stdout, stderr }
 * (both `ok:boolean` and `status:number` result shapes are accepted)
 */
export async function recoverStrandedPublicationRows({
  db,
  projects = {},
  log = () => {},
  now = Date.now,
  runGit = null,
  resolvePublication = resolveAuthoritativePublication,
  rederiveVerdict = null,
  dryRun = false,
  fetchUpstream = true,
  maxRowsPerProject = STRANDED_RECOVERY_DEFAULTS.maxRowsPerProject,
  fetchTimeoutMs = STRANDED_RECOVERY_DEFAULTS.fetchTimeoutMs,
  pushTimeoutMs = STRANDED_RECOVERY_DEFAULTS.pushTimeoutMs,
  cherryTimeoutMs = STRANDED_RECOVERY_DEFAULTS.cherryTimeoutMs,
  backfillLimit = STRANDED_RECOVERY_DEFAULTS.maxRowsPerProject,
} = {}) {
  if (typeof runGit !== 'function') throw new TypeError('runGit is required');
  if (typeof resolvePublication !== 'function') throw new TypeError('resolvePublication is required');
  const strandedRows = listStrandedPublicationRows(db).map(row => ({ ...row, recoveryKind: 'stranded' }));
  const backfillRows = Object.keys(projects || {}).flatMap(project =>
    listPublicationVerdictBackfillRows(db, { limit: backfillLimit, projectFilter: project })
      .map(row => ({ ...row, recoveryKind: 'verdict-backfill' })));
  const rowsById = new Map(strandedRows.map(row => [Number(row.id), row]));
  for (const row of backfillRows) if (!rowsById.has(Number(row.id))) rowsById.set(Number(row.id), row);
  const rows = [...rowsById.values()];
  const recordLog = dryRun ? () => {} : (entry) => logRecoveryRow(db, { ...entry, now });
  const summary = {
    scanned: rows.length,
    healed: 0,
    verdictHealed: 0,
    named: 0,
    byProject: {},
    rows: [],
  };

  const byProject = new Map();
  for (const row of rows) {
    if (!byProject.has(row.project)) byProject.set(row.project, []);
    const bucket = byProject.get(row.project);
    if (bucket.length < Math.max(1, Number(maxRowsPerProject) || 1)) bucket.push(row);
  }

  for (const [slug, projectRows] of byProject) {
    const project = projects?.[slug] || {};
    const projectRoot = project?.path || null;
    const projectSummary = { slug, projectRoot, rows: projectRows.length, healed: 0, named: 0, fetchFailed: false, pushAttempted: 0 };
    summary.byProject[slug] = projectSummary;

    if (!projectRoot) {
      for (const row of projectRows) {
        const reason = 'project root is not configured; publication cannot be re-run';
        recordLog({ queueRowId: row.id, project: slug, outcome: 'named', category: 'missing-project-root', reason, evidence: { project: slug }, now });
        if (!dryRun) setRowPushError(db, row.id, `stranded-publication recovery: ${reason}`);
        summary.named += 1;
        projectSummary.named += 1;
        summary.rows.push({ id: row.id, promptNumber: row.prompt_number, project: slug, outcome: 'named', reason });
      }
      continue;
    }

    const fetchedBranches = new Map();

    for (const row of projectRows) {
      const publicationContract = resolvePublicationContract({ row, projectConfig: project });
      const effectiveProject = projectConfigForPublicationContract(project, publicationContract);
      const policy = normalizeGitPublishPolicy(effectiveProject);
      const pushRequired = publicationContract.publicationRequired === true;
      const remote = remoteFor(effectiveProject);
      if (publicationContract.actionable) {
        const reason = publicationContract.actionable;
        recordLog({ queueRowId: row.id, project: slug, outcome: 'named', category: 'publication-policy-conflict', reason, evidence: { publicationContract }, now });
        if (!dryRun) setRowPushError(db, row.id, `stranded-publication recovery: ${reason}`);
        summary.named += 1;
        projectSummary.named += 1;
        summary.rows.push({ id: row.id, promptNumber: row.prompt_number, project: slug, outcome: 'named', reason });
        continue;
      }
      const { commit, source: commitSource } = resolveStrandedRowCommit(db, row);
      if (!COMMIT_RE.test(commit)) {
        const reason = 'no integrated commit hash is recorded for this row, and the run-commit ledger has none either; there is nothing to publish';
        recordLog({ queueRowId: row.id, project: slug, outcome: 'named', category: 'no-integrated-commit', reason, evidence: { pushError: row.push_error || null }, now });
        if (!dryRun) setRowPushError(db, row.id, `stranded-publication recovery: ${reason}`);
        summary.named += 1;
        projectSummary.named += 1;
        summary.rows.push({ id: row.id, promptNumber: row.prompt_number, project: slug, outcome: 'named', reason });
        continue;
      }

      const configuredCanonicalRef = canonicalRefFor(effectiveProject, row);
      let publicationVerdict = await resolvePublication({
        projectRoot,
        candidateCommit: commit,
        canonicalRef: configuredCanonicalRef,
        policy,
        remote,
        // Recovery always asks the remote authority first. A commit-only policy
        // changes whether Orbit must push; it does not erase proof that the exact
        // commit is already on the canonical upstream.
        publicationRequired: true,
        runGit,
        timeoutMs: fetchTimeoutMs,
      });
      const canonicalRef = publicationVerdict?.evidence?.canonicalRef || configuredCanonicalRef;
      const canonicalBranch = branchFromRef(
        publicationVerdict?.evidence?.remoteTrackingRef
        || publicationVerdict?.evidence?.remoteRef
        || canonicalRef,
      );
      const upstreamRef = publicationVerdict?.evidence?.remoteTrackingRef
        || (canonicalBranch ? `${remote}/${canonicalBranch}` : null);

      const rederiveConfirmedVerdict = async () => {
        if (dryRun || typeof rederiveVerdict !== 'function') return { changed: false, skipped: dryRun ? 'dry-run' : 'no-verdict-writer' };
        const result = await rederiveAncestryConfirmedPublicationVerdict({
          db, row, publicationVerdict, projectRoot, setVerdict: rederiveVerdict, now,
        });
        if (result.changed) {
          summary.verdictHealed += 1;
          projectSummary.verdictHealed = (projectSummary.verdictHealed || 0) + 1;
        }
        return result;
      };

      const remoteProof = authoritativeRemoteAncestryProof(publicationVerdict, commit);
      if (row.recoveryKind === 'verdict-backfill') {
        if (!remoteProof.proven) {
          summary.rows.push({ id: row.id, promptNumber: row.prompt_number, project: slug, outcome: 'skipped', reason: 'remote ancestry is not confirmed' });
          continue;
        }
        const verdictHeal = await rederiveConfirmedVerdict();
        if (verdictHeal.changed) {
          const reason = `integrated commit ${commit} re-derived through the verdict pipeline after ancestry confirmation on ${upstreamRef}`;
          recordLog({ queueRowId: row.id, project: slug, outcome: 'healed', category: 'terminal-verdict-rederived', reason, evidence: { commit, commitSource, upstreamRef, publicationVerdict }, now });
          summary.healed += 1;
          projectSummary.healed += 1;
          summary.rows.push({ id: row.id, promptNumber: row.prompt_number, project: slug, outcome: 'healed', reason });
        } else {
          summary.rows.push({ id: row.id, promptNumber: row.prompt_number, project: slug, outcome: 'skipped', reason: verdictHeal.skipped });
        }
        continue;
      }

      const exists = normalizeResult(await runGit(projectRoot, ['cat-file', '-e', `${commit}^{commit}`], { timeout: 15_000 }));
      if (!exists.ok) {
        const reason = `integrated commit ${commit} is not present in ${slug} repository`;
        recordLog({ queueRowId: row.id, project: slug, outcome: 'named', category: 'commit-missing-in-repository', reason, evidence: { commit, commitSource }, now });
        if (!dryRun) setRowPushError(db, row.id, `stranded-publication recovery: ${reason}`);
        summary.named += 1;
        projectSummary.named += 1;
        summary.rows.push({ id: row.id, promptNumber: row.prompt_number, project: slug, outcome: 'named', reason });
        continue;
      }

      if (!canonicalRef || !canonicalBranch || !upstreamRef) {
        const reason = 'the repository canonical branch could not be resolved without guessing';
        recordLog({ queueRowId: row.id, project: slug, outcome: 'named', category: 'canonical-ref-unresolved', reason, evidence: { commit, commitSource, publicationVerdict }, now });
        if (!dryRun) setRowPushError(db, row.id, `stranded-publication recovery: ${reason}`);
        summary.named += 1;
        projectSummary.named += 1;
        summary.rows.push({ id: row.id, promptNumber: row.prompt_number, project: slug, outcome: 'named', reason });
        continue;
      }

      const fetchKey = `${remote}/${canonicalBranch}`;
      let fetched = fetchedBranches.get(fetchKey) === true;
      if (fetchUpstream && !fetchedBranches.has(fetchKey)) {
        const fetch = normalizeResult(await runGit(projectRoot, ['fetch', '--quiet', remote, canonicalBranch], { timeout: fetchTimeoutMs }));
        fetchedBranches.set(fetchKey, fetch.ok);
        fetched = fetch.ok;
        if (!fetch.ok) {
          log(`[stranded-publish] ${slug}: upstream fetch failed; rows will be named rather than falsely confirmed (${fetch.stderr.slice(0, 200)})`);
          projectSummary.fetchFailed = true;
        }
      }

      const onCanonical = normalizeResult(await runGit(projectRoot, ['merge-base', '--is-ancestor', commit, canonicalRef], { timeout: 15_000 }));
      // The resolver can be indeterminate when its fetch cannot refresh an
      // otherwise readable tracking ref. In this existing recovery path, ask
      // the configured origin ref directly before attempting another push.
      const directRemote = !remoteProof.proven && upstreamRef
        ? normalizeResult(await runGit(projectRoot, ['merge-base', '--is-ancestor', commit, upstreamRef], { timeout: 15_000 }))
        : null;
      const settlementVerdict = directRemote?.ok
        ? {
          ...publicationVerdict,
          candidateCommit: commit,
          evidence: {
            ...publicationVerdict?.evidence,
            remoteTrackingRef: upstreamRef,
            ancestryResult: {
              ...publicationVerdict?.evidence?.ancestryResult,
              authoritative: { outcome: 'ancestor', status: 0 },
            },
          },
        }
        : publicationVerdict;

      if (remoteProof.proven || directRemote?.ok) {
        // The commit is already on the configured upstream: the truthful heal
        // is confirmation, not another push.
        const reason = `integrated commit ${commit} confirmed on ${upstreamRef} by ancestry`;
        const result = {
          attempted: false,
          confirmed: true,
          category: 'integration-publication-confirmed',
          reason,
        };
        let recorded = false;
        if (!dryRun) {
          try {
            // Even under commit-only policy, this branch has stronger evidence:
            // the exact commit is actually present on the remote canonical ref.
            // Preserve that observed fact as `pushed`; `not-required` is reserved
            // for the local-only branch below.
            const recordedPush = recordIntegrationPush({ db, projectRoot, queueRowId: row.id, pushed: true, pushRequired: true, result, publicationVerdict: settlementVerdict, runGit });
            recorded = recordedPush?.ok === true;
          } catch (error) {
            log(`[stranded-publish] ${slug} q${row.id}: recordIntegrationPush failed (${error?.message}); recording directly`);
          }
          if (!recorded) recordSettledPublicationDirect(db, { queueRowId: row.id, category: 'integration-publication-confirmed', reason, now });
        }
        const verdictHeal = await rederiveConfirmedVerdict();
        recordLog({ queueRowId: row.id, project: slug, outcome: 'healed', category: 'integration-publication-confirmed', reason, evidence: { commit, commitSource, upstreamRef, publicationVerdict, verdictHeal: verdictHeal.changed === true }, now });
        summary.healed += 1;
        projectSummary.healed += 1;
        summary.rows.push({ id: row.id, promptNumber: row.prompt_number, project: slug, outcome: 'healed', reason });
        continue;
      }

      if (onCanonical.ok) {
        if (pushRequired) {
          projectSummary.pushAttempted += 1;
          const published = await publishAndInspectCommit({ cwd: projectRoot, commit, publishTip: commit,
            project: effectiveProject,
            runGit: (args, cwd, options) => runGit(cwd, args, options),
            pushTimeoutMs: effectiveProject?.settings?.worktree?.isolation === 'required' ? 900_000 : pushTimeoutMs,
          });
          const push = { ok: published?.push?.exitCode === 0, stderr: published?.push?.reason || published?.push?.stderrSummary || '' };
          if (push.ok) {
            publicationVerdict = await resolvePublication({
              projectRoot,
              candidateCommit: commit,
              canonicalRef,
              policy,
              remote,
              publicationRequired: true,
              runGit,
              timeoutMs: fetchTimeoutMs,
            });
            const pushedProof = authoritativeRemoteAncestryProof(publicationVerdict, commit);
            if (!pushedProof.proven) {
              const reason = `push of ${commit} completed, but authoritative ancestry on ${upstreamRef} could not be confirmed`;
              recordLog({ queueRowId: row.id, project: slug, outcome: 'named', category: 'push-unconfirmed', reason, evidence: { commit, commitSource, upstreamRef, publicationVerdict }, now });
              if (!dryRun) setRowPushError(db, row.id, `stranded-publication recovery: ${reason}`);
              summary.named += 1;
              projectSummary.named += 1;
              summary.rows.push({ id: row.id, promptNumber: row.prompt_number, project: slug, outcome: 'named', reason });
              continue;
            }
            const reason = `integrated commit ${commit} pushed to ${remote}/${canonicalBranch} and confirmed by ancestry`;
            let recorded = false;
            if (!dryRun) {
              try {
                const recordedPush = recordIntegrationPush({ db, projectRoot, queueRowId: row.id, pushed: true, pushRequired, result: { attempted: true, confirmed: true, category: 'integration-publication-pushed-by-recovery', reason }, publicationVerdict, runGit });
                recorded = recordedPush?.ok === true;
              } catch (error) {
                log(`[stranded-publish] ${slug} q${row.id}: recordIntegrationPush failed (${error?.message}); recording directly`);
              }
              if (!recorded) recordSettledPublicationDirect(db, { queueRowId: row.id, category: 'integration-publication-pushed-by-recovery', reason, now });
            }
            const verdictHeal = await rederiveConfirmedVerdict();
            recordLog({ queueRowId: row.id, project: slug, outcome: 'healed', category: 'integration-publication-pushed-by-recovery', reason, evidence: { commit, commitSource, upstreamRef, publicationVerdict, verdictHeal: verdictHeal.changed === true }, now });
            summary.healed += 1;
            projectSummary.healed += 1;
            summary.rows.push({ id: row.id, promptNumber: row.prompt_number, project: slug, outcome: 'healed', reason });
            continue;
          }
          const rejectionReason = `push of ${commit} to ${remote}/${canonicalBranch} was rejected: ${(push.stderr || 'push failed').split(/\r?\n/)[0].slice(0, 300)}`;

          // Before stranding: the pre-push hook (or a race) may have blocked
          // THIS push while the identical work landed under a different hash
          // via a separate process. Reconcile now, not on a later sweep.
          const equivalence = await reconcileRejectedPushAgainstCanonical({
            projectRoot, commit, canonicalRef, upstreamRef, policy, remote, runGit,
            resolvePublication, timeoutMs: fetchTimeoutMs,
          });

          let equivalenceSettleError = null;
          if (equivalence.landedCommit) {
            const healReason = `${rejectionReason}; canonical-patch-equivalence proves commit ${equivalence.landedCommit} is already confirmed on ${upstreamRef} by ancestry, so it is recorded as this row's published commit`;
            let recorded = dryRun;
            if (!dryRun) {
              try {
                if (row.integration_transaction_state != null) {
                  setTransactionState(db, row.id, 'complete', { integrated_commit_hash: equivalence.landedCommit }, { projectRoot, runGit, publicationVerdict: equivalence.publicationVerdict });
                }
                db.prepare(`UPDATE prompts
                   SET integrated_commit_hash = ?,
                       integration_push_state = 'pushed',
                       push_confirmed_at = COALESCE(push_confirmed_at, ?),
                       push_result = ?,
                       push_error = NULL
                 WHERE id = ?`).run(
                  equivalence.landedCommit,
                  nowIso(now),
                  JSON.stringify({ attempted: true, confirmed: true, category: 'integration-publication-confirmed-equivalent-after-push-rejection', reason: healReason, supersededCommit: commit }),
                  Number(row.id),
                );
                recorded = true;
              } catch (error) {
                equivalenceSettleError = error?.message || String(error);
                log(`[stranded-publish] ${slug} q${row.id}: settling to canonical-patch-equivalent commit ${equivalence.landedCommit} failed (${equivalenceSettleError}); row left for the next pass`);
              }
            }
            if (recorded) {
              const verdictHeal = await rederiveConfirmedVerdict();
              recordLog({ queueRowId: row.id, project: slug, outcome: 'healed', category: 'integration-publication-confirmed-equivalent-after-push-rejection', reason: healReason, evidence: { commit, commitSource, upstreamRef, supersededCommit: commit, landedCommit: equivalence.landedCommit, publicationVerdict: equivalence.publicationVerdict, verdictHeal: verdictHeal.changed === true }, now });
              summary.healed += 1;
              projectSummary.healed += 1;
              summary.rows.push({ id: row.id, promptNumber: row.prompt_number, project: slug, outcome: 'healed', reason: healReason });
              continue;
            }
          }

          const equivalenceReason = equivalence.landedCommit
            ? `canonical-patch-equivalence found commit ${equivalence.landedCommit} confirmed on ${upstreamRef}, but settling the row failed (${equivalenceSettleError})`
            : equivalence.reason;
          const reason = `${rejectionReason}; ${equivalenceReason}`;
          recordLog({ queueRowId: row.id, project: slug, outcome: 'named', category: 'push-rejected', reason, evidence: { commit, commitSource, stderr: push.stderr.slice(0, 500), equivalenceChecked: equivalence.checked, equivalenceReason }, now });
          if (!dryRun) setRowPushError(db, row.id, `stranded-publication recovery: ${reason}`);
          summary.named += 1;
          projectSummary.named += 1;
          summary.rows.push({ id: row.id, promptNumber: row.prompt_number, project: slug, outcome: 'named', reason });
          continue;
        }
        // Policy performs no remote push: settle truthfully as not-required.
        const reason = `project gitPublish mode "${policy.mode}" performs no remote push; integrated commit ${commit} is on the local canonical branch ${canonicalBranch}`;
        const result = {
          attempted: false,
          confirmed: true,
          category: 'publication-not-required',
          reason,
        };
        let recorded = false;
        if (!dryRun) {
          try {
            const recordedPush = recordIntegrationPush({ db, projectRoot, queueRowId: row.id, pushed: false, pushRequired: false, result, runGit });
            recorded = recordedPush?.ok === true;
          } catch (error) {
            log(`[stranded-publish] ${slug} q${row.id}: recordIntegrationPush failed (${error?.message}); recording directly`);
          }
          if (!recorded) recordSettledPublicationDirect(db, { queueRowId: row.id, category: 'publication-not-required', reason, now });
        }
        recordLog({ queueRowId: row.id, project: slug, outcome: 'healed', category: 'publication-not-required', reason, evidence: { commit, commitSource, canonicalBranch, mode: policy.mode }, now });
        summary.healed += 1;
        projectSummary.healed += 1;
        summary.rows.push({ id: row.id, promptNumber: row.prompt_number, project: slug, outcome: 'healed', reason });
        continue;
      }

      // Not contained by the canonical branch. The commit may have been
      // superseded by a rebase that re-committed the same content: git cherry
      // compares patch-ids without needing any special runner input support.
      let equivalentUpstream = false;
      if (fetched) {
        const cherry = normalizeResult(await runGit(projectRoot, ['cherry', upstreamRef, commit], { timeout: cherryTimeoutMs }));
        const line = cherry.stdout.split(/\r?\n/).map(value => value.trim()).find(value => /^[-+] [0-9a-f]{7,64}(?:$| )/.test(value));
        equivalentUpstream = cherry.ok && Boolean(line) && line.startsWith('- ');
      }
      if (equivalentUpstream) {
        const reason = `integrated commit ${commit} is no longer on the canonical branch, but git cherry proves an equivalent commit is already applied on ${upstreamRef}`;
        if (!dryRun) recordSettledPublicationDirect(db, { queueRowId: row.id, category: 'integration-publication-confirmed-rebased', reason, now });
        recordLog({ queueRowId: row.id, project: slug, outcome: 'healed', category: 'integration-publication-confirmed-rebased', reason, evidence: { commit, commitSource, upstreamRef }, now });
        summary.healed += 1;
        projectSummary.healed += 1;
        summary.rows.push({ id: row.id, promptNumber: row.prompt_number, project: slug, outcome: 'healed', reason });
        continue;
      }
      const reason = `integrated commit ${commit} is not contained by ${canonicalBranch} and no equivalent commit is applied on ${upstreamRef}; the commit is preserved in the local repository and requires an operator decision`;
      recordLog({ queueRowId: row.id, project: slug, outcome: 'named', category: 'content-absent-from-canonical', reason, evidence: { commit, commitSource, canonicalBranch, upstreamRef, fetchSucceeded: fetched }, now });
      if (!dryRun) setRowPushError(db, row.id, `stranded-publication recovery: ${reason}`);
      summary.named += 1;
      projectSummary.named += 1;
      summary.rows.push({ id: row.id, promptNumber: row.prompt_number, project: slug, outcome: 'named', reason });
    }

  }

  return summary;
}
