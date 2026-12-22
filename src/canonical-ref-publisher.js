import { resolve } from 'node:path';
import { evaluateOperatorMessage } from './operator-message-contract.js';
import {
  authorizePublicationMutation,
  completePublicationMutation,
  writerGatePermitsMutation,
} from './publication-writer-gate.js';

const COMMIT_RE = /^[a-f0-9]{7,64}$/i;

function isThenable(value) {
  return value != null && typeof value.then === 'function';
}

/**
 * #7191 - dual-mode driver for the publication sequence below.
 *
 * The publication logic is written ONCE, as a generator that yields each Git
 * result. Driven with a synchronous `runGit` every step settles immediately
 * and this returns the value synchronously, so worker-side and CLI callers
 * (run-branch-reconciler.js, chain-integration.js, commit-held-retry.js) keep
 * their exact shape. Driven with an asynchronous `runGit` -- the server
 * thread's `defaultRunGitAsync`, which executes in the Git executor worker --
 * this returns a Promise. Same statements, same order, one implementation, so
 * the expected-old-value CAS and the before/after overlay fence cannot drift
 * between the two.
 */
function driveNext(iterator, input) {
  const { value, done } = iterator.next(input);
  if (done) return value;
  if (!isThenable(value)) return driveNext(iterator, value);
  return value.then(
    resolved => driveNext(iterator, resolved),
    error => driveThrow(iterator, error),
  );
}

function driveThrow(iterator, error) {
  const { value, done } = iterator.throw(error);
  if (done) return value;
  if (!isThenable(value)) return driveNext(iterator, value);
  return value.then(
    resolved => driveNext(iterator, resolved),
    next => driveThrow(iterator, next),
  );
}

function failed(message, { code = 'CANONICAL_PUBLISH_FAILED', status = 1, ...extra } = {}) {
  return { ok: false, status, stdout: '', stderr: message, code, ...extra };
}

function normalizeRef(value) {
  const ref = String(value || '').trim();
  if (!ref) return null;
  return ref.startsWith('refs/heads/') ? ref : `refs/heads/${ref}`;
}

function parseWorktrees(value) {
  const records = [];
  let record = null;
  for (const line of String(value || '').split(/\r?\n/)) {
    if (line.startsWith('worktree ')) {
      if (record) records.push(record);
      record = { path: line.slice('worktree '.length), branch: null };
    } else if (record && line.startsWith('branch ')) {
      record.branch = line.slice('branch '.length);
    } else if (!line && record) {
      records.push(record);
      record = null;
    }
  }
  if (record) records.push(record);
  return records;
}

function statusSnapshot(runGit, cwd) {
  return runGit(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all'], {
    timeout: 30_000,
    trimOutput: false,
    retainFullOutput: true,
    env: { GIT_OPTIONAL_LOCKS: '0' },
  });
}

function statusEntries(value) {
  return String(value || '').split('\0').filter(Boolean).sort();
}

function untrackedPaths(entries) {
  return entries
    .filter((entry) => entry.startsWith('?? '))
    .map((entry) => entry.slice(3));
}

function blockingPathsFromGitFailure(result) {
  if (Array.isArray(result?.blockingPaths)) return result.blockingPaths;
  const output = `${result?.stderr || ''}\n${result?.stdout || ''}`;
  if (!/untracked working tree files.*overwritten/i.test(output)) return [];
  const marker = output.match(/would be overwritten by merge:\s*([\s\S]*?)(?:\n(?:Please move|Aborting)|$)/i);
  return marker
    ? marker[1].split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
    : [];
}

