import { withRunTrailer } from './orbit-run-trailer.js';
import { resolvePublicationContract, assertReviewPublicationContract, reviewOnlyPublication } from './publication-contract.js';

const _STEP_1 = `STEP 1 — Implement the task completely.`;

const _PRE_COMMIT_VERIFICATION = `PRE-COMMIT VERIFICATION — Do this after the work and BEFORE STEP 2.

For each unmarked item in the task's single authoritative ## Verification list, perform it when practical and record exactly one outcome using its exact text:
- PASS | <exact item> | command: <actual command>; result: <observed result>
- FAIL | <exact item> | command: <actual command>; result: <observed result>
- NOT-RUN | <exact item> | reason: <concrete reason>
Never claim unsupported PASS. Do not run or report items beginning \`[run: ...]\`; Orbit executes those after the session. Keep the ledger for STEP 5. Do not commit until every unmarked item has an outcome.`;

const _STEP_2 = `STEP 2 — Commit your work. Stage only task-owned files and use a subject tagged #N:
  git add -- <your changed files> && git commit -m "[Project] Prompt #N — <short description>"
COMMIT: none is valid only for expected_outcome=none, expected_outcome=deploy, or a genuine read-only/no-code audit. Put audit/investigation findings in context/audits/<short-name>.md and commit them.`;

// Managed alongside the completion contract, rather than embedded in the
// versioned rule-file body. That keeps existing verified AGENTS.md/CLAUDE.md
// contracts verified while ensuring every dispatched coding prompt receives
// the same capture instruction without a competing instruction-file writer.
export const FINDINGS_CAPTURE_INSTRUCTION = `## AGENT WIKI FINDINGS
Use \`orbit_findings_add\` for up to 3 findings absent from code/completion, each with evidence. Prefer failed approaches. Skip HEAD test failures (report in completion) and session-only facts. File another project's findings under its slug. Cite prior findings only when used via \`orbit_findings_mark\`/\`cited\`; report ids or \`no findings used\`. After any empty search, include one completion-report line: \`findings: added <ids>\` or \`findings: nothing new\`; an add is optional.`;

export function appendFindingsCaptureInstruction(promptContent) {
  const content = String(promptContent || '');
  return content.includes('## AGENT WIKI FINDINGS')
    ? content
    : `${content}\n\n${FINDINGS_CAPTURE_INSTRUCTION}`;
}

const _STEPS_1_2 = `${_STEP_1}

${_PRE_COMMIT_VERIFICATION}

${_STEP_2}`;

// ── STEP 3 — developer integration ──────────────────────────────────────────
// Chris's decision (proven on cadenze-api q11069 and the canary-b braid
// q11070/71/72): agents integrate their own work like developers instead of
// leaving landing solely to Orbit's own integration/verification machinery.
// That machinery is NOT removed by this step — it keeps running and simply
// finds the work already landed (derived-truth patch-equivalence/ancestry
// checks handle an already-integrated commit cleanly). This is additive.
const _INTEGRATION_RAILS_BASE = `Safety: never force-push, rebase/reset the canonical branch, discard others' work, resolve conflicts by deleting contributions, or commit inside the canonical checkout.`;

const _INTEGRATION_RAILS_FF = `${_INTEGRATION_RAILS_BASE} The ff-merge is the only permitted canonical-checkout operation; do not touch unrelated files there.`;

const _INTEGRATION_REPORT_REQUIREMENT = (pathLabel) => `In NOTES or SUMMARY, state the integration path (${pathLabel}) and any resolution/retry. COMMIT remains the STEP 2 work commit, not a merge commit.`;

function _branchLabel(canonicalBranch) {
  return canonicalBranch ? String(canonicalBranch) : 'the project\'s current canonical branch';
}

