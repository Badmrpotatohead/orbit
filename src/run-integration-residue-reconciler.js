// Residue reconciler for parked run-integration transactions.
//
// A transaction left in an intermediate logged state ('pushed' /
// 'row_recorded') on a queue row that is already terminal is residue: the work
// finished, the row settled, and only the transaction never advanced to
// 'complete'. `janitorIntegrationTransactions` deliberately RETAINS any
// transaction carrying an integrated_commit_hash rather than closing it from a
// logged outcome, so this residue accumulates forever (24 rows in `blc` alone
// on 2026-08-27). Individually harmless, collectively it makes every sweep
// re-read dead rows, trips naive quiescence probes, and misrepresents
// publication state.
//
// What "reconciled" means here, and nothing more: Git — not the stored log —
// proves that this transaction's work is present on the canonical ref. Either
// the recorded integrated commit (or the run commit) is an ancestor of the
// canonical tip, or a canonical commit carries the identical patch (a
// cherry-pick onto a moved base necessarily has a different hash). When that
// proof exists the transaction is advanced to 'complete' with an append-only
// outcome_log event naming the evidence. When it does not, nothing is written:
// the transaction is left exactly as found and only a counted diagnostic
// records that it was inspected.
//
// Safety envelope (enforced by construction, see tests):
//   • never writes prompts.status, prompts.verdict, or any verdict field;
//   • never deletes or rewrites history — outcome_log is append-only;
//   • never demotes a transaction (only parked → complete, never the reverse);
//   • read-only/ref-safe Git probes only (status / rev-parse / ls-remote /
//     no-FETCH_HEAD object fetch / merge-base / show / patch-id), all async and
//     bounded by a timeout, so nothing timer-reachable spawns Git synchronously.

import {
  RESIDUE_INTEGRATION_STATES,
  appendStoredOutcomeLog,
  readStoredRunIntegrationRows,
} from './run-truth.js';
import { findCanonicalPatchEquivalents } from './canonical-patch-equivalence.js';
import { setTransactionState } from './worktree-run-integration.js';
import {
  AUTHORITATIVE_PUBLICATION_VERDICTS,
  resolveAuthoritativePublications,
} from './authoritative-publication-resolver.js';

export const RESIDUE_RECONCILER_SOURCE = 'residue_reconciler';
export const RESIDUE_RECONCILER_EVENT = 'residue_reconciled';
export const RESIDUE_RECONCILE_LIMIT_PER_PASS = 10;
export const RESIDUE_PATCH_SEARCH_DEPTH = 500;

const COMMIT_RE = /^[0-9a-f]{7,64}$/;

function commitCandidates(row) {
  return [...new Set([row?.integrated_commit_hash, row?.run_commit_hash]
    .map(value => String(value || '').trim().toLowerCase())
    .filter(value => COMMIT_RE.test(value)))];
}

/**
 * A synchronous `runGit` façade over facts this pass ALREADY observed with the
 * async worker. `setTransactionState('complete', …)` re-verifies exact
 * reachability through a synchronous probe; feeding it a live spawn would put
 * a synchronous subprocess on a timer-reachable path. This shim answers only
 * the two questions that check asks, only for the exact ref/tip/commits proven
 * above, and fails closed on anything else — it can never invent a proof.
 */
export function observedReachabilityFacts({ canonicalRef, canonicalTip, reachableCommits = [] } = {}) {
  const ref = String(canonicalRef || '').trim();
  const tip = String(canonicalTip || '').trim().toLowerCase();
  const proven = new Set([...reachableCommits]
    .map(value => String(value || '').trim().toLowerCase())
    .filter(value => COMMIT_RE.test(value)));
  return (_cwd, args = []) => {
    const argv = (Array.isArray(args) ? args : []).map(value => String(value));
    if (ref && tip && argv.length === 3
        && argv[0] === 'rev-parse' && argv[1] === '--verify' && argv[2] === `${ref}^{commit}`) {
      return { ok: true, status: 0, stdout: tip, stderr: '' };
    }
    if (tip && argv.length === 4
        && argv[0] === 'merge-base' && argv[1] === '--is-ancestor'
        && argv[3].trim().toLowerCase() === tip
        && proven.has(argv[2].trim().toLowerCase())) {
      return { ok: true, status: 0, stdout: '', stderr: '' };
    }
    return { ok: false, status: 1, stdout: '', stderr: 'residue-reconciler: observed facts only' };
  };
}