function* reconcileUntrackedIncomingFiles({ runGit, checkout, expected, next, timeout }) {
  const added = yield runGit(checkout, ['diff-tree', '--no-commit-id', '--name-only', '--diff-filter=A', '-r', '-z', expected, next], {
    timeout,
    trimOutput: false,
    retainFullOutput: true,
  });
  if (!added?.ok) return failed('[canonical-overlay-guard] could not inspect incoming paths before publication', {
    code: 'CANONICAL_INCOMING_PATHS_UNREADABLE',
  });

  const incomingPaths = new Set(String(added.stdout || '').split('\0').filter(Boolean));
  if (incomingPaths.size === 0) return { ok: true, reconciledPaths: [] };
  const status = yield statusSnapshot(runGit, checkout);
  if (!status?.ok) return failed('[canonical-overlay-guard] canonical status was unreadable before publication', {
    code: 'CANONICAL_STATUS_UNREADABLE',
  });
  const candidates = untrackedPaths(statusEntries(status.stdout)).filter((path) => incomingPaths.has(path));
  if (candidates.length === 0) return { ok: true, reconciledPaths: [] };

  const identical = [];
  const blockingPaths = [];
  for (const path of candidates) {
    const working = yield runGit(checkout, ['hash-object', '--', path], { timeout: 10_000 });
    const incoming = yield runGit(checkout, ['rev-parse', '--verify', `${next}:${path}`], { timeout: 10_000 });
    if (!working?.ok || !incoming?.ok || String(working.stdout || '').trim() !== String(incoming.stdout || '').trim()) {
      blockingPaths.push(path);
    } else {
      identical.push(path);
    }
  }
  if (blockingPaths.length > 0) {
    return failed(`[canonical-overlay-guard] refusing to overwrite untracked user files: ${blockingPaths.join(', ')}`, {
      code: 'CANONICAL_UNTRACKED_PATH_CONFLICT',
      blockingPaths,
    });
  }

  for (const path of identical) {
    // Re-hash immediately before removal so a concurrently edited user file is
    // treated as a conflict instead of being discarded.
    const working = yield runGit(checkout, ['hash-object', '--', path], { timeout: 10_000 });
    const incoming = yield runGit(checkout, ['rev-parse', '--verify', `${next}:${path}`], { timeout: 10_000 });
    if (!working?.ok || !incoming?.ok || String(working.stdout || '').trim() !== String(incoming.stdout || '').trim()) {
      return failed(`[canonical-overlay-guard] refusing to overwrite untracked user files: ${path}`, {
        code: 'CANONICAL_UNTRACKED_PATH_CONFLICT',
        blockingPaths: [path],
      });
    }
    const removed = yield runGit(checkout, ['clean', '-f', '--', path], { timeout: 10_000 });
    if (!removed?.ok) return failed(`[canonical-overlay-guard] could not remove an identical untracked file before publication: ${path}`, {
      code: 'CANONICAL_UNTRACKED_PATH_RECONCILIATION_FAILED',
      blockingPaths: [path],
    });
  }
  return { ok: true, reconciledPaths: identical };
}

function isGitWriterContention(result) {
  return /(?:cannot|could not|unable to) (?:create|lock).*\.lock|another git process|index\.lock|cannot lock ref|expected .* but found|is at .* but expected/i
    .test(`${result?.stderr || ''} ${result?.stdout || ''}`);
}

function* classifyGitPublicationFailure(result, {
  runGit, root, ref, owner, expected, canonicalCheckout = null, publicationMode,
}) {
  const blockingPaths = blockingPathsFromGitFailure(result);
  if (blockingPaths.length > 0 || result?.code === 'CANONICAL_UNTRACKED_PATH_CONFLICT') {
    return {
      ...result,
      code: 'CANONICAL_UNTRACKED_PATH_CONFLICT',
      blockingPaths: blockingPaths.length > 0 ? blockingPaths : (result.blockingPaths || []),
      caller: owner,
      canonicalRef: ref,
      canonicalCheckout,
      publicationMode,
    };
  }
  if (!isGitWriterContention(result)) {
    return {
      ...result,
      caller: owner,
      canonicalRef: ref,
      canonicalCheckout,
      publicationMode,
    };
  }
  const observed = yield runGit(root, ['rev-parse', '--verify', `${ref}^{commit}`], { timeout: 10_000 });
  return {
    ...result,
    code: 'CANONICAL_PUBLISH_CONTENTION',
    caller: owner,
    canonicalRef: ref,
    expectedOldCommit: expected,
    currentTip: String(observed?.stdout || '').trim().toLowerCase(),
    competingWriter: 'git-lock-owner',
    canonicalCheckout,
    publicationMode,
  };
}

/**
 * Publish a prepared commit without leaving a checked-out canonical branch's
 * index and files at the old tip. Ref-only publication is safe only when the
 * canonical ref is not checked out anywhere. When it is checked out, Git's
 * fast-forward merge updates the ref, index, and worktree as one operation and
 * refuses overlapping operator dirt.
 *
 * The before/after status fence is the backstop for future lifecycle writers:
 * a publisher that creates any new uncommitted canonical state fails loudly
 * and identifies its calling subsystem.
 *
 * Written as a generator so one implementation serves both an injected
 * synchronous `runGit` and the worker-backed asynchronous one; see driveNext.
 */