/** Isolated worktree, remote configured — fetch/merge/push from the run worktree. */
function _stepThreeIntegrateRemoteIsolated({ canonicalBranch, remoteName = 'origin' } = {}) {
  const branch = _branchLabel(canonicalBranch);
  return `STEP 3 — Integrate. Fetch ${remoteName}; merge current ${branch} into your run branch; preserve others' work; commit the merge; push with \`git push ${remoteName} HEAD:${branch}\`. On rejection, fetch, merge, and retry until your work is an ancestor of ${remoteName}/${branch}.

${_INTEGRATION_RAILS_BASE}

${_INTEGRATION_REPORT_REQUIREMENT(`remote push to ${remoteName}/${branch}`)}`;
}

/** Isolated worktree, no remote — merge locally, then fast-forward the canonical checkout. */
function _stepThreeIntegrateFfIsolated({ canonicalBranch, canonicalPath } = {}) {
  const branch = _branchLabel(canonicalBranch);
  const pathLabel = canonicalPath || '<canonical checkout path>';
  return `STEP 3 — Integrate. No remote is configured. Merge current ${branch} into your run branch and preserve others' work. Then run \`git -C "${pathLabel}" merge --ff-only <sha-of-your-merge-commit>\`. If the branch moved, merge again and retry; retry an index.lock after ~10 seconds.

${_INTEGRATION_RAILS_FF}

${_INTEGRATION_REPORT_REQUIREMENT(`ff-only merge into the canonical checkout at ${pathLabel}`)}`;
}

/**
 * Isolated worktree, no remote, and the run's sandbox hides the canonical
 * checkout. Claude's Linux sandbox (bubblewrap) replaces a denyRead directory
 * with an empty writable tmpfs, so the ff-merge above "succeeded": it advanced
 * the canonical ref and index in the shared .git while the checked-out files
 * were written into the throwaway mount, leaving the operator's checkout with
 * every new file missing. Orbit's isolated-run integration already lands the
 * run branch after the report, so the agent must not touch the checkout.
 */
function _stepThreeIntegrateByOrbit({ canonicalBranch } = {}) {
  const branch = _branchLabel(canonicalBranch);
  return `STEP 3 — Do not integrate. Your sandbox cannot see the canonical checkout, so do not run git -C on it, merge into ${branch}, or update its refs. Commit on your assigned run branch only; Orbit integrates that branch into ${branch} after your report.

${_INTEGRATION_RAILS_BASE}

${_INTEGRATION_REPORT_REQUIREMENT('left to Orbit isolated-run integration (canonical checkout hidden by the run sandbox)')}`;
}

/** Shared worktree, remote configured — already in the canonical checkout, so just fetch/merge/push. */
function _stepThreeIntegrateRemoteShared({ canonicalBranch, remoteName = 'origin' } = {}) {
  const branch = _branchLabel(canonicalBranch);
  return `STEP 3 — Integrate. In the shared canonical checkout, fetch ${remoteName}, merge new ${remoteName}/${branch} commits while preserving others' work, then \`git push ${remoteName} HEAD:${branch}\`. On rejection, fetch, merge, and retry until your work is an ancestor of ${remoteName}/${branch}.

${_INTEGRATION_RAILS_BASE}

${_INTEGRATION_REPORT_REQUIREMENT(`remote push to ${remoteName}/${branch}`)}`;
}

/** Shared worktree, no remote — the commit in STEP 2 already lands on canonical. Nothing to do. */
function _stepThreeIntegrateNoopShared() {
  return `STEP 3 — Integrate. This shared canonical checkout has no remote, so the STEP 2 commit is already integrated; do not fetch, merge, push, or ff-merge.

${_INTEGRATION_RAILS_BASE}

${_INTEGRATION_REPORT_REQUIREMENT('already-canonical, no integration action required')}`;
}

