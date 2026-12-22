// Commit-time prompt-number ownership checks.  This intentionally lives outside
// the hook wrapper so tests and other publishers share the exact policy.
import { isCoordinatorChildRow } from './coordinator-child-identity.js';
import { COORDINATOR_SUBTASK_PUSH_REFUSAL } from './coordinator-push-gate.js';
import { historicalPromptCommitCorrection } from './prompt-number-correction-ledger.js';

export const PUSH_PROMPT_TAG_RE = /^\s*\[[^\]]+\]\s+Prompt\s+#(\d+[a-z]*)(?![a-z\d])/i;

const LIVE_STATUSES = new Set([
  'pending', 'pending_approval', 'pending_review', 'waiting', 'launching',
  'running', 'queued', 'approved', 'integrating', 'retrying',
]);

export function promptTagFromPushSubject(subject) {
  return String(subject || '').match(PUSH_PROMPT_TAG_RE)?.[1]?.toLowerCase() || null;
}

export function isLivePromptRow(row) {
  return LIVE_STATUSES.has(String(row?.status || '').trim().toLowerCase());
}

function labelOf(assignment) {
  // An explicit label wins: a suffixed allocation keeps its integer number and
  // is recognised by the label the commit tag actually carries (#6803a).
  const label = explicitLabelOf(assignment);
  if (label) return label.toLowerCase().replace(/^#/, '');
  const value = assignment?.canonical_number ?? assignment?.canonicalNumber
    ?? assignment?.assigned_number ?? assignment?.assignedNumber;
  return String(value ?? '').trim().toLowerCase().replace(/^#/, '');
}

function explicitLabelOf(assignment) {
  return String(assignment?.number_label ?? assignment?.numberLabel ?? '').trim();
}

function boundCommitHashOf(assignment) {
  return String(assignment?.bound_commit_hash ?? assignment?.boundCommitHash ?? '').trim().toLowerCase();
}

function numericAllocationOf(assignment) {
  const value = assignment?.canonical_number ?? assignment?.canonicalNumber
    ?? assignment?.assigned_number ?? assignment?.assignedNumber;
  const allocation = String(value ?? '').trim().toLowerCase().replace(/^#/, '');
  return /^\d+$/.test(allocation) ? allocation : '';
}

function projectOf(assignment) {
  return String(assignment?.project || '').trim().toLowerCase();
}

function isBoundCollisionSuffixFor(assignment, number, baseAssignments) {
  const bareNumber = String(number || '').trim().toLowerCase().replace(/^#/, '');
  const explicitLabel = explicitLabelOf(assignment).toLowerCase().replace(/^#/, '');
  const queueRowId = assignment?.queue_row_id ?? assignment?.queueRowId;
  const project = projectOf(assignment);
  if (!/^\d+$/.test(bareNumber)
      || numericAllocationOf(assignment) !== bareNumber
      || explicitLabel.match(/^(\d+)[a-z]+$/)?.[1] !== bareNumber
      || String(assignment?.state || '').toLowerCase() === 'orphaned'
      || !isOutOfBand(assignment)
      || (queueRowId !== null && queueRowId !== undefined)
      || !boundCommitHashOf(assignment)
      || !project) return false;
  return (baseAssignments || []).some(base => projectOf(base) === project
    && numericAllocationOf(base) === bareNumber
    && String(base?.state || '').toLowerCase() !== 'orphaned');
}

function commitHashOf(commit) {
  return String(commit?.hash ?? commit?.commitHash ?? '').trim().toLowerCase();
}

function isCrossNodeOrphan(assignment) {
  return String(assignment?.state || '').trim().toLowerCase() === 'orphaned'
    && /no queue row carrying this assignment id/i.test(
      String(assignment?.orphan_reason ?? assignment?.orphanReason ?? ''),
    );
}

function isOutOfBand(assignment) {
  return String(assignment?.source_node_id ?? assignment?.sourceNodeId ?? '').trim().toLowerCase() === 'out-of-band'
    || String(assignment?.request_key ?? assignment?.requestKey ?? '').startsWith('out-of-band:');
}

function branchMatches(row, branch) {
  const wanted = String(branch || '').trim();
  if (!wanted) return false;
  const metadata = typeof row?.metadata === 'string'
    ? (() => { try { return JSON.parse(row.metadata) || {}; } catch { return {}; } })()
    : (row?.metadata || {});
  const identity = metadata.canonicalRunIdentity || metadata.canonical_run_identity || {};
  const attribution = metadata.commitAttributionRecord || metadata.commit_attribution_record || {};
  return [row?.run_branch, row?.runBranch, identity.runBranch, identity.run_branch, metadata.runBranch, metadata.run_branch]
    .concat([attribution.runBranch, attribution.run_branch])
    .some(candidate => String(candidate || '').trim() === wanted);
}

/** Return policy failures for only the newly-pushed tagged commits. */
export class UnknownRemoteRevisionError extends Error {
  constructor(remoteSha, detail = '') {
    super(`unknown revision, fetch required: ${remoteSha} is not present locally${detail ? ` (${detail})` : ''}`);
    this.name = 'UnknownRemoteRevisionError';
    this.code = 'UNKNOWN_REMOTE_REVISION';
    this.remoteSha = remoteSha;
  }
}

function isUnknownRevisionError(error) {
  const text = `${error?.stderr || ''}\n${error?.message || ''}`;
  return error?.status === 128
    || /bad object|unknown revision|invalid object name|needed a single revision|not a valid object name/i.test(text);
}

function objectExists(sha, gitExec) {
  try {
    gitExec(['cat-file', '-e', `${sha}^{commit}`]);
    return true;
  } catch (error) {
    if (isUnknownRevisionError(error)) return false;
    throw error;
  }
}

function remoteNameFromRef(remoteRef) {
  const value = String(remoteRef || '').trim();
  if (value.startsWith('refs/remotes/')) {
    const rest = value.slice('refs/remotes/'.length);
    return rest.split('/')[0] || 'origin';
  }
  return 'origin';
}

/**
 * Enumerate newly-pushed commits from a pre-push refs list.
 * A remote sha this clone does not have is "unknown revision, fetch required",
 * never a prompt-number ledger violation.
 */
export function listPushedCommits(refs, { gitExec, fetchRemote = null } = {}) {
  if (typeof gitExec !== 'function') throw new TypeError('gitExec is required');
  const hashes = new Set();
  for (const line of refs || []) {
    const parts = String(line || '').trim().split(/\s+/);
    const localSha = parts[1];
    const remoteRef = parts[2];
    const remoteSha = parts[3];
    if (!localSha || /^0+$/.test(localSha)) continue;
    let revListArgs;
    if (remoteSha && !/^0+$/.test(remoteSha)) {
      if (!objectExists(remoteSha, gitExec)) {
        const remote = remoteNameFromRef(remoteRef);
        let fetched = false;
        if (typeof fetchRemote === 'function') {
          fetched = fetchRemote(remote, remoteSha) === true;
        } else {
          try {
            gitExec(['fetch', '--quiet', remote, remoteSha]);
            fetched = true;
          } catch {
            fetched = false;
          }
        }
        if (!fetched || !objectExists(remoteSha, gitExec)) {
          throw new UnknownRemoteRevisionError(remoteSha);
        }
      }
      revListArgs = ['rev-list', `${remoteSha}..${localSha}`, '--not', '--remotes=origin'];
    } else {
      const remote = remoteNameFromRef(remoteRef);
      // A new remote branch still shares history with existing remote refs.
      // Validate only objects that are actually new to that remote; an orphan
      // history remains included because none of its commits are reachable.
      revListArgs = ['rev-list', localSha, '--not', `--remotes=${remote}`];
    }
    let listed;
    try {
      listed = gitExec(revListArgs);
    } catch (error) {
      if (isUnknownRevisionError(error)) {
        throw new UnknownRemoteRevisionError(remoteSha || localSha, String(error?.stderr || error?.message || '').trim());
      }
      throw error;
    }
    for (const hash of String(listed || '').split(/\r?\n/).filter(Boolean)) hashes.add(hash);
  }
  return [...hashes].map(hash => ({ hash, subject: gitExec(['show', '-s', '--format=%s', hash]) }));
}

export function boundCommitPairsForPromptNumberPush({ commits = [], assignments = [] } = {}) {
  const pairs = [];
  for (const commit of commits || []) {
    const number = promptTagFromPushSubject(typeof commit === 'string' ? commit : commit?.subject);
    const commitHash = commitHashOf(commit);
    if (!number || !commitHash) continue;
    const baseAssignments = (assignments || []).filter(assignment => labelOf(assignment) === number);
    for (const assignment of assignments || []) {
      const boundCommitHash = boundCommitHashOf(assignment);
      const matchesTaggedNumber = labelOf(assignment) === number
        || isBoundCollisionSuffixFor(assignment, number, baseAssignments);
      if (matchesTaggedNumber && boundCommitHash && boundCommitHash !== commitHash) {
        pairs.push({ leftCommit: commitHash, rightCommit: boundCommitHash });
      }
    }
  }
  return pairs;
}

// The commit is tagged #N but the binding names another commit. When this
// commit follows the bound one, binding the series tip is a forward move that
// git:claim accepts while the old commit is unpublished; otherwise the work is
// not the bound work and needs its own number.
function boundElsewhereFailure({ assignment, number, subject, commitHash, commitContains }) {
  const project = String(assignment?.project || '<project>').trim() || '<project>';
  const boundCommitHash = boundCommitHashOf(assignment);
  const follows = !!commitHash && commitContains(commitHash, boundCommitHash);
  return {
    kind: follows ? 'bound-to-earlier-commit' : 'bound-to-other-work',
    number,
    subject,
    message: follows
      ? `Prompt #${number} is bound to earlier commit ${boundCommitHash}; this commit follows it. Bind the newest #${number} commit in this push: npm run git:claim -- --project ${project} --number ${number} --bind-commit ${commitHash || '<sha>'}`
      : `Prompt #${number} is explicitly bound to commit ${boundCommitHash}, not this work. Claim a fresh number for it: npm run git:claim -- --project ${project}`,
  };
}

export function validatePromptNumberPush({
  commits = [],
  assignments = [],
  promptRows = [],
  branch = '',
  patchEquivalent = () => false,
  // (descendant, ancestor) => true when ancestor is reachable from descendant.
  commitContains = () => false,
  correctionLedgers = [],
} = {}) {
  const rowsById = new Map((promptRows || []).map(row => [Number(row.id), row]));
  const failures = [];
  for (const commit of commits || []) {
    const subject = typeof commit === 'string' ? commit : commit?.subject;
    const number = promptTagFromPushSubject(subject);
    if (!number) continue; // ordinary commits are deliberately untouched.
    const commitHash = commitHashOf(commit);
    // Renumbered, settled historical work keeps its original Git subject.
    // Resolve only exact recorded commits; never mint the retired number again.
    const corrected = correctionLedgers.flatMap(ledger => {
      const correction = historicalPromptCommitCorrection({ hash: commitHash, number }, ledger);
      if (!correction || !ledger.project) return [];
      return assignments.filter(assignment =>
        projectOf(assignment) === String(ledger.project).toLowerCase()
        && assignment.assignment_id === correction.identity.assignmentUuids[0]
        && labelOf(assignment) === correction.to
        && String(assignment.state).toLowerCase() !== 'orphaned');
    });
    if (corrected.length === 1) {
      const assignment = corrected[0];
      const row = rowsById.get(Number(assignment.queue_row_id ?? assignment.queueRowId));
      const bound = boundCommitHashOf(assignment);
      if (row && ['completed', 'failed', 'cancelled'].includes(row.status)
        && String(row.prompt_number) === labelOf(assignment)
        && (!bound || bound === commitHash || patchEquivalent(commitHash, bound))) continue;
    }
    const numberedAssignments = (assignments || []).filter(assignment => labelOf(assignment) === number);
    const collisionBindings = (assignments || []).filter(
      assignment => isBoundCollisionSuffixFor(assignment, number, numberedAssignments),
    );
    const collisionBinding = collisionBindings.find((assignment) => {
      const boundCommitHash = boundCommitHashOf(assignment);
      return boundCommitHash && commitHash
        && (boundCommitHash === commitHash || patchEquivalent(commitHash, boundCommitHash));
    });
    if (collisionBinding) continue;
    if (collisionBindings.length) {
      const authoritativeBinding = collisionBindings[0];
      failures.push({
        kind: 'bound-to-collision-lineage',
        number,
        subject,
        message: `Prompt #${number} collision label #${labelOf(authoritativeBinding)} is explicitly bound to commit ${boundCommitHashOf(authoritativeBinding)}, not this work.`,
      });
      continue;
    }
    // A bound commit authorizes itself, a patch-equivalent rewrite, and the
    // earlier commits of the same series it contains: a direct session binds
    // its tip, and every task commit carries #N (#8542).
    const boundAuthorizes = (assignment) => {
      const boundCommitHash = boundCommitHashOf(assignment);
      return !!boundCommitHash && !!commitHash
        && (boundCommitHash === commitHash
          || patchEquivalent(commitHash, boundCommitHash)
          || commitContains(boundCommitHash, commitHash));
    };
    let candidates = numberedAssignments.filter(
      assignment => String(assignment?.state || '').toLowerCase() !== 'orphaned'
        // #8529/#8542: older startup recovery incorrectly orphaned explicit
        // direct bindings. Honor only commits the binding itself authorizes;
        // released/null-canonical history still cannot authorize other work.
        || assignment.canonical_number != null && boundAuthorizes(assignment),
    );
    if (!candidates.length) {
      const suffixed = number.match(/^(\d+)[a-z]+$/);
      if (suffixed) {
        candidates = (assignments || []).filter((assignment) => {
          if (labelOf(assignment) !== suffixed[1]
              || String(assignment?.state || '').toLowerCase() === 'orphaned') return false;
          const row = rowsById.get(Number(assignment.queue_row_id ?? assignment.queueRowId));
          return String(row?.prompt_number ?? row?.promptNumber ?? '').trim().toLowerCase() === number;
        });
      }
    }
    if (!candidates.length) {
      // A bound orphan whose binding does not cover this commit: telling the
      // operator to bind this commit would only meet git:claim's rebind
      // refusal (#8537 deadlock). Name the one move that can succeed.
      const boundOrphan = numberedAssignments.find(assignment => assignment.canonical_number != null
        && String(assignment?.state || '').toLowerCase() === 'orphaned'
        && boundCommitHashOf(assignment));
      if (boundOrphan) {
        failures.push(boundElsewhereFailure({ assignment: boundOrphan, number, subject, commitHash, commitContains }));
        continue;
      }
      const orphaned = numberedAssignments.find(isCrossNodeOrphan)
        || numberedAssignments.find(assignment => String(assignment?.state || '').toLowerCase() === 'orphaned');
      if (orphaned) {
        const project = String(orphaned?.project || '<project>').trim() || '<project>';
        const hash = commitHashOf(commit) || '<sha>';
        failures.push({
          kind: 'orphaned-unbound',
          number,
          subject,
          message: `Prompt #${number} has an orphaned ledger allocation with no visible queue row. Explicitly bind this commit: npm run git:claim -- --project ${project} --number ${number} --bind-commit ${hash}`,
        });
        continue;
      }
      failures.push({ kind: 'unminted', number, subject, message: `Prompt #${number} has no ledger allocation. Run: npm run git:claim -- --project <project>.` });
      continue;
    }
    const assignment = candidates[0];
    const row = rowsById.get(Number(assignment.queue_row_id ?? assignment.queueRowId));
    if (row && isCoordinatorChildRow(row)) {
      failures.push({
        kind: 'coordinator-subtask-push-refused',
        number,
        subject,
        queueRowId: row.id ?? null,
        message: COORDINATOR_SUBTASK_PUSH_REFUSAL,
      });
      continue;
    }
    const boundCommitHash = boundCommitHashOf(assignment);
    if (boundAuthorizes(assignment)) continue;
    if (isOutOfBand(assignment)) continue;
    if (row && !isLivePromptRow(row)) continue; // a terminal queue allocation is durable work evidence.
    if (row && branchMatches(row, branch)) continue;
    if (boundCommitHash && !row) {
      failures.push(boundElsewhereFailure({ assignment, number, subject, commitHash, commitContains }));
      continue;
    }
    const rowName = row ? `q${row.id} (${row.status})` : `ledger assignment ${assignment.assignment_id || assignment.assignmentId || 'unknown'} (unbound)`;
    failures.push({
      kind: row && isLivePromptRow(row) ? 'allocated-to-live-row' : 'unbound',
      number,
      subject,
      queueRowId: row?.id ?? null,
      message: boundCommitHash
        ? `Prompt #${number} is explicitly bound to commit ${boundCommitHash}, not this work.`
        : `Prompt #${number} is allocated to ${rowName}, not this work. Bind legitimate history explicitly: npm run git:claim -- --project <project> --number ${number} --bind-commit <sha>.`,
    });
  }
  return failures;
}
