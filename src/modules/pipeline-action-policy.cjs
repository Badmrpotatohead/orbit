(function installOrbitPipelineActionPolicy(root, factory) {
  'use strict';

  // Prefer the already-installed browser global. Node/CommonJS loads the reader
  // through `module.require` so a Vite-injected `{ exports: {} }` module object
  // cannot emit or execute a bare require() in the mobile bundle.
  const verdictAuthority = root.OrbitCompletionVerdictAuthority
    || (typeof module === 'object' && module && typeof module.require === 'function'
      ? module.require('../completion-verdict-reader.cjs')
      : null);
  const api = Object.freeze(factory(verdictAuthority));
  root.OrbitPipelineActionPolicy = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
}(typeof globalThis !== 'undefined' ? globalThis : window, function createPipelineActionPolicy(verdictAuthority) {
  'use strict';

  const FORCE_CANCEL_STALE_MINUTES = 30;
  const APPROVAL_STATUSES = new Set(['pending_approval', 'pending_review']);
  const WAITING_STATUSES = new Set(['waiting']);
  const FORCE_CANCEL_STATUSES = new Set(['running', 'awaiting_input', 'needs_input', 'stuck']);
  const RETRY_STATUSES = new Set(['stuck', 'stalled', 'failed', 'failed_setup', 'launch_failed', 'guard_dead', 'partial', 'superseded', 'retrying', 'finalizing_blocked']);
  function statusOf(item) {
    return String(item?.status ?? item?.state ?? '').trim().toLowerCase();
  }

  function completionOutcome(item) {
    return typeof verdictAuthority?.completionVerdictForRow === 'function'
      ? verdictAuthority.completionVerdictForRow(item)
      : Object.freeze({ verdict: null, rank: 0, source: null, evidence: Object.freeze({}) });
  }

  function objectValue(value) {
    if (!value) return {};
    if (typeof value === 'object' && !Array.isArray(value)) return value;
    try {
      const parsed = JSON.parse(String(value));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch { return {}; }
  }

  function recoverableLaunchFailure(item) {
    if (objectValue(item?.terminalReason ?? item?.terminal_reason).reason === 'project_first_commit_ready') return true;
    if (item?.pipelineOutcome?.kind === 'actionable_failure') {
      return item.pipelineOutcome.actionAvailable === true;
    }
    const reason = objectValue(item?.terminalReason ?? item?.terminal_reason);
    const evidence = objectValue(reason.evidence);
    const metadata = objectValue(item?.metadata);
    const retry = objectValue(metadata.launchRetry);
    const launchState = String(item?.launchState ?? item?.launch_state ?? retry.state ?? '').trim().toLowerCase();
    const terminalState = String(reason.state || reason.finalState || '').trim().toUpperCase();
    const hasEvidence = Boolean(
      evidence.failureReason
      || evidence.launchStageReason
      || retry.failureReason
      || item?.launchStageReason
      || item?.launch_stage_reason
      || item?.error
      || item?.stderr,
    );
    return statusOf(item) === 'launch_failed'
      && hasEvidence
      && reason.retryable !== false
      && (launchState === 'paused_launch_failed' || terminalState === 'LAUNCH_FAILED');
  }

  function commitValue(...values) {
    return values.map(value => String(value || '').trim().toLowerCase())
      .find(value => /^(?:[a-f0-9]{7,64})$/.test(value)) || null;
  }

  function trueValue(...values) {
    return values.some(value => value === true);
  }

  // Commits the settlement record lists as written by the run, in any of the
  // shapes `queue-all-builder.js` has shipped over time: a bare string, or an
  // entry with `hash`/`commit`. `pipeline.js` renders the card's commit badge
  // from these, so the policy must be able to see them too — a badge the page
  // draws is proof of saved work, and the outcome sentence may not contradict it.
  function reportedCommitValues(item, evidence) {
    const result = objectValue(item?.result ?? item?.result_value);
    const report = objectValue(item?.completionReport ?? item?.completion_report);
    const lists = [
      item?.resultCommits, item?.result_commits,
      item?.commits, result.commits, evidence.commits, report.commits,
    ];
    return lists.filter(Array.isArray).flat().map(entry => (
      typeof entry === 'string' ? entry : entry?.hash ?? entry?.commit ?? null
    ));
  }

  // Reads the same outcome-evidence keys, in the same precedence order, that
  // `src/completion-verdict-reader.cjs` reads — straight off the row.
  //
  // The reader is the canonical authority and stays so; this exists because the
  // reader can be absent in the page (see partialEvidence below) and, when it
  // is, every evidence-keyed branch of partialOutcome used to be skipped. That
  // is how a row carrying an integrated commit rendered "This job didn't
  // produce any work." with Retry. The reader also omits three fields the card
  // itself displays — `commit`, `commitDisplay.hash` and `reportedCommitHash` —
  // so a row could show a commit badge above a sentence denying any work.
  function rowLocalPartialEvidence(item) {
    const reason = objectValue(item?.terminalReason ?? item?.terminal_reason);
    const envelope = objectValue(item?.verdictEvidence ?? item?.verdict_evidence);
    const evidence = { ...objectValue(reason.evidence), ...envelope, ...objectValue(envelope.evidence) };
    const detail = objectValue(evidence.detail);
    const metadata = objectValue(item?.metadata);
    const canonical = objectValue(
      item?.canonicalVerdict ?? item?.canonical_verdict
      ?? evidence.canonicalVerdict ?? evidence.canonical_verdict
      ?? detail.canonicalVerdict ?? detail.canonical_verdict,
    );
    const canonicalCommit = objectValue(canonical.commitEvidence ?? canonical.commit_evidence);
    const commitDisplay = objectValue(item?.commitDisplay ?? item?.commit_display);
    const commitDisplayProvenance = objectValue(commitDisplay.provenance);
    const runCommit = commitValue(
      item?.runCommitHash, item?.run_commit_hash,
      item?.commitVerifiedHash, item?.commit_verified_hash,
      item?.verifiedCommitHash, item?.attributableTaskCommit,
      evidence.runCommitHash, evidence.run_commit_hash,
      item?.reportedCommitHash, item?.reported_commit_hash,
      evidence.commit, evidence.commitHash, evidence.commit_hash, evidence.shortHash,
      item?.commit, item?.commitHash, item?.commit_hash,
      commitDisplay.hash, commitDisplayProvenance.hash,
      ...reportedCommitValues(item, evidence),
    );
    const canonicalReachable = trueValue(
      item?.canonicalCommitReachable, item?.canonical_commit_reachable,
      evidence.canonicalCommitReachable, evidence.canonical_commit_reachable,
      canonicalCommit.reachable,
    );
    const integratedCommit = commitValue(
      item?.integratedCommitHash, item?.integrated_commit_hash,
      evidence.integratedCommitHash, evidence.integrated_commit_hash,
      evidence.integrationCommit, evidence.integration_commit,
      canonicalReachable ? canonicalCommit.hash : null,
    );
    const pushState = String(
      item?.integrationPushState ?? item?.integration_push_state
      ?? evidence.integrationPushState ?? evidence.integration_push_state
      ?? canonical.publishState ?? canonical.publish_state ?? '',
    ).trim().toLowerCase();
    const observations = objectValue(evidence.observations);
    const originReachable = Boolean(item?.pushConfirmedAt ?? item?.push_confirmed_at)
      || evidence.publicationConfirmed === true
      || observations.publication === 'present'
      || pushState === 'pushed';
    const hasSavedWork = Boolean(runCommit || integratedCommit || canonicalReachable || originReachable);
    const dependencyEvidence = [
      reason.state, reason.headline, reason.body, reason.nextStep,
      item?.error, item?.notes,
      evidence.reason, evidence.error,
      evidence.dependencyMode, evidence.dependency_mode,
      metadata.dependencyModeRequested, metadata.dependencyModeEffective, metadata.dependencyModeRoutingReason,
    ].filter(Boolean).join(' ');
    const needsSeparateDependencies = !hasSavedWork && (
      trueValue(evidence.dependencyIsolationRequired, evidence.dependency_isolation_required)
      || /DEPENDENC(?:Y|IES)_INCOMPATIBLE/i.test(String(reason.state || ''))
      || /(?:dependency|dependencies|node_modules).{0,100}(?:incompatib|own cop|separate cop|isolat|stopp)/i.test(dependencyEvidence)
      || /(?:incompatib|own cop|separate cop|isolat).{0,100}(?:dependency|dependencies|node_modules)/i.test(dependencyEvidence)
    );
    // This answers commit and publication facts only. The agent's own grade for
    // its run is deliberately NOT re-read here: the reader already derives
    // `agentReportedPartial` from `report_status` and the settlement record's
    // `agentReportedSettlementVerdict`, and #7370's rule is that a verdict fact
    // has exactly one reader. A second derivation in this file is the drift
    // #7370 deleted; `partialEvidence` takes that key from the reader instead.
    return Object.freeze({
      raw: evidence,
      runCommit,
      integratedCommit,
      pushState,
      canonicalReachable: canonicalReachable || observations.integration === 'present' || originReachable,
      originReachable,
      verifiedRemoteIntegration: Boolean(integratedCommit && originReachable),
      hasSavedWork,
      needsSeparateDependencies,
    });
  }

  // #7572 — the row alone must answer what partialOutcome asks, because the two
  // surfaces that ask can differ in whether the reader loaded at all.
  //
  // `dashboard.html` loads `completion-verdict-reader.cjs` from the server root
  // and only `/modules/:file` was ever routed, so the reader 404'd in the page
  // while `/queue/all` — rendered in Node, where `module.require` resolves it —
  // had it. The policy captured `verdictAuthority = null`, `completionOutcome`
  // returned empty evidence, and the page fell through every evidence branch to
  // 'no-work' for a row whose commit was integrated and on origin. The route is
  // served now (src/server.js, #7572) and gated by
  // tests/dashboard-root-asset-routes-7572.test.mjs; this merge is the second
  // half, so one missing source can no longer erase what another one holds.
  //
  // Three sources, in the order a truthy value claims a key:
  //   `outcomeResolution.evidence` — the answer the feed computed for this row
  //     and shipped on it, so a surface that could not load the reader still
  //     evaluates exactly the evidence the feed sent;
  //   the reader resolved here — authoritative for this surface, and the same
  //     reader the badge above the sentence resolves through;
  //   the row's own commit and publication fields — proofs the reader does not
  //     read (the card draws its commit hash from `commitDisplay`, which the
  //     reader ignores), so a card can never contradict the hash it renders.
  //
  // #7370's rule holds: this still answers through `completionOutcome`, and the
  // verdict facts — `agentReportedPartial` among them — are read here, never
  // re-derived.
  //
  // No new state, action type, timer or sweep: this reads the row it was given,
  // exactly as the feed does.
  function partialEvidence(item) {
    const merged = { ...rowLocalPartialEvidence(item) };
    const carriedEvidence = objectValue(objectValue(item?.outcomeResolution ?? item?.outcome_resolution).evidence);
    const readerEvidence = objectValue(completionOutcome(item).evidence);
    for (const source of [carriedEvidence, readerEvidence]) {
      for (const [key, value] of Object.entries(source)) {
        if (value === undefined || key === 'originReachable' || key === 'verifiedRemoteIntegration') continue;
        if (value) merged[key] = value;
        else if (!merged[key]) merged[key] = value;
      }
    }
    merged.verifiedRemoteIntegration = Boolean(merged.integratedCommit && merged.originReachable);
    return Object.freeze(merged);
  }

  // Sentences render into a fixed-width card body; the settlement summaries this
  // reads run 275-505 characters across the four landed agent partials of
  // 2026-09-16, so 800 carries every real one and still bounds the card. Nothing
  // here re-words the agent: it is the agent's own report, whitespace-collapsed.
  const PARTIAL_REMAINDER_CAP = 800;

  function agentRemainderStatement(item) {
    const report = objectValue(item?.agentReport ?? item?.agent_report);
    const integrity = objectValue(item?.reportIntegrity ?? item?.report_integrity);
    const candidates = [
      item?.reportSummary, item?.report_summary,
      report.summary,
      integrity.safeSummary, integrity.safe_summary,
      item?.notes,
    ];
    for (const candidate of candidates) {
      const text = String(candidate ?? '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      return text.length > PARTIAL_REMAINDER_CAP
        ? `${text.slice(0, PARTIAL_REMAINDER_CAP).trimEnd()}\u2026`
        : text;
    }
    return '';
  }

  function partialOutcome(item) {
    const outcome = completionOutcome(item);
    const evidence = partialEvidence(item);
    // A moved row ran on another node. Its commit lives in that node's relay
    // record, not in this row's local evidence, so every branch below would read
    // it as 'no-work' — studioanchor-reach #598 (q12581) said "This job didn't
    // produce any work." although the Mac reported Partial with commit 27cfd7e1f.
    // Say where it went and what that node reported. Retry is absent for the same
    // reason the card's own buttons omit it for moved rows: it would re-run the
    // whole prompt here on top of work the other node already did.
    const move = objectValue(item?.relayMove ?? item?.metadata?.relayMove);
    if (item?.relayMoveOrigin === true && Object.keys(move).length) {
      const node = String(move.targetNodeLabel || move.targetNodeId || 'another node');
      const commit = String(move.commit || '').slice(0, 10);
      const branch = String(move.branch || move.relayBranch || '');
      const where = commit ? ` Its work is in commit ${commit}${branch ? ` on branch ${branch}` : ''}.` : '';
      return Object.freeze({
        situation: 'moved-to-node',
        sentence: `Moved to ${node}. It ran there and reported a partial result.${where}`,
        primaryAction: 'view-log',
        primaryLabel: 'View Log',
        actionOrder: Object.freeze(['view-log', 'dismiss']),
        evidence,
        outcome,
      });
    }
    // #7572 — restored. #782121bf4 (2026-09-10) wrote this branch; 516fb0f5e
    // (#7416, 2026-09-12) deleted it because published rows then always resolved
    // Shipped; 40b0b4956 (#7549) made landed agent partials possible again and
    // re-added evidence.agentReportedPartial to the reader, but nothing re-read
    // it here. So a landed agent partial fell through to the branch below, which
    // calls the work "finished and saved" and the Partial word a cautious label.
    //
    // The record says the opposite of both readings: the commit is on the remote
    // AND the agent graded its own run incomplete. State both facts, then hand
    // the operator the agent's own note of what is left. This sits ahead of
    // 'finished-saved' because a row can satisfy both keys, and when it does the
    // agent's own Partial is the more specific truth.
    //
    // Retry is deliberately absent from actionOrder, not merely disabled. It
    // re-dispatches the entire original prompt (src/retry-successor.js) on top of
    // work that already landed, and it is exactly the wrong move here; the
    // saved-work gate in evaluatePipelineAction('retry') blocks it on this
    // evidence anyway, so listing it would only render a button that cannot run.
    // The remaining actions are the ones that answer the real question: read what
    // the agent did and what it says is left.
    if (evidence.originReachable && evidence.agentReportedPartial) {
      const remainder = agentRemainderStatement(item);
      return Object.freeze({
        situation: 'published-agent-partial',
        sentence: `This work landed on the main branch, but the agent reported its run incomplete.${remainder ? ` What the agent says remains: ${remainder}` : ''}`,
        primaryAction: 'view-log',
        primaryLabel: 'View Log',
        actionOrder: Object.freeze(['view-log', 'dismiss']),
        evidence,
        outcome,
      });
    }
    if (evidence.originReachable && (evidence.integratedCommit || evidence.canonicalReachable)) {
      return Object.freeze({
        situation: 'finished-saved',
        sentence: 'This work landed on the main branch.',
        primaryAction: 'dismiss',
        primaryLabel: 'Dismiss',
        actionOrder: Object.freeze(['dismiss', 'view-log']),
        evidence,
        outcome,
      });
    }
    if (evidence.integratedCommit || evidence.canonicalReachable) {
      return Object.freeze({
        situation: 'awaiting-remote',
        sentence: "The work is done and saved on this machine, but hasn't been sent to the remote yet.",
        primaryAction: 'push',
        primaryLabel: 'Open Git page',
        actionOrder: Object.freeze(['push', 'retry', 'view-log', 'dismiss']),
        evidence,
        outcome,
      });
    }
    if (evidence.runCommit) {
      return Object.freeze({
        situation: 'awaiting-main-project',
        sentence: "The work was written but hasn't been added to the main project yet.",
        primaryAction: 'integrate',
        primaryLabel: 'Add to main project',
        actionOrder: Object.freeze(['integrate', 'retry', 'view-log', 'dismiss']),
        evidence,
        outcome,
      });
    }
    if (evidence.needsSeparateDependencies) {
      return Object.freeze({
        situation: 'needs-separate-dependencies',
        sentence: "This job needed its own copies of the project's dependencies, so it stopped before changing anything shared.",
        primaryAction: 'retry',
        primaryLabel: 'Retry separately',
        actionOrder: Object.freeze(['retry', 'view-log', 'dismiss']),
        evidence,
        outcome,
      });
    }
    return Object.freeze({
      situation: 'no-work',
      sentence: "This job didn't produce any work.",
      primaryAction: 'retry',
      primaryLabel: 'Retry',
      actionOrder: Object.freeze(['retry', 'view-log', 'dismiss']),
      evidence,
      outcome,
    });
  }

  function timestampMs(value) {
    if (value == null || value === '') return 0;
    const parsed = typeof value === 'number' ? value : Date.parse(String(value));
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  // Category 9b of the terminal-verdict audit.
  //
  // `context.firstObservedAt` is `_rpCardFirstSeen` — an in-memory client map recording when
  // THIS UI session first rendered the card, not when the review started. Reading it first
  // meant any refresh, tab switch or re-render under a new key reset the delay, so the
  // natural operator response to a stuck gate (reload and look again) was precisely the
  // action that guaranteed it stayed stuck, with no feedback distinguishing "20s remaining"
  // from "never".
  //
  // Only `reviewStartedAt` is promoted above the client value, and ONLY it. `createdAt` and
  // `updatedAt` describe when the prompt was queued or last touched, not when its review
  // began — a prompt queued yesterday whose review just finished would clear a 45 s delay
  // instantly, removing the safety window rather than making it waitable. Ranking them
  // above `firstObservedAt` reintroduces this audit's own core defect: a gate reading state
  // that answers a different question than the one being asked.
  //
  // They stay as last-resort fallbacks for API-side evaluation, where there is no client
  // context at all. `firstObservedAt` is likewise kept rather than dropped: with no
  // timestamp the caller's `start > 0` guard skips the delay entirely, turning a stuck gate
  // into a missing safety delay — the worse failure.
  function itemTimestamp(item, context) {
    return timestampMs(item?.reviewStartedAt)
      || timestampMs(item?.review_started_at)
      || timestampMs(context?.firstObservedAt)
      || timestampMs(item?.createdAt)
      || timestampMs(item?.created_at)
      || timestampMs(item?.updatedAt)
      || timestampMs(item?.updated_at);
  }

  // ── Verdict-to-gate contract (Prompt #5961) ──────────────────────────────
  // `review_verdict` holds one of two different vocabularies, and only some
  // values are meant to block approval:
  //
  //   REAL review outcomes — an LLM reviewer actually ran and returned one of:
  //     READY, NEEDS_FIX, NEEDS_CLARIFICATION, HIGH_RISK, REVIEW_UNAVAILABLE
  //     -> ADVISORY. The findings are shown for human judgment; approval is
  //        never blocked on the verdict string itself.
  //
  //   POLICY audit states — resolvePromptReviewPolicy recorded a decision
  //   about a queued prompt WITHOUT running a reviewer:
  //     review_recommended, skipped_by_global_config, skipped_by_tier_config,
  //     not_review_eligible
  //     -> ADVISORY. "Recommended" is not "required" — there is no review in
  //        flight to wait for, so these never block approval.
  //
  //     manual_config_required, manual_security_required
  //     -> ADVISORY (Prompt #5992). These used to gate approval on
  //        a review_ack_suggested flag written at queue time whenever the mode
  //        resolved to 'manual'. #5961 made that a hard approval gate with a
  //        mandatory
  //        "Acknowledge" click; #5992 reverses that half of #5961 — the
  //        high-complexity recommendation panel (pipeline.js, rpApolloReviewHtml)
  //        already surfaces the same concern with three actionable ways to
  //        respond, so a second mandatory gate for identical information was
  //        redundant. #5999 finished the job: the acknowledge card, the
  //        review_ack_suggested flag behind it, and the 45s grace window for a
  //        review still in flight are all gone. Reviews are advisory, always —
  //        a prompt never needs one to run, so no review state gates approval.
  //
  // Nothing gates EXECUTION separately from this. approvePrompt() (queue.js)
  // and claimPromptForRunner() never re-read review_verdict/review_ack_suggested
  // — the only checkpoint a prompt passes through before it can run is the
  // approve transition evaluated here. "Gates approval" and "gates execution"
  // are therefore the same checkpoint in this system, not two independent ones.


  function canonicalKey(item, context) {
    const raw = context?.renderKey
      ?? item?.renderKey
      ?? (item?.queueRowId != null ? `queue:${item.queueRowId}` : null);
    return String(raw || '').trim();
  }

  function blocked(reason, confirmationRequired = false) {
    return Object.freeze({ allowed: false, disabledReason: reason, confirmationRequired });
  }

  function allowed(confirmationRequired = false) {
    return Object.freeze({ allowed: true, disabledReason: null, confirmationRequired });
  }

  function isConflictPauseReason(reason) {
    if (!reason || typeof reason !== 'object') return false;
    const type = String(reason.type || '').trim().toLowerCase();
    const source = String(reason.pauseSource || reason.pause_source || '').trim().toLowerCase();
    return type !== 'user-pause' && source !== 'user-pause';
  }

  function evaluatePipelineAction(action, item, context = {}) {
    const name = String(action || '').trim().toLowerCase().replace(/[_\s]/g, '-');
    const status = statusOf(item);
    if (!item || typeof item !== 'object') return blocked('The queue item no longer exists.');
    if (name === 'create-first-commit') {
      const terminal = objectValue(item.terminalReason ?? item.terminal_reason);
      return status === 'launch_failed' && terminal.reason === 'project_has_no_commits'
        && context.gitPrerequisitesReady === true ? allowed(false)
        : blocked('Check Git and your commit identity before creating the first commit.');
    }

    if (name === 'mark-shipped' || name === 'markshipped') {
      const liveRunning = ['running', 'launching', 'executing', 'retrying'].includes(status);
      if (liveRunning) {
        return blocked('Only a non-running prompt can be manually resolved.', true);
      }
      // A contradictory shipped verdict on a non-completed row is why the
      // operator is here (#6394 / q10628). Do not refuse on alreadyShipped.
      return allowed(true);
    }

    if (name === 'approve') {
      const eligibility = item?.dispatchEligibility || item?.dispatch_eligibility || null;
      const heldForReceipt = eligibility
        && eligibility.eligible === false
        && String(eligibility.reason || '').startsWith('approval_receipt_');
      if (!APPROVAL_STATUSES.has(status) && !(heldForReceipt && ['pending', 'queued', 'retrying'].includes(status))) {
        return blocked(`Entry is '${status || 'unknown'}', not awaiting approval.`);
      }
      if (item?.reconcileStatus === 'working') return allowed(false);
      // Reviews are ADVISORY, always. Nothing about review state — a suggested
      // acknowledgement, a verdict, or a review still in flight — may hold up
      // approval. #5961 introduced a mandatory acknowledge gate to stop prompts
      // slipping past a review; when Apollo was down that gate simply blocked
      // everything, and #5992 only softened it. There is no review precondition
      // for running a prompt, so there is nothing left to check here.
      return allowed(false);
    }

    if (name === 'force-cancel' || name === 'forcecancel') {
      if (!FORCE_CANCEL_STATUSES.has(status)) {
        return blocked(`Force cancel requires running, awaiting_input, needs_input, or stuck status.`);
      }
      let staleMinutes = Number(context.staleSinceMinutes ?? item?.staleSinceMinutes ?? item?.stale_since_minutes);
      if (!Number.isFinite(staleMinutes)) {
        const lastActivity = timestampMs(
          item?.lastActivityAt ?? item?.last_activity_at ?? item?.updatedAt ?? item?.updated_at ?? item?.startedAt ?? item?.started_at,
        );
        staleMinutes = lastActivity > 0 ? Math.max(0, ((Number(context.now) || Date.now()) - lastActivity) / 60000) : 0;
      }
      if (!Number.isFinite(staleMinutes) || staleMinutes < FORCE_CANCEL_STALE_MINUTES) {
        return blocked(`Force cancel unlocks after ${FORCE_CANCEL_STALE_MINUTES} minutes without activity.`, true);
      }
      return allowed(true);
    }

    if (name === 'pre-approve' || name === 'preapprove' || name === 'undo-pre-approve') {
      if (!WAITING_STATUSES.has(status)) return blocked('Only waiting prompts can change pre-approval.');
      return allowed(false);
    }

    if (name === 'retry') {
      const terminal = objectValue(item?.terminalReason ?? item?.terminal_reason);
      if (terminal.retryable === false && ['project_has_no_commits', 'project_branch_missing', 'git_executable_absent', 'git_execution_failed', 'git_identity_missing'].includes(terminal.reason)) {
        return blocked(terminal.headline || 'Correct the project prerequisite before launching.');
      }
      const metadata = objectValue(item?.metadata);
      const pendingPreRegistrationRecovery = status === 'pending'
        && !item?.launch_attempt_id
        && !item?.owner_pid
        && (
          item?.launch_stage === 'row_preflight_deferred'
          || metadata.launchDeferral
          || metadata.launchPreparation?.registered === false
        );
      if (status === 'launch_failed' && !recoverableLaunchFailure(item)) {
        return blocked('Launch retry requires a recoverable pause with recorded failure evidence.');
      }
      if (!RETRY_STATUSES.has(status) && !pendingPreRegistrationRecovery) {
        return blocked(`Entry is '${status || 'unknown'}', which the retry action does not accept.`);
      }
      // #7189 — this used to gate on status === 'partial', so a FAILED row
      // carrying the exact same verified-run-commit evidence (#7139, #7137:
      // 7 and 2 files of committed work) fell through with Retry offered
      // unconditionally. hasSavedWork is evidence-based, not status-based —
      // any terminal status that reaches here with saved work must not offer
      // a bare rerun.
      if (partialOutcome(item).evidence.hasSavedWork) {
        return blocked('This work is already saved - retrying would run it again.');
      }
      return allowed(false);
    }

    if (name === 'deep-review') {
      const id = Number(item?.queueRowId ?? item?.id);
      return Number.isSafeInteger(id) && id > 0 && status === 'pending_approval'
        ? allowed(false)
        : blocked('Deep Review requires a prompt awaiting approval.');
    }

    if (name === 'integrate') return evaluateIntegrationEligibility(item);

    if (name === 'push') {
      if (completionOutcome(item).verdict !== 'partial' || partialOutcome(item).situation !== 'awaiting-remote') {
        return blocked('There is no saved work waiting to be sent to the remote.');
      }
      return allowed(false);
    }

    if (name === 'view-log' || name === 'viewlog') {
      return item?.promptNumber != null || item?.id != null
        ? allowed(false)
        : blocked('No job log is available.');
    }

    if (name === 'requeue' || name === 're-queue') {
      const canonicalFailure = ['failed', 'partial', 'evidence_incomplete', 'evidence_conflict']
        .includes(completionOutcome(item).verdict);
      if (!canonicalFailure) return blocked('Re-queue requires a canonical failed, partial, or evidence-incomplete result.');
      return allowed(false);
    }

    if (name === 'dismiss') {
      const historyId = /^done-(.+)-c([0-9a-f]{7,12})$/.exec(String(item?.id || ''));
      if (item?.queueRowId == null && historyId
        && historyId[1] === item.project
        && /^[0-9a-f]{7,64}$/i.test(String(item.commit || ''))
        && String(item.commit).toLowerCase().slice(0, 12) === historyId[2]) {
        return allowed(false);
      }
      const numericId = Number(item?.queueRowId ?? item?.id);
      if (!canonicalKey(item, context) || !Number.isInteger(numericId) || numericId <= 0) {
        return blocked('Dismiss requires a real canonical queue item.');
      }
      return allowed(false);
    }

    return blocked(`Unknown pipeline action '${action}'.`);
  }

  // Shared by the HTTP gate and card rendering. Ownership is an exact-row
  // database fact, never inferred from a hash or a related attempt's evidence.
  function evaluateIntegrationEligibility(item) {
    const runCommit = String(item?.run_commit_hash ?? item?.runCommitHash ?? '').trim();
    const verifiedCommit = String(item?.commit_verified_hash ?? item?.commitVerifiedHash ?? '').trim();
    if (!item?.integrationProjectAvailable) return blocked('The project has no configured path.');
    if (!runCommit) return blocked('Missing run_commit_hash: no run commit is recorded.');
    if (!verifiedCommit) return blocked('Missing commit_verified_hash: the run commit has not been verified.');
    if (runCommit.toLowerCase() !== verifiedCommit.toLowerCase()) return blocked('The run commit does not match commit_verified_hash.');
    if (!item?.hasIntegrationOwnership) return blocked('Missing task commit ownership for this queue row and run commit.');
    const lifecycle = String(item?.lifecycle_state ?? item?.lifecycleState ?? '').trim().toLowerCase();
    const status = statusOf(item);
    const terminalEvidence = item?.terminalReason && typeof item.terminalReason === 'object'
      ? item.terminalReason.evidence
      : null;
    const conflictingPaths = Array.isArray(item?.conflictingPaths)
      ? item.conflictingPaths
      : (Array.isArray(terminalEvidence?.conflictingPaths) ? terminalEvidence.conflictingPaths : []);
    if (conflictingPaths.length) {
      return blocked(`This run no longer applies cleanly to the current canonical branch: ${conflictingPaths.join(', ')}.`);
    }
    if (lifecycle === 'cleanup-pending' && status !== 'finalizing_blocked') {
      const folder = String(item?.worktree_path ?? item?.worktreePath ?? '').trim();
      const detail = String(item?.cleanup_error ?? item?.cleanupError ?? '').trim();
      return blocked(`This run cannot be integrated while cleanup is pending${folder ? ` for ${folder}` : ''}${detail ? `: ${detail}` : '.'}`);
    }
    const integrableLifecycle = new Set(['running', 'ready', 'conflict', 'finalizing', 'integrated', 'cleaned']);
    if (lifecycle && lifecycle !== 'cleanup-pending' && !integrableLifecycle.has(lifecycle)) {
      return blocked(`This run cannot be integrated while its lifecycle is '${lifecycle}'.`);
    }
    if ((item?.integrated_commit_hash ?? item?.integratedCommitHash)
        && item?.reviewPublicationRetargetRequired !== true) return blocked('This row already has an integrated commit.');
    return allowed(false);
  }

  return {
    evaluateIntegrationEligibility,
    completionOutcome,
    FORCE_CANCEL_STALE_MINUTES,
    evaluatePipelineAction,
    isConflictPauseReason,
    partialEvidence,
    partialOutcome,
  };
}));