// #7926d — a coordinator subtask is integrated only by the coordinator's merge
// (/coordinators/:id/merge). Its run is settled by the commit on its own
// coord-<coordinator>-sub-<subtask> branch. Telling it to push made subtask
// q12573 hit the prompt-number push gate, report Partial, and block its
// coordinator although its commit was complete.
function _stepThreeCoordinatorSubtask({ branch = null } = {}) {
  const branchLabel = branch ? `\`${branch}\`` : 'your `coord-<coordinator>-sub-<subtask>` branch';
  return `STEP 3 — Do not push or integrate. This is a coordinator subtask: commit on ${branchLabel} and stop there. Do not fetch or merge the canonical branch, do not push, do not run \`npm run git:claim\`, and do not open a pull request. The coordinator merges every subtask branch; Orbit settles this run by the commit on your subtask branch, so an unpushed commit is the complete, expected outcome and is not a reason to report Partial.

${_INTEGRATION_RAILS_BASE}

${_INTEGRATION_REPORT_REQUIREMENT('coordinator subtask branch; the coordinator merges')}`;
}

function _stepThreePersistentChain() {
  return `STEP 3 — Do not integrate this member separately. Commit in the persistent chain worktree; Orbit integrates the chain once at close.

${_INTEGRATION_RAILS_BASE}

${_INTEGRATION_REPORT_REQUIREMENT('persistent chain; deferred until chain close')}`;
}

/**
 * Select the STEP 3 developer-integration block for a run. Two axes:
 *  - isolatedWorktreeRun: agent works in a separate worktree vs. the shared
 *    canonical checkout directly.
 *  - hasRemote: whether the project pushes to a Git remote
 *    (projectConfig.gitPublish.mode === 'push-upstream') or is local-only.
 */
export function buildStepThreeIntegration({
  isolatedWorktreeRun = true,
  persistentChainRun = false,
  coordinatorSubtask = null,
  hasRemote = true,
  canonicalBranch = null,
  canonicalPath = null,
  remoteName = 'origin',
  publicationContract = null,
  lifecyclePublication = false,
  canonicalCheckoutHidden = false,
} = {}) {
  if (coordinatorSubtask) return _stepThreeCoordinatorSubtask(coordinatorSubtask);
  if (persistentChainRun) return _stepThreePersistentChain();
  if (publicationContract?.reviewOnly) {
    assertReviewPublicationContract(publicationContract);
    if (lifecyclePublication) {
      return `STEP 3 — Commit on this assigned run branch with hooks and deliver the structured report below. Orbit's existing isolated-run publisher owns integration and the hook-enabled push to ${publicationContract.remote}/${publicationContract.branch} after the report. Direct command network publication is denied by this run's scoped native policy. Do not fetch or push from the agent, write deployment refs, or waive hooks. Publication is confirmed only by the publisher's remote readback; native acceptance is a separate observation.`;
    }
    return `STEP 3 — Publish for review only. Fetch ${publicationContract.remote}; preserve task branch history and publish with \`git push ${publicationContract.remote} HEAD:refs/heads/${publicationContract.branch}\`. Use hooks and a draft PR. If the review branch moved, fetch and merge that exact review ref before retrying. Do not integrate into a deployment branch, trigger delivery, or change publication policy. If publication is refused, preserve the committed branch and report the refusal.

${_INTEGRATION_RAILS_BASE}

${_INTEGRATION_REPORT_REQUIREMENT(`review-only push to ${publicationContract.remote}/${publicationContract.branch}`)}`;
  }
  if (hasRemote) {
    return isolatedWorktreeRun
      ? _stepThreeIntegrateRemoteIsolated({ canonicalBranch, remoteName })
      : _stepThreeIntegrateRemoteShared({ canonicalBranch, remoteName });
  }
  if (isolatedWorktreeRun && canonicalCheckoutHidden) return _stepThreeIntegrateByOrbit({ canonicalBranch });
  return isolatedWorktreeRun
    ? _stepThreeIntegrateFfIsolated({ canonicalBranch, canonicalPath })
    : _stepThreeIntegrateNoopShared();
}

const _STEP_3_SHARED_TREE = `STEP 4 — After the task commit succeeds, prepend this entry to COMPLETION_LOG.archive.md (never write a completion log before the task commit):

## PROMPT #N — <description matching your commit subject>
**Status:** <Shipped|Partial|Failed>
**Date:** <ISO timestamp of now>
**Commit:** <hash from Step 2>
**Files changed:** <comma-separated list of files you modified>
**Queue Row ID:** q<id, or omit>
**Runner:** <runner>
**Model:** <your model name>
**Tokens:** <input / output tokens, or "unknown">
**Notes:** <1-3 sentences>

---

If a completion log is the only changed file, no work shipped.`;

