import { AUTHORITATIVE_PUBLICATION_VERDICTS } from './authoritative-publication-resolver.js';

const FULL_COMMIT_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const HEALABLE_VERDICTS = new Set(['failed', 'partial', 'evidence_incomplete']);
const SETTLED_TRANSACTION_STATES = new Set(['pushed', 'complete']);

function normalized(value) {
  return String(value || '').trim().toLowerCase();
}

export function authoritativeRemoteAncestryProof(publicationVerdict, candidateCommit = null) {
  const commit = normalized(candidateCommit);
  const verdictCommit = normalized(publicationVerdict?.candidateCommit);
  const evidence = publicationVerdict?.evidence || {};
  const canonicalTip = normalized(evidence.remoteCanonicalOid);
  const canonicalRef = evidence.remoteTrackingRef || evidence.remoteRef || null;
  const proven = publicationVerdict?.verdict === AUTHORITATIVE_PUBLICATION_VERDICTS.SHIPPED
    && publicationVerdict?.confirmed === true
    && evidence.authority === 'remote-canonical'
    && evidence?.ancestryResult?.authoritative?.outcome === 'ancestor'
    && FULL_COMMIT_RE.test(verdictCommit)
    && FULL_COMMIT_RE.test(canonicalTip)
    && (!commit || verdictCommit === commit);
  return {
    proven,
    commit: proven ? verdictCommit : null,
    canonicalTip: proven ? canonicalTip : null,
    canonicalRef: proven ? canonicalRef : null,
  };
}

export function listPublicationVerdictBackfillRows(db, { limit = 200, projectFilter = null } = {}) {
  const boundedLimit = Math.min(500, Math.max(1, Number(limit) || 200));
  try {
    return db.prepare(`
      SELECT p.*, tx.state AS integration_transaction_state,
             tx.canonical_ref AS integration_canonical_ref,
             tx.integrated_commit_hash AS transaction_integrated_commit_hash,
             tx.publication_evidence AS transaction_publication_evidence
        FROM prompts p
        JOIN run_integration_transactions tx ON tx.queue_row_id = p.id
       WHERE p.verdict IN ('failed', 'partial', 'evidence_incomplete')
         AND p.integration_push_state = 'pushed'
         AND p.push_confirmed_at IS NOT NULL
         AND p.integrated_commit_hash IS NOT NULL
         AND tx.state IN ('pushed', 'complete')
         AND LOWER(tx.integrated_commit_hash) = LOWER(p.integrated_commit_hash)
         AND (
           (json_valid(tx.publication_evidence) = 1
             AND LOWER(json_extract(tx.publication_evidence, '$.evidence.ancestryResult.authoritative.outcome')) = 'ancestor'
             AND LOWER(json_extract(tx.publication_evidence, '$.candidateCommit')) = LOWER(p.integrated_commit_hash))
           OR EXISTS (
             SELECT 1 FROM stranded_publication_recovery_log recovery
              WHERE recovery.queue_row_id = p.id
                AND recovery.outcome = 'healed'
                AND recovery.category IN ('integration-publication-confirmed', 'integration-publication-pushed-by-recovery', 'terminal-verdict-rederived')
                AND json_valid(recovery.evidence_json) = 1
                AND LOWER(json_extract(recovery.evidence_json, '$.commit')) = LOWER(p.integrated_commit_hash)
           )
         )
         ${projectFilter ? 'AND p.project = ?' : ''}
       ORDER BY p.id DESC
       LIMIT ?
    `).all(...(projectFilter ? [projectFilter, boundedLimit] : [boundedLimit]));
  } catch {
    // Older databases may not have integration transactions yet. They have no
    // transaction-bound proof and therefore are deliberately ineligible.
    return [];
  }
}

export async function rederiveAncestryConfirmedPublicationVerdict({
  db,
  row,
  publicationVerdict,
  projectRoot,
  setVerdict,
  now = Date.now,
} = {}) {
  if (!db?.prepare || !row || typeof setVerdict !== 'function') {
    return { changed: false, skipped: 'missing-required-input' };
  }
  const current = db.prepare('SELECT * FROM prompts WHERE id = ?').get(Number(row.id)) || null;
  if (!current) return { changed: false, skipped: 'row-missing' };
  const currentVerdict = normalized(current.verdict || current.status);
  if (!HEALABLE_VERDICTS.has(currentVerdict)) return { changed: false, skipped: 'verdict-not-healable' };
  if (normalized(current.integration_push_state) !== 'pushed' || !current.push_confirmed_at) {
    return { changed: false, skipped: 'publication-transaction-unsettled' };
  }

  const transaction = db.prepare(`
    SELECT state, canonical_ref, integrated_commit_hash
      FROM run_integration_transactions
     WHERE queue_row_id = ?
  `).get(Number(current.id)) || null;
  const commit = normalized(current.integrated_commit_hash);
  if (!transaction
      || !SETTLED_TRANSACTION_STATES.has(normalized(transaction.state))
      || normalized(transaction.integrated_commit_hash) !== commit) {
    return { changed: false, skipped: 'publication-transaction-unsettled' };
  }

  const proof = authoritativeRemoteAncestryProof(publicationVerdict, commit);
  if (!proof.proven) return { changed: false, skipped: 'remote-ancestry-unproven' };
  const observedAt = new Date(now()).toISOString();
  const canonicalRef = proof.canonicalRef || transaction.canonical_ref;
  const evidence = {
    writer: 'authoritative-publication-verdict-heal',
    commit: proof.commit,
    publicationVerdict,
    gitTruthVerification: {
      projectRoot,
      canonicalRef,
      attribution: {
        proven: true,
        queueRowId: Number(current.id),
        promptNumber: current.authoritative_prompt_number || current.prompt_number || null,
      },
      fullHashReachability: { hash: proof.commit, reachable: true },
      canonicalTip: proof.canonicalTip,
      candidateSource: 'authoritative-publication-resolver',
      verifiedAt: observedAt,
    },
  };
  const result = await setVerdict(current.id, 'shipped', {
    source: 'git_truth_reconciler',
    evidence,
    terminalReason: {
      state: 'SHIPPED',
      headline: `Shipped · ${proof.commit.slice(0, 8)}`,
      evidence: {
        source: 'authoritative-publication-verdict-heal',
        integratedCommit: proof.commit,
        canonicalRef,
        remoteAncestryConfirmed: true,
        publicationVerdict,
      },
    },
    correctionReason: 'canonical_git_contradiction',
    correction: {
      key: `${current.id}:publication-ancestry:${proof.commit}:${proof.canonicalTip}`,
      oldVerdict: currentVerdict,
      newVerdict: 'shipped',
      expectedPreviousVerdict: currentVerdict,
      message: `Authoritative remote ancestry proved integrated commit ${proof.commit} is published.`,
      event: {
        project: current.project || null,
        previousState: currentVerdict,
        correctedState: 'shipped',
        candidateHash: proof.commit,
        candidateSource: 'authoritative-publication-resolver',
        canonicalRef,
        canonicalTip: proof.canonicalTip,
        correctedAt: observedAt,
        reconcilerVersion: 'publication-ancestry-v1',
      },
    },
    now: observedAt,
  });
  return {
    changed: result?.applied === true || result?.changed === true,
    skipped: result?.applied === true || result?.changed === true ? null : (result?.reason || 'verdict-writer-declined'),
    result,
  };
}