/**
 * Prove, with real Git facts, whether a residue transaction's work is on the
 * canonical ref. Returns `{ proven: false, reason }` for every inconclusive
 * outcome — an unreadable ref, a failed patch batch, or a genuine negative all
 * leave the transaction untouched.
 */
async function proveCanonicalPresence({ projectRoot, canonicalRef, commits, policy, runGit }) {
  const publicationBatch = await resolveAuthoritativePublications({
    projectRoot,
    candidateCommits: commits,
    canonicalRef,
    policy,
    publicationRequired: String(policy?.mode || '').trim().toLowerCase() === 'push-upstream',
    runGit,
    timeoutMs: 15_000,
  });
  const indeterminateVerdict = publicationBatch.results.find(result => result.verdict === AUTHORITATIVE_PUBLICATION_VERDICTS.INDETERMINATE);
  if (indeterminateVerdict) {
    return { proven: false, reason: indeterminateVerdict.reason || 'authoritative-publication-unavailable', publicationVerdict: indeterminateVerdict };
  }
  for (const publicationVerdict of publicationBatch.results) {
    if (publicationVerdict.verdict === AUTHORITATIVE_PUBLICATION_VERDICTS.SHIPPED) {
      return {
        proven: true,
        check: 'ancestry',
        provingCommit: publicationVerdict.candidateCommit,
        observedCommit: publicationVerdict.candidateCommit,
        publicationVerdict,
      };
    }
  }
  // A cherry-pick onto a moved base carries the same patch under a different
  // hash. Judge equivalence, never raw hash identity.
  const authoritativeRef = publicationBatch.results[0]?.evidence?.remoteCanonicalOid
    || publicationBatch.results[0]?.evidence?.localCanonicalOid
    || null;
  if (!authoritativeRef) return { proven: false, reason: 'authoritative-canonical-tip-unavailable' };
  let equivalents = null;
  try {
    equivalents = await findCanonicalPatchEquivalents(projectRoot, commits, authoritativeRef, {
      runGit,
      searchDepth: RESIDUE_PATCH_SEARCH_DEPTH,
    });
  } catch {
    equivalents = null;
  }
  if (equivalents === null) return { proven: false, reason: 'patch-identity-unavailable' };
  for (const commit of commits) {
    const twin = equivalents.get(commit);
    if (!twin) continue;
    // Belt and braces: route the twin through the same authority resolver too.
    const twinBatch = await resolveAuthoritativePublications({
      projectRoot,
      candidateCommits: [twin],
      canonicalRef,
      policy,
      publicationRequired: String(policy?.mode || '').trim().toLowerCase() === 'push-upstream',
      runGit,
      timeoutMs: 15_000,
    });
    const publicationVerdict = twinBatch.results[0] || null;
    if (publicationVerdict?.verdict !== AUTHORITATIVE_PUBLICATION_VERDICTS.SHIPPED) continue;
    return { proven: true, check: 'patch_identity', provingCommit: twin, observedCommit: commit, publicationVerdict };
  }
  return { proven: false, reason: 'not-reachable-and-no-canonical-patch-twin' };
}

function appendResidueEvidence(db, queueRowId, transaction, evidence) {
  const outcomeLog = appendStoredOutcomeLog(transaction?.outcome_log, RESIDUE_RECONCILER_EVENT, {
    observedAt: new Date().toISOString(),
    source: RESIDUE_RECONCILER_SOURCE,
    ...evidence,
  });
  db.prepare('UPDATE run_integration_transactions SET outcome_log = ? WHERE queue_row_id = ?')
    .run(outcomeLog, Number(queueRowId));
}

/**
 * Bounded, per-project residue reconciliation pass. A no-op when there is no
 * residue: with no candidate rows it performs zero Git calls and zero writes.
 */