// Worktree isolation Phase 3: on isolated-worktree projects the completion
// log is PROJECTED onto the canonical branch by Orbit after integration.
// Agents must not write it — any run-tree copy is ignored at integration.
const _STEP_3_ISOLATED = `STEP 4 — Do NOT write COMPLETION_LOG.md or COMPLETION_LOG.archive.md. Orbit projects the entry after isolated-worktree integration.`;

const _STEP_4 = `STEP 5 — End with exactly this report structure, replacing every placeholder:

<completion_report>
STATUS: <Shipped, Partial, or Failed>
IMPLEMENTATION: <complete, incomplete, or none>
MISSING_SCOPE: <required implementation scope still missing, or none>
VERIFICATION_STATUS: <verified, pending, blocked, failed, or not_applicable>
SUMMARY: <actual 1-3 sentence summary of work completed and skipped>
FILES: <actual comma-separated paths of modified code files>
COMMIT: <actual commit hash, or none only when explicitly allowed above>
NOTES: <actual caveats and follow-ups, or none>
VERIFICATION: <one STEP 1 ledger line per unmarked item, in task order; or "none declared">
TOKENS: <actual input/output token counts from API metadata, or unknown>
</completion_report>

Partial is reserved for incomplete required implementation. Tests that could not run never justify Partial. Report complete implementation as IMPLEMENTATION: complete even when verification is pending, blocked by environment/credentials/network/sandbox/tooling, or failed after a check ran. Verified means all required checks passed; runtime observation not yet performed is pending. An attributable commit on the configured publication target establishes Shipped unless required implementation scope is still missing; describe that scope in MISSING_SCOPE.

VERIFICATION is mandatory when unmarked items exist. Missing, duplicated, reordered, placeholder, or unsupported PASS lines remain unanswered. Omit \`[run: ...]\` items; Orbit appends their outcomes.`;

// Baked-in defaults for the STEP 3 integration block: a remoted project,
// shared-tree for COMPLETION_REPORT_BLOCK / isolated-tree for
// ISOLATED_COMPLETION_REPORT_BLOCK, no specific branch/path known yet.
// appendCompletionReportRequirement() replaces this default text with the
// caller's actual canonicalBranch/canonicalPath/hasRemote/remoteName — the
// replace is a no-op (identical string) when the caller passes nothing,
// which keeps these exported constants usable as literal comparison targets.
const _STEP_3_INTEGRATE_DEFAULT_SHARED = buildStepThreeIntegration({ isolatedWorktreeRun: false, hasRemote: true });
const _STEP_3_INTEGRATE_DEFAULT_ISOLATED = buildStepThreeIntegration({ isolatedWorktreeRun: true, hasRemote: true });

const COMPLETION_REPORT_BLOCK = `## REQUIRED: Finish by committing, THEN reporting — in this order

${_STEPS_1_2}

${_STEP_3_INTEGRATE_DEFAULT_SHARED}

${_STEP_3_SHARED_TREE}

${_STEP_4}`;

const ISOLATED_COMPLETION_REPORT_BLOCK = `## REQUIRED: Finish by committing, THEN reporting — in this order

${_STEPS_1_2}

${_STEP_3_INTEGRATE_DEFAULT_ISOLATED}

${_STEP_3_ISOLATED}

${_STEP_4}`;

export { COMPLETION_REPORT_BLOCK, ISOLATED_COMPLETION_REPORT_BLOCK };