function* publishCanonicalCommitAfterGateSteps({
  projectRoot,
  canonicalRef,
  newCommit,
  expectedOldCommit,
  caller,
  runGit,
  timeout = 30_000,
} = {}) {
  const rootInput = String(projectRoot || '').trim();
  const root = rootInput ? resolve(rootInput) : null;
  const ref = normalizeRef(canonicalRef);
  const next = String(newCommit || '').trim().toLowerCase();
  const expected = String(expectedOldCommit || '').trim().toLowerCase();
  const owner = String(caller || '').trim();
  if (!root || !ref || !COMMIT_RE.test(next) || !COMMIT_RE.test(expected) || !owner || typeof runGit !== 'function') {
    return failed(`[canonical-overlay-guard] ${owner || 'unknown-caller'}: incomplete canonical publication identity`, {
      code: 'CANONICAL_PUBLISH_IDENTITY_INVALID', caller: owner || 'unknown-caller', canonicalRef: ref,
    });
  }

  const current = yield runGit(root, ['rev-parse', '--verify', `${ref}^{commit}`], { timeout: 10_000 });
  const currentTip = String(current?.stdout || '').trim().toLowerCase();
  if (!current?.ok || currentTip !== expected) {
    return failed(`[canonical-overlay-guard] ${owner}: ${ref} moved before publication (expected ${expected}, found ${currentTip || 'unreadable'})`, {
      code: 'CANONICAL_PUBLISH_CONTENTION', caller: owner, canonicalRef: ref, expectedOldCommit: expected, currentTip,
    });
  }

  const ancestor = yield runGit(root, ['merge-base', '--is-ancestor', expected, next], { timeout: 15_000 });
  if (!ancestor?.ok) {
    return failed(`[canonical-overlay-guard] ${owner}: refusing non-fast-forward canonical publication ${expected} -> ${next}`, {
      code: 'CANONICAL_PUBLISH_NOT_FAST_FORWARD', caller: owner, canonicalRef: ref,
    });
  }

  const listing = yield runGit(root, ['worktree', 'list', '--porcelain'], {
    timeout: 15_000,
    trimOutput: false,
    retainFullOutput: true,
  });
  if (!listing?.ok) {
    return failed(`[canonical-overlay-guard] ${owner}: could not enumerate worktrees before publishing ${ref}`, {
      code: 'CANONICAL_WORKTREE_ENUMERATION_FAILED', caller: owner, canonicalRef: ref,
    });
  }
  const attached = parseWorktrees(listing.stdout).find(record => record.branch === ref);
  if (!attached) {
    const cas = yield runGit(root, ['update-ref', ref, next, expected], { timeout });
    if (!cas?.ok) {
      return yield* classifyGitPublicationFailure(cas, {
        runGit, root, ref, owner, expected,
        publicationMode: 'detached-ref-cas',
      });
    }
    return { ...cas, caller: owner, canonicalRef: ref, publicationMode: 'detached-ref-cas', canonicalCheckout: null };
  }

  const checkout = resolve(attached.path);
  const checkoutHead = yield runGit(checkout, ['rev-parse', '--verify', 'HEAD^{commit}'], { timeout: 10_000 });
  const checkoutTip = String(checkoutHead?.stdout || '').trim().toLowerCase();
  if (!checkoutHead?.ok || checkoutTip !== expected) {
    return failed(`[canonical-overlay-guard] ${owner}: checked-out ${ref} is not at the expected publication tip`, {
      code: 'CANONICAL_CHECKOUT_STALE_BEFORE_PUBLISH', caller: owner, canonicalRef: ref,
      expectedOldCommit: expected, currentTip: checkoutTip, competingWriter: 'canonical-checkout',
      checkoutTip, canonicalCheckout: checkout,
    });
  }

  const untrackedReconciliation = yield* reconcileUntrackedIncomingFiles({
    runGit, checkout, expected, next, timeout,
  });
  if (!untrackedReconciliation.ok) {
    return yield* classifyGitPublicationFailure(untrackedReconciliation, {
      runGit, root, ref, owner, expected, canonicalCheckout: checkout,
      publicationMode: 'checked-out-fast-forward',
    });
  }

  const before = yield statusSnapshot(runGit, checkout);
  if (!before?.ok) {
    // BLOCK: without a baseline snapshot publication cannot prove it preserved
    // uncommitted operator work, so continuing could cause irreversible loss.
    return failed(`[canonical-overlay-guard] ${owner}: canonical status was unreadable before publication`, {
      code: 'CANONICAL_STATUS_UNREADABLE', caller: owner, canonicalRef: ref, canonicalCheckout: checkout,
    });
  }
  const beforeEntries = statusEntries(before.stdout);
  const operatorMessage = beforeEntries.length
    ? evaluateOperatorMessage({
      kind: 'canonical-publish-dirty-worktree',
      severity: 'warning',
      whatHappened: 'Orbit published the immutable run commit while the canonical checkout contained unrelated changes.',
      evidenceSummary: `Git preserved ${beforeEntries.length} pre-existing working-tree entr${beforeEntries.length === 1 ? 'y' : 'ies'} during the fast-forward publication.`,
      actionRequired: true,
      action: { label: 'Review or commit the preserved canonical checkout changes.' },
      evidence: { files: beforeEntries, canonicalCheckout: checkout },
    })
    : null;
  const publish = yield runGit(checkout, ['-c', 'core.hooksPath=/dev/null', 'merge', '--ff-only', '--no-edit', next], { timeout });
  if (!publish?.ok) {
    return yield* classifyGitPublicationFailure(publish, {
      runGit, root, ref, owner, expected,
      canonicalCheckout: checkout,
      publicationMode: 'checked-out-fast-forward',
    });
  }

  const after = yield statusSnapshot(runGit, checkout);
  const afterEntries = after?.ok ? statusEntries(after.stdout) : [];
  if (!after?.ok || JSON.stringify(afterEntries) !== JSON.stringify(beforeEntries)) {
    // BLOCK: a changed before/after overlay means publication may have replaced
    // uncommitted operator work; automation must stop before compounding the loss.
    return failed(`[canonical-overlay-guard] ${owner}: canonical publication created an uncommitted overlay; caller must stop and preserve it`, {
      code: 'CANONICAL_OVERLAY_GUARD', caller: owner, canonicalRef: ref, canonicalCheckout: checkout,
      publicationMode: 'checked-out-fast-forward', beforeStatus: beforeEntries, afterStatus: afterEntries,
      publishedCommit: next,
    });
  }

  return {
    ...publish,
    ok: true,
    caller: owner,
    canonicalRef: ref,
    canonicalCheckout: checkout,
    publicationMode: 'checked-out-fast-forward',
    beforeStatus: beforeEntries,
    afterStatus: afterEntries,
    publishedCommit: next,
    reconciledUntrackedPaths: untrackedReconciliation.reconciledPaths,
    operatorMessage,
  };
}