export async function reconcileResidueIntegrationTransactions({
  db,
  projectRootsBySlug = {},
  policiesBySlug = {},
  limit = RESIDUE_RECONCILE_LIMIT_PER_PASS,
  project = null,
  runGit,
  log = () => {},
} = {}) {
  const summary = {
    inspected: 0,
    reconciled: [],
    unproven: 0,
    skipped: 0,
    reasons: {},
    limit: Math.max(0, Math.floor(Number(limit) || 0)),
  };
  const countReason = (reason) => {
    summary.reasons[reason] = (summary.reasons[reason] || 0) + 1;
  };
  if (!db?.prepare || summary.limit === 0 || typeof runGit !== 'function') return summary;

  const rows = readStoredRunIntegrationRows(db, 'residue-candidates', {
    limit: summary.limit,
    ...(project ? { project } : {}),
  });
  if (rows.length === 0) return summary;

  for (const row of rows) {
    summary.inspected += 1;
    const parkedState = String(row.logged_state || row.legacy_state || '').trim().toLowerCase();
    if (!RESIDUE_INTEGRATION_STATES.includes(parkedState)) {
      summary.skipped += 1;
      countReason('not-a-residue-state');
      continue;
    }
    const projectRoot = projectRootsBySlug?.[row.project] || null;
    const canonicalRef = String(row.canonical_ref || '').trim();
    if (!projectRoot || !canonicalRef) {
      summary.skipped += 1;
      countReason(projectRoot ? 'canonical-ref-unavailable' : 'project-root-unavailable');
      continue;
    }
    const commits = commitCandidates(row);
    if (commits.length === 0) {
      summary.skipped += 1;
      countReason('no-candidate-commit');
      continue;
    }

    const proof = await proveCanonicalPresence({
      projectRoot,
      canonicalRef,
      commits,
      policy: policiesBySlug?.[row.project] || {},
      runGit,
    });
    if (!proof.proven) {
      // Not provable is not a failure and must stay quiet: leave the
      // transaction exactly as found and count the diagnostic.
      summary.unproven += 1;
      countReason(proof.reason || 'unproven');
      continue;
    }

    const storedIntegratedCommit = String(row.integrated_commit_hash || '').trim().toLowerCase();
    // The proving commit becomes the transaction's integrated commit only when
    // the stored hash is NOT the one Git found on canonical (the patch-twin
    // case). The superseded hash is preserved in the evidence event; nothing is
    // ever discarded.
    const rewriteIntegratedCommit = proof.provingCommit !== storedIntegratedCommit;
    const canonicalTip = proof.publicationVerdict?.evidence?.remoteCanonicalOid
      || proof.publicationVerdict?.evidence?.localCanonicalOid
      || null;
    const evidence = {
      parkedState,
      check: proof.check,
      provingCommit: proof.provingCommit,
      observedCommit: proof.observedCommit,
      canonicalRef,
      canonicalTip,
      publicationVerdict: proof.publicationVerdict || null,
      previousIntegratedCommitHash: storedIntegratedCommit || null,
      rewroteIntegratedCommitHash: rewriteIntegratedCommit,
      queueStatus: String(row.queue_status || '').toLowerCase() || null,
    };

    try {
      // Evidence first: a crash between the two writes leaves an annotated but
      // still-parked transaction, never a 'complete' without its justification.
      appendResidueEvidence(db, row.queue_row_id, row, evidence);
      setTransactionState(
        db,
        row.queue_row_id,
        'complete',
        rewriteIntegratedCommit ? { integrated_commit_hash: proof.provingCommit } : {},
        {
          projectRoot,
          runGit,
          publicationVerdict: proof.publicationVerdict || null,
        },
      );
      summary.reconciled.push({
        queueRowId: Number(row.queue_row_id),
        project: row.project,
        promptNumber: row.prompt_number ?? null,
        ...evidence,
      });
      log(`[residue-reconciler] q${row.queue_row_id} (${row.project}): parked '${parkedState}' transaction advanced to complete; ${proof.check} proves ${proof.provingCommit.slice(0, 12)} on ${canonicalRef}`);
    } catch (error) {
      // A write that could not land leaves the transaction parked, which is the
      // safe state. Count it and move on.
      summary.skipped += 1;
      countReason('advance-failed');
      log(`[residue-reconciler] q${row.queue_row_id} (${row.project}): advance skipped (non-fatal): ${error?.message || error}`);
    }
  }
  return summary;
}
