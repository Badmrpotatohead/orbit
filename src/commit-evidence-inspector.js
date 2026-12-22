import { execFile } from './managed-child-process.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const HASH_RE = /^[a-f0-9]{7,64}$/i;

function sameText(left, right) {
  const a = String(left ?? '').trim().toLowerCase();
  const b = String(right ?? '').trim().toLowerCase();
  return !!a && !!b && a === b;
}

function parseEvidence(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

async function git(projectRoot, args, { env = {}, timeout = 10_000, maxBuffer = 8 * 1024 * 1024 } = {}) {
  try {
    const result = await execFileAsync('git', args, {
      cwd: projectRoot,
      encoding: 'utf8',
      timeout,
      maxBuffer,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env },
      ...(process.platform === 'win32' && { windowsHide: true }),
    });
    return { ok: true, stdout: String(result.stdout || ''), stderr: String(result.stderr || '') };
  } catch (error) {
    return {
      ok: false,
      stdout: String(error?.stdout || ''),
      stderr: String(error?.stderr || error?.message || ''),
      code: error?.code ?? null,
    };
  }
}

function exactOwnershipProof({ ownershipRecord, runCommitAssociation, queueRowId, commitHash }) {
  const ownership = ownershipRecord || {};
  const durableOwnership = Number(ownership.is_task_commit) === 1
    && Number(ownership.queue_row_id) === Number(queueRowId)
    && sameText(ownership.commit_hash, commitHash);
  const association = runCommitAssociation || {};
  const persistedAssociation = association.persisted === true
    && Number(association.queueRowId ?? association.queue_row_id) === Number(queueRowId)
    && sameText(association.commitHash ?? association.commit_hash, commitHash);
  return { proven: durableOwnership || persistedAssociation, durableOwnership, persistedAssociation };
}

function sourceNodeProof({ identity, ownershipRecord, runCommitAssociation, reconciliationRecord, localNode }) {
  const expected = String(identity?.sourceNode || '').trim();
  if (!expected) return { proven: false, kind: 'missing-source-node' };
  if (sameText(expected, localNode)) return { proven: true, kind: 'exact-local-node-match' };
  if (sameText(expected, ownershipRecord?.source_node ?? ownershipRecord?.sourceNode)) {
    return { proven: true, kind: 'durable-ownership-node-match' };
  }
  const ownershipEvidence = parseEvidence(ownershipRecord?.evidence_json ?? ownershipRecord?.evidenceJson);
  if (sameText(expected, ownershipEvidence.sourceNode)) {
    return { proven: true, kind: 'durable-ownership-node-match' };
  }
  if (runCommitAssociation?.persisted === true
      && Number(runCommitAssociation.queueRowId ?? runCommitAssociation.queue_row_id) === Number(identity?.queueRowId)
      && sameText(expected, runCommitAssociation?.sourceNode ?? runCommitAssociation?.source_node)) {
    return { proven: true, kind: 'persisted-run-node-match' };
  }
  const reconciled = reconciliationRecord?.persisted === true
    && Number(reconciliationRecord.queueRowId ?? reconciliationRecord.queue_row_id) === Number(identity?.queueRowId)
    && sameText(reconciliationRecord.sourceNode ?? reconciliationRecord.source_node, expected);
  return { proven: reconciled, kind: reconciled ? 'persisted-reconciliation' : 'source-node-unproven' };
}

/**
 * Inspect one commit against a committed canonical tree. An alternate temporary
 * index is populated from canonicalRef, so neither the shared nor isolated
 * working tree participates in patch-survival proof.
 *
 * Reverse-applicable means the owned patch is still present. Forward-applicable
 * means it is absent/reverted. If neither direction applies, later overlapping
 * edits make survival ambiguous and the caller must not ship.
 */
export async function inspectCanonicalCommitEvidence({
  projectRoot,
  commitHash,
  canonicalRef,
  queueRowId,
  identity,
  ownershipRecord = null,
  runCommitAssociation = null,
  reconciliationRecord = null,
  localNode = null,
} = {}) {
  const hash = String(commitHash || '').trim().toLowerCase();
  const ref = String(canonicalRef || '').trim();
  const baseResult = {
    commitExists: false,
    reachableFromCanonicalRef: false,
    ownedPatchMatches: false,
    ownedPatchPresentOnCanonicalRef: false,
    patchState: 'unknown',
    attribution: {
      durableQueueRowAttribution: false,
      sourceNodeReconciled: false,
      ownedPatchMatches: false,
    },
  };
  if (!projectRoot || !ref || !HASH_RE.test(hash)) {
    return { ...baseResult, reason: !ref ? 'MISSING_CANONICAL_IDENTITY' : 'INVALID_COMMIT_IDENTITY' };
  }

  const exists = await git(projectRoot, ['cat-file', '-e', `${hash}^{commit}`]);
  if (!exists.ok) return { ...baseResult, reason: 'COMMIT_NOT_FOUND' };
  const reachable = await git(projectRoot, ['merge-base', '--is-ancestor', hash, ref]);
  const committedAtResult = await git(projectRoot, ['show', '-s', '--format=%cI', hash]);
  const filesResult = await git(projectRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', hash, '--', '.', ':(exclude).orbit/runs/**']);
  const patchResult = await git(projectRoot, ['diff', '--binary', `${hash}^`, hash]);
  const ownership = exactOwnershipProof({ ownershipRecord, runCommitAssociation, queueRowId, commitHash: hash });
  const source = sourceNodeProof({ identity, ownershipRecord, runCommitAssociation, reconciliationRecord, localNode });

  let patchState = 'ambiguous';
  let reverseCheck = null;
  let forwardCheck = null;
  let tempRoot = null;
  if (patchResult.ok && patchResult.stdout.length > 0) {
    try {
      tempRoot = await mkdtemp(join(tmpdir(), 'orbit-commit-evidence-'));
      const indexPath = join(tempRoot, 'index');
      const patchPath = join(tempRoot, 'owned.patch');
      await writeFile(patchPath, patchResult.stdout, 'utf8');
      const env = { GIT_INDEX_FILE: indexPath };
      const readTree = await git(projectRoot, ['read-tree', ref], { env });
      if (readTree.ok) {
        reverseCheck = await git(projectRoot, ['apply', '--cached', '--reverse', '--check', '--whitespace=nowarn', patchPath], { env });
        if (reverseCheck.ok) {
          patchState = 'present';
        } else {
          forwardCheck = await git(projectRoot, ['apply', '--cached', '--check', '--whitespace=nowarn', patchPath], { env });
          patchState = forwardCheck.ok ? 'reverted' : 'ambiguous';
        }
      }
    } finally {
      if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
    }
  }

  const patchOwnedAndPresent = ownership.proven && patchState === 'present';
  return {
    commitExists: true,
    committedAt: committedAtResult.ok ? committedAtResult.stdout.trim() || null : null,
    files: filesResult.ok ? filesResult.stdout.split(/\r?\n/).map(value => value.trim()).filter(Boolean) : [],
    reachableFromCanonicalRef: reachable.ok,
    ownedPatchMatches: patchOwnedAndPresent,
    ownedPatchPresentOnCanonicalRef: patchState === 'present',
    reverted: patchState === 'reverted',
    patchState,
    ownershipProof: ownership,
    sourceNodeProof: source,
    attribution: {
      durableQueueRowAttribution: ownership.proven,
      sourceNodeReconciled: source.proven,
      ownedPatchMatches: patchOwnedAndPresent,
    },
    diagnostics: {
      reverseApplicable: reverseCheck?.ok === true,
      forwardApplicable: forwardCheck?.ok === true,
    },
  };
}