/**
 * Returns the publication result synchronously when `runGit` is synchronous,
 * and a Promise resolving to the same result when it is asynchronous. Callers
 * may always `await` it.
 */
export function publishCanonicalCommit(input = {}) {
  const rootInput = String(input.projectRoot || '').trim();
  // Phase 3 cutover increment 3 (single-publication-authority-stabilization-
  // spec-v2): these four fields are the SAME shape finalization-publish.js's
  // executeAuthorityRoutedPublication already forwards to authorizePublicationMutation
  // for the final publish/push step. Passing none of them (the default) is
  // byte-identical to legacy behavior — requestedWriter falls back to
  // authorizePublicationMutation's own 'legacy' default. A caller (e.g.
  // worktree-run-integration.js) that has already discovered an AUTHORITY-mode
  // lane passes these through so the SAME git-mutation logic below
  // (publishCanonicalCommitAfterGateSteps) runs under an authority-issued permit
  // instead of a legacy one; the git logic itself never branches on writer.
  const {
    requestedWriter,
    authorityGeneration = null,
    workspaceGeneration = null,
    workspaceEligible = false,
  } = input;
  const writerGate = authorizePublicationMutation({
    repositoryPath: rootInput ? resolve(rootInput) : null,
    writerSite: 'canonical-ref-publisher:publishCanonicalCommit',
    ...(requestedWriter ? { requestedWriter, authorityGeneration, workspaceGeneration, workspaceEligible } : {}),
  });
  if (!writerGatePermitsMutation(writerGate)) {
    const refusalDetail = String(writerGate.reason || '').trim();
    return failed(`[publication-writer-gate] ${input.caller || 'unknown-caller'}: canonical publication refused (${writerGate.result}${refusalDetail ? `: ${refusalDetail}` : ''})`, {
      code: 'PUBLICATION_WRITER_GATE_REFUSED',
      caller: input.caller || 'unknown-caller',
      canonicalRef: normalizeRef(input.canonicalRef),
      writerGate,
    });
  }
  // #7191 - the permit is completed after the publication SETTLES, which for an
  // asynchronous runGit is one turn later than the synchronous return. The
  // permit span therefore still brackets exactly the same Git work.
  const authorityRouted = requestedWriter === 'authority';
  const settle = result => {
    completePublicationMutation(writerGate, result?.ok === true
      ? (authorityRouted ? 'authority-canonical-publication-complete' : 'canonical-publication-complete')
      : (authorityRouted ? 'authority-canonical-publication-refused' : 'canonical-publication-refused'));
    return result;
  };
  let outcome;
  try {
    outcome = driveNext(publishCanonicalCommitAfterGateSteps(input));
  } catch (error) {
    settle(null);
    throw error;
  }
  return isThenable(outcome)
    ? outcome.then(settle, error => { settle(null); throw error; })
    : settle(outcome);
}