/**
 * #6022 — STEP 3 selection for a single run. A chain member (persistent chain
 * workspace, declared mode recorded on the chain record at declaration) MUST
 * receive the shared-tree variant: chain integration happens ONCE at chain
 * close, not per member, so the isolated variant's promise — "Orbit writes the
 * completion-log entry automatically AFTER your work is integrated" — is false
 * for every member and silently loses the entry ("No completion entry found
 * for #N"). The chain record's declared execution mode is authoritative here;
 * project config (the intent to isolate) is NOT consulted for chain members.
 * Asymmetry: a redundant entry is discarded at integration and costs nothing;
 * a missing one is unrecoverable. Default to writing it.
 *
 * Scope note: this changes chain members only. The general selector
 * (server.js's _isolatedWorktreeRun, project-config based) is a separate
 * defect with its own blast radius and is deliberately untouched.
 */
export function stepThreeVariantForRun({ isolatedWorktreeRun = false, chainRecordMode = null } = {}) {
  if (chainRecordMode === 'persistent_worktree') return _STEP_3_SHARED_TREE;
  return isolatedWorktreeRun ? _STEP_3_ISOLATED : _STEP_3_SHARED_TREE;
}

export function appendCompletionReportRequirement(promptContent, options = {}) {
  const assignedPromptNumber = options?.assignedPromptNumber
    ? String(options.assignedPromptNumber).replace(/^#/, '').trim()
    : '';
  const originalPromptNumber = options?.originalPromptNumber
    ? String(options.originalPromptNumber).replace(/^#/, '').trim()
    : '';
  // Worktree isolation Phase 3: isolated-worktree runs get the projection
  // variant — the agent is told NOT to write completion logs (Orbit projects
  // the entry on the canonical branch after integration). #6022: a chain
  // member's declared mode (from the chain record, never project config)
  // overrides this — per-member integration does not exist for chains, so the
  // member must write its own entry (see stepThreeVariantForRun).
  const chainMember = options?.chainRecordMode === 'persistent_worktree';
  // A coordinator subtask always runs in its own coordinator worktree and never
  // writes a completion log: the coordinator records the grouped entry.
  const coordinatorSubtask = options?.coordinatorSubtask
    ? { branch: options.coordinatorSubtask.branch || null }
    : null;
  const effectiveIsolatedWorktreeRun = coordinatorSubtask
    ? true
    : Boolean(options?.isolatedWorktreeRun) && !chainMember;
  const numberedArtifacts = effectiveIsolatedWorktreeRun
    ? 'the commit subject, completion report, and titles/filenames of audit, handoff, or manifest documents'
    : 'the commit subject, completion-log entry, completion report, and titles/filenames of audit, handoff, or manifest documents';
  const authoritativeNumberDirective = assignedPromptNumber
    ? `\n\nAUTHORITATIVE PROMPT NUMBER: #${assignedPromptNumber}. Use only #${assignedPromptNumber} in ${numberedArtifacts}. Other numbers in the task body are illustrative.`
    : '';
  const collisionBumpNote = assignedPromptNumber && originalPromptNumber && assignedPromptNumber !== originalPromptNumber
    ? `\nAssigned number #${assignedPromptNumber} replaces collision-bumped #${originalPromptNumber}; never use #${originalPromptNumber} for this run.`
    : '';
  const baseReportBlock = effectiveIsolatedWorktreeRun
    ? ISOLATED_COMPLETION_REPORT_BLOCK
    : COMPLETION_REPORT_BLOCK;
  // STEP 3 — developer integration. Parameterized per project: whether the
  // agent works in an isolated worktree or the shared canonical checkout
  // (effectiveIsolatedWorktreeRun, same flag that selected baseReportBlock
  // above — a chain member always gets the shared-tree path, matching STEP 4)
  // and whether the project pushes to a remote (options.hasRemote, defaulting
  // to true — most Orbit projects push-upstream). Callers pass canonicalBranch
  // / canonicalPath / remoteName from resolved worktree config; when omitted,
  // the block falls back to generic placeholder text.
  const hasRemote = options?.hasRemote !== false;
  const defaultIntegrationBlock = effectiveIsolatedWorktreeRun
    ? _STEP_3_INTEGRATE_DEFAULT_ISOLATED
    : _STEP_3_INTEGRATE_DEFAULT_SHARED;
  const resolvedIntegrationBlock = buildStepThreeIntegration({
    isolatedWorktreeRun: effectiveIsolatedWorktreeRun,
    persistentChainRun: chainMember && !coordinatorSubtask,
    coordinatorSubtask,
    hasRemote,
    canonicalBranch: options?.canonicalBranch || null,
    canonicalPath: options?.canonicalPath || null,
    remoteName: options?.remoteName || 'origin',
    lifecyclePublication: options.lifecyclePublication === true,
    canonicalCheckoutHidden: options.canonicalCheckoutHidden === true,
    // Launch preamble inputs may name the deployment baseline. They cannot
    // override the same review contract used by claim and finalization.
    publicationContract: options.publicationContract || (reviewOnlyPublication(promptContent)
      ? resolvePublicationContract({ row: { content: promptContent }, projectConfig: {
        gitPublish: { mode: 'push-upstream', branch: options.canonicalBranch, remote: options.remoteName || 'origin' },
      } }) : null),
  });
  const withIntegrationStep = resolvedIntegrationBlock === defaultIntegrationBlock
    ? baseReportBlock
    : baseReportBlock.replace(defaultIntegrationBlock, resolvedIntegrationBlock);
  const runTrailer = withRunTrailer('', options.launchAttemptId).trim();
  const runSteps = runTrailer
    ? withIntegrationStep.replace(/(git commit -m "[^"]+")/, `$1 -m "${runTrailer}"`)
    : withIntegrationStep;
  const integrationTrailer = runTrailer
    ? `\n\nIf STEP 3 creates an integration commit, include ${runTrailer} in its trailer block.`
    : '';
  return `${promptContent || ''}\n\n${runSteps}${authoritativeNumberDirective}${collisionBumpNote}${integrationTrailer}`;
}

// ── File lock constraints (#2293a) ───────────────────────────
// Preamble-based enforcement layer. Active locks for the project are
// injected as raw patterns — the agent decides applicability from the
// pattern string. The file tree is never walked here.

const MAX_INJECTED_LOCKS = 10;

/**
 * Build the "File Lock Constraints" preamble section for a set of locks.
 * Returns '' when there are no locks (nothing is appended).
 *
 * @param {Array<{pattern:string, reason?:string}>} locks
 * @returns {string}
 */
export function buildFileLockSection(locks) {
  if (!Array.isArray(locks) || locks.length === 0) return '';

  const shown = locks.slice(0, MAX_INJECTED_LOCKS);
  const lines = shown
    .map((l) => `- ${l.pattern}${l.reason ? ` — ${l.reason}` : ''}`)
    .join('\n');
  const truncation = locks.length > MAX_INJECTED_LOCKS
    ? `\n(showing ${MAX_INJECTED_LOCKS} of ${locks.length} locks — call orbit_list_locks for full list)`
    : '';

  const first = shown[0];
  const exampleReason = first.reason ? ` (locked: ${first.reason})` : '';
  const exampleQuestion = `Task requires modifying locked file ${first.pattern}${exampleReason}. How should I proceed?`;

  return `## File Lock Constraints — Preamble-Based Enforcement

The following files have been locked by the user. You MUST NOT modify,
create, delete, rename, or move these files, or write to them via any
mechanism (str_replace, bash, git checkout, mv, cp, or any other method).

Locked files:
${lines}${truncation}

If your task REQUIRES modifying a locked file and cannot be completed
without it:
1. Stop immediately. Make no changes.
2. Write to stdout on its own line:
   {"orbit":"needs_input","question":"${exampleQuestion}"}
3. Wait for user input before continuing.

Note: This is preamble-based enforcement. A separate post-execution check
will also verify no locked files were modified in the final commit.`;
}

/**
 * Append the File Lock Constraints section to an already-assembled prompt
 * body. No-op (returns the body unchanged) when there are no locks.
 *
 * @param {string} promptBody
 * @param {Array<{pattern:string, reason?:string}>} locks
 * @returns {string}
 */
export function appendFileLockConstraints(promptBody, locks) {
  const section = buildFileLockSection(locks);
  if (!section) return promptBody || '';
  return `${promptBody || ''}\n\n${section}`;
}
