// Orbit demo mode — queue rows, history, completions, queue ledger. Owner: fixtures/scenario workstream.
// Synthetic data only. The factory fills every field the dashboard reads from /queue/all
// (key list taken from the real response shape) with coherent per-kind defaults.
//
// Publishes __demo.state.Q:
//   makeRow(spec)        → one /queue/all item.  spec.kind: launchpad | queued | running | shipped | partial | failed
//   makeCompletion(row)  → one /completions/:slug entry for a finished row
//   add(row) / find(id) / remove(id) / byProject(slug) / nextId() / promptContent(row)
//   transition(row, kind, over)  mutate a row in place into another kind (keeps its identity)
//   completionsFor(slug) every completion entry (history rows + older synthetic ones)
(() => {
  const demo = window.__demo;
  const S = demo.state;
  const fx = demo.fixtures;
  const U = S.util;
  const cast = S.cast;
  const { iso, sqlTime } = U;

  // Builds the row factory and the seed board once. The Apollo iframe (same origin) shares the parent's state.
  function build() {
  const MODELS = {
    low: 'claude-haiku-4-5', medium: 'claude-sonnet-5-5', high: 'gpt-6-sol', ludicrous: 'claude-opus-5-5',
  };
  // The agent follows the model's company (src/server.js resolveProviderFromModel -> resolveRunnerForProvider):
  // a GPT model runs on Codex, a Claude model on Claude Code.
  const runnerFor = (model) => (/^(gpt|codex|o\d)/i.test(String(model || '')) ? 'codex' : 'claude');
  const providerFor = (runner) => (runner === 'codex' ? 'openai' : 'anthropic');
  const COMPLEXITY_COST = { low: '$', medium: '$$', high: '$$$', ludicrous: '$$$$' };
  let idCounter = 9100;   // 9001-9003 are reserved for the live cast rows
  const nextId = () => ++idCounter;

  // ── prompt text ────────────────────────────────────────────────────────
  const FILES = {
    'acme-web': ['src/components/SettingsSheet.tsx', 'src/styles/tokens.css', 'src/app/(shop)/cart/page.tsx', 'src/lib/format.ts', 'src/components/ProductGrid.tsx', 'tests/checkout.spec.ts', 'src/app/account/orders/page.tsx'],
    'acme-api': ['src/routes/orders.ts', 'src/lib/pagination.ts', 'src/middleware/rateLimit.ts', 'src/db/queries/orders.sql', 'test/orders.test.ts', 'src/webhooks/retry.ts', 'openapi/orders.yaml'],
    'pocket-notes': ['src/screens/NoteList.tsx', 'src/sync/conflicts.ts', 'src/components/SyncBanner.tsx', 'src/db/schema.ts', '__tests__/sync.test.ts', 'src/theme/colors.ts', 'src/components/Toolbar.tsx'],
  };
  // What each prompt actually touched (Completions "Changed files", the commit diff). Prompts not listed get two or three
  // files of their own project, picked from the prompt number so a page load always shows the same ones.
  const TOUCHED = {
    'acme-web:143': ['src/components/SettingsSheet.tsx', 'src/styles/tokens.css', 'tests/settings-sheet.spec.ts'],
    'acme-web:142': ['src/components/Avatar.tsx', 'src/components/UserList.tsx', 'src/styles/tokens.css', 'tests/avatar.spec.ts'],
    'acme-web:141': ['src/app/(shop)/checkout/page.tsx', 'src/lib/address.ts', 'tests/checkout.spec.ts'],
    'acme-web:140': ['src/components/ProductGallery.tsx', 'next.config.js'],
    'acme-web:139': ['src/lib/cart.ts', 'src/components/CartBadge.tsx', 'tests/cart.spec.ts'],
    'acme-web:138': ['src/app/account/orders/page.tsx', 'src/lib/format.ts', 'package.json'],
    'acme-web:137': ['src/components/ProductGrid.tsx', 'src/components/Skeleton.tsx'],
    'acme-api:89': ['src/routes/orders.ts', 'src/lib/pagination.ts', 'openapi/orders.yaml', 'test/orders.test.ts'],
    'acme-api:88': ['src/routes/search.ts', 'src/middleware/rateLimit.ts', 'test/search.test.ts'],
    'acme-api:87': ['openapi/customers.yaml'],
    'acme-api:86': ['src/middleware/requestId.ts', 'src/server.ts', 'test/requestId.test.ts'],
    'acme-api:85': ['src/webhooks/retry.ts', 'test/webhooks.test.ts'],
    'pocket-notes:58': ['src/screens/NoteList.tsx', 'src/components/SwipeRow.tsx', '__tests__/NoteList.test.tsx'],
    'pocket-notes:57': ['src/components/SyncBanner.tsx', 'src/sync/conflicts.ts', '__tests__/sync.test.ts'],
    'pocket-notes:55': ['src/screens/NoteList.tsx', 'src/db/schema.ts'],
    'pocket-notes:54': ['src/components/Toolbar.tsx', 'src/theme/colors.ts'],
  };
  function filesFor(project, n) {
    const known = TOUCHED[`${project}:${n}`];
    if (known) return known.slice();
    const pool = FILES[project] || [];
    if (!pool.length) return [];
    const r = U.rng((Number(n) || 1) * 31 + pool.length);
    const count = 2 + Math.floor(r() * 2);
    const out = [];
    let i = Math.floor(r() * pool.length);
    while (out.length < count) { const f = pool[i % pool.length]; if (!out.includes(f)) out.push(f); i += 1 + Math.floor(r() * 3); }
    return out;
  }

  function promptContent(row) {
    const p = cast.bySlug[row.project];
    const files = FILES[row.project] || [];
    const n = row.promptNumber;
    return `[Orbit] Prompt #${n} — ${row.description}
complexity: ${row.complexity}
audit: false${row.dependsOn ? `
depends_on: ${row.dependsOn}` : ''}

## Context
${p.project} is the ${p.desc.toLowerCase()} (${p.stack}). This change is part of the current milestone; keep it small, reviewable and consistent with the surrounding code.

## Task
${row.description}.
- Read ${files[0]} and ${files[1]} before editing; follow the existing patterns.
- Keep behaviour unchanged outside the affected path.
- Add or update tests that cover the new behaviour.

## Verification
- Run the project test suite and make sure it passes.
- Confirm the change renders / responds correctly end to end.

## FAILURE CONDITIONS
- Tests fail or were skipped.
- Unrelated files were modified.`;
  }

  // ── row factory ────────────────────────────────────────────────────────
  const toSql = (ms) => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
  const toIso = (ms) => new Date(ms).toISOString();

  // The visible queue contract (src/queue-position-contract.js applyQueuePositionContract): gated rows get a label and no
  // number, runnable waiting rows get "Queue position N" counted per project, active rows say what they are doing.
  function queueDisplayFor(status, { position = 1, dependsOn = null } = {}) {
    const gate = (code, label, nextAction) => ({ contract: 'eligible-waiting-v1', state: 'blocked', position: null, label, gate: { code, label, nextAction } });
    if (status === 'pending_approval') return gate('approval', 'Approval needed — review and approve this prompt', 'Approve the prompt.');
    if (status === 'waiting') return gate('dependency', dependsOn ? `Waiting for ${dependsOn} to finish` : 'Waiting for a dependency or queue blocker to clear', 'Wait for the dependency to finish, or edit the dependency.');
    if (status === 'pending') return { contract: 'eligible-waiting-v1', state: 'waiting', position, label: `Queue position ${position}`, gate: null };
    if (status === 'running') return { contract: 'eligible-waiting-v1', state: 'active', position: null, label: 'Running', gate: null };
    if (status === 'needs_input' || status === 'awaiting_input') {
      const label = 'Waiting for your answer — open this prompt and reply';
      return { contract: 'eligible-waiting-v1', state: 'active', position: null, label, gate: { code: 'input', label, nextAction: 'Open this prompt and reply to continue.' } };
    }
    return null;
  }

  function makeRow(spec) {
    const p = cast.bySlug[spec.project];
    const kind = spec.kind;
    const id = spec.queueRowId ?? nextId();
    const n = String(spec.promptNumber);
    const complexity = spec.complexity || 'medium';
    const model = spec.model || MODELS[complexity];
    const runner = spec.runner || runnerFor(model);
    const t = Date.now();
    const createdMs = spec.createdAt ?? (t - (spec.createdMinsAgo ?? 40) * 60000);
    const startedMs = spec.startedAt ?? (spec.startedMinsAgo != null ? t - spec.startedMinsAgo * 60000 : null);
    const completedMs = spec.completedAt ?? (spec.completedMinsAgo != null ? t - spec.completedMinsAgo * 60000 : null);
    const sha = spec.commit || U.hex(`${p.slug}-${n}`, 40);
    const short = sha.slice(0, 7);
    const isDone = kind === 'shipped' || kind === 'partial' || kind === 'failed';
    const isRunning = kind === 'running';
    const isLaunchpad = kind === 'launchpad';
    const isQueued = kind === 'queued';
    // 'waiting': approved, held behind a depends_on parent. 'needs-input': the agent stopped with a question and exited
    // (status needs_input, src/needs-you.js answer-input resumes it). Both sit outside Launchpad/Queued/Running/History.
    const isWaiting = kind === 'waiting';
    const isNeedsInput = kind === 'needs-input';
    const committed = kind === 'shipped' || kind === 'partial';
    const subject = spec.subject || spec.description;
    const summary = spec.reportSummary || (kind === 'shipped' ? `${spec.description}. Tests updated and passing; no unrelated files touched.` : '');
    const status = isLaunchpad ? 'pending_approval' : isQueued ? 'pending' : isRunning ? 'running' : isWaiting ? 'waiting' : isNeedsInput ? 'needs_input'
      : kind === 'shipped' ? 'completed' : kind === 'partial' ? 'partial' : 'failed';
    const finalState = isLaunchpad ? 'PENDING_APPROVAL' : isQueued ? 'PENDING' : isRunning ? 'RUNNING' : isWaiting ? 'WAITING' : isNeedsInput ? 'NEEDS_INPUT'
      : kind === 'shipped' ? 'SHIPPED' : kind === 'partial' ? 'PARTIAL' : 'FAILED';
    // The server-authored lane (src/pipeline-section-authority.js): needs_input is 'needs-attention', a depends_on hold is 'waiting'.
    const section = isLaunchpad ? 'approval' : isQueued ? 'launchpad' : isRunning ? 'running' : isWaiting ? 'waiting' : isNeedsInput ? 'needs-attention' : 'history';
    const dependsOn = spec.dependsOn || null;
    const question = isNeedsInput ? (spec.question || 'The agent stopped and needs your input before it can continue.') : null;
    const verdict = kind === 'shipped' ? 'shipped' : kind === 'partial' ? 'partial' : kind === 'failed' ? 'failed' : null;
    const reportStatus = kind === 'shipped' ? 'Shipped' : kind === 'partial' ? 'Partial' : kind === 'failed' ? 'Failed' : null;
    const approved = !isLaunchpad;
    const elapsedSec = isRunning && startedMs ? Math.max(1, Math.round((t - startedMs) / 1000)) : (isDone && startedMs && completedMs ? Math.round((completedMs - startedMs) / 1000) : 0);

    const terminalReason = kind === 'shipped'
      ? { state: 'SHIPPED', headline: 'Shipped', evidence: { commit: sha, shortHash: short, subject, source: 'integration' } }
      : kind === 'partial'
        ? { state: 'PARTIAL', headline: 'The agent reported a partial outcome.', evidence: { commit: sha, shortHash: short, subject, reportedCommit: sha, verifiedCommit: sha, agentReportedSettlementVerdict: 'partial' } }
        : kind === 'failed'
          ? { state: 'AGENT_REPORTED_FAILURE', headline: spec.failureHeadline || 'The agent reported that it could not finish this prompt', evidence: { source: 'agent-report' } }
          : null;

    const commitDisplay = committed
      ? { visible: true, state: 'verified', hash: sha, linkHash: sha, label: sha, provenance: null }
      : { visible: false, state: 'unverified', hash: null, linkHash: null, label: 'Commit not yet verified', provenance: null };

    const row = {
      id, bucket: isDone ? 'done' : 'queued', dismissKey: `demo-${id}`, project: p.slug, projectName: p.project, color: p.color,
      status, section, verdict, verdictRank: kind === 'shipped' ? 44 : kind === 'partial' ? 44 : kind === 'failed' ? 10 : 0,
      verdictSource: isDone ? 'agent_report' : null, verdictSourceCanonical: isDone ? 'canonical_git_evidence' : null, verdictEvidence: null,
      outcomeResolution: {
        verdict, storedVerdict: verdict, rank: isDone ? 44 : 0, source: isDone ? 'canonical_git_evidence' : null,
        resolution: { authority: committed ? 'verified_remote_integration' : 'persisted_verdict', reason: committed ? `Integrated commit ${sha} is confirmed reachable on the remote.` : 'No verified remote integration or persisted verdict is available.', overrodeStoredVerdict: false },
        evidence: { raw: {}, runCommit: committed ? sha : null, integratedCommit: committed ? sha : null, pushState: committed ? 'pushed' : '', canonicalReachable: committed, originReachable: committed, verifiedRemoteIntegration: committed, hasSavedWork: committed, needsSeparateDependencies: false, agentReportedPartial: kind === 'partial' },
      },
      promptNumber: n, displayPromptNumber: null, promptNumberParsed: true, complexity,
      promptReviewTier: complexity, promptReviewMode: 'auto', promptReviewModel: 'gpt-6-luna', promptReviewProvider: 'openai', promptReviewProviderLabel: 'Apollo',
      description: spec.description, content: promptContent({ project: p.slug, promptNumber: n, description: spec.description, complexity, dependsOn }),
      contentOmitted: false, preflight_json: null, preApproved: approved, preApprovedReason: approved ? 'human_approved' : null, dependsOn,
      time: sqlTime((t - (completedMs || startedMs || createdMs)) / 60000), queueRowId: id,
      liveProcess: isRunning ? { alive: true, pid: 4200 + (id % 900) } : null, retries: 0, launchFailureCount: 0,
      startedAt: startedMs ? toSql(startedMs) : null, createdAt: toSql(createdMs), completedAt: completedMs ? toIso(completedMs) : null,
      lastStreamActivityAt: isRunning ? toIso(t - 4000) : (completedMs ? toIso(completedMs) : null),
      clearedAt: null, updatedAt: toSql(completedMs || startedMs || createdMs),
      launchState: isRunning ? 'accepted' : isDone || isNeedsInput ? 'terminal' : null, launchStage: isRunning ? 'registered_running' : null,
      launchStageReason: null, launchStageEventLoopHoldMs: null, launchFailureEvidence: null, nextRecheckAt: null,
      error: kind === 'failed' ? (spec.error || 'The agent stopped before committing any work.') : null,
      needsInputQuestion: question, needsInputMessage: question,
      model: isLaunchpad || isQueued || isWaiting ? null : model, selectedModel: isLaunchpad || isQueued || isWaiting ? null : model, harnessModelFallback: null, usageBlock: null,
      modelOverride: false, sessionId: isRunning ? (spec.sessionId || `demo-session-${n}`) : null, runner: isLaunchpad || isQueued || isWaiting ? null : runner,
      log_path: isDone ? `C:\\Projects\\${p.slug}\\.orbit\\logs\\q${id}.log` : null, source: 'queue', onboardingAction: null,
      metadata: { sourceNode: cast.nodeName, complexity, executionMode: 'isolated-worktree', resolvedModel: model, resolvedRunner: runner, resolvedProvider: providerFor(runner), assignedNumber: n,
        ...(isWaiting ? { prelaunchDeferral: { state: 'waiting', reason: 'depends_on', waitingFor: [String(dependsOn || '')], waitingReason: `Waiting for ${dependsOn} to finish` } } : {}) },
      isFallback: false, fallbackFrom: null, authoritativePromptNumber: n, rootQueueRowId: id, parentQueueRowId: null, retryOfQueueId: null,
      replacedByQueueId: null, replacedByPromptNumber: null, fallbackAttempt: 0, initialHead: committed ? U.hex(`${sha}-head`, 40) : null,
      initialSnapshotId: null, attemptLaunchSnapshotId: null, attributableTaskCommit: committed ? sha : null, unrelatedCommitObserved: false,
      fallbackTo: null, fallbackModel: null, retryRecovery: null, retryFailureClass: null, terminalReason, finalState,
      reportSeenAt: isDone && completedMs ? toSql(completedMs) : null, reportWorkEndedAt: null, reportedDurationSeconds: isDone ? elapsedSec : null,
      reportedCommitHash: committed ? sha : null, reportStatus, reportSummary: summary,
      reportIntegrity: {
        flagged: false, reportProduced: isDone, displayWarning: false, marker: null, headline: null, presentationHeadline: null,
        safeSummary: summary || null, templateResidue: false, templateReasons: [], commitMismatch: false, commitUnresolved: false,
        verdictInferred: false, reportedCommit: committed ? sha : null, verifiedCommit: committed ? sha : null, verificationContract: null,
        suppressConflictingStatus: false, presentationIssues: [], issues: [],
      },
      commitVerifiedAt: committed && completedMs ? toSql(completedMs) : null, commitVerifiedHash: committed ? sha : null,
      runCommitHash: committed ? sha : null, hasIntegrationOwnership: committed, integrationProjectAvailable: true,
      integratedCommitHash: committed ? sha : null, integrationContentState: committed ? 'merged' : null,
      integrationContentCheckedAt: committed && completedMs ? toIso(completedMs) : null, integrationContentTargetRef: committed ? `origin/${p.branch}` : null,
      integrationContentTargetHash: committed ? sha : null, integrationContentEvidence: null,
      integrationPushState: committed ? 'pushed' : null, pushConfirmedAt: committed && completedMs ? toIso(completedMs + 4000) : null, pushError: null,
      expectedOutcome: 'commit', reviewVerdict: isDone ? null : 'READY', reviewText: null, reviewAck: 1, reviewStatus: 'acknowledged', reviewSkipped: 0,
      reviewAckSuggested: 0, reviewReconcileOriginal: null, deepReview: null, sandboxSessionId: null, sandboxDiffStat: null,
      relayMove: null, relayMoveOrigin: false, relayMoveFailure: null, relayMoveConflict: null,
      dispatchEligibility: approved ? { eligible: true, reason: null, authority: 'human_approved' } : { eligible: false, reason: 'approval_receipt_missing', authority: 'missing' },
      dispatchApprovalAuthority: approved ? 'human_approved' : 'missing',
      approvalProvenance: approved ? 'Approved by the operator from the Launchpad' : null, approvalReconciliation: null,
      displayStatus: status === 'failed' ? 'failed' : isDone ? (kind === 'partial' ? 'partial' : 'completed') : status,
      terminalReasonNormalized: {
        finalState, displayStatus: status, status, terminalReason, retryable: kind === 'failed', evidenceSource: 'queue-row', rawEvidence: {},
        persistence: {}, note: '', originalTerminalReason: null, repaired: false, repairSource: null, source: 'queue-all',
        ...(committed ? { verdict, verifiedOwnedTaskCommit: sha, authoritativeQueueRowId: id, authoritativeModel: model } : {}),
      },
      canonicalVerdict: null, retryable: kind === 'failed', notes: kind === 'failed' ? (spec.error || '') : '',
      queueDisplay: queueDisplayFor(status, { position: spec.position ?? 1, dependsOn }),
      renderKey: `queue:${id}`, liveSession: isRunning, report_status: reportStatus,
      commitDisplay, commit: committed ? sha : '',
      pipelineOutcome: kind === 'partial' ? { kind: 'review', finalState: 'PARTIAL', actionAvailable: true }
        : kind === 'failed' ? { kind: 'actionable_failure', finalState: 'FAILED', actionAvailable: true }
          : { kind: 'neutral', finalState: kind === 'shipped' ? 'SHIPPED' : '', actionAvailable: false },
      elapsed: elapsedSec, metadataTrimmed: false,
      // demo-only convenience fields (ignored by the dashboard)
      commitShort: short, changedFiles: spec.changedFiles || filesFor(p.slug, n),
    };
    if (isRunning) row.launchStage = 'registered_running';
    return row;
  }

  // ── the mutable queue ──────────────────────────────────────────────────
  const Q = (S.Q = {
    makeRow, nextId, promptContent, MODELS, COMPLEXITY_COST,
    get items() { return S.queue.items; },
    add(row) { S.queue.items.push(row); Q.touch(); return row; },
    find(id) { return S.queue.items.find((r) => String(r.queueRowId) === String(id)) || null; },
    remove(id) { const i = S.queue.items.findIndex((r) => String(r.queueRowId) === String(id)); if (i >= 0) S.queue.items.splice(i, 1); Q.touch(); },
    byProject(slug) { return S.queue.items.filter((r) => r.project === slug); },
    touch() { S.queue.dataVersion = (S.queue.dataVersion || 1) + 1; S.queue.updatedAt = iso(0); },
    // Rebuild a row in place as another kind, keeping id / prompt number / description, the files it touches, the
    // model and agent it ran on (when it has run), its dependency and its prompt text.
    transition(row, kind, over = {}) {
      const fresh = makeRow({
        project: row.project, promptNumber: row.promptNumber, description: row.description, complexity: row.complexity,
        queueRowId: row.queueRowId, createdAt: Date.parse(row.createdAt.replace(' ', 'T') + 'Z'),
        startedAt: row.startedAt ? Date.parse(row.startedAt.replace(' ', 'T') + 'Z') : undefined,
        changedFiles: row.changedFiles || undefined, model: row.model || undefined, runner: row.model ? row.runner : undefined,
        dependsOn: row.dependsOn || undefined, ...over, kind,
      });
      if (row.content && !('dependsOn' in over) && !over.content) fresh.content = row.content;
      if (over.content) fresh.content = over.content;
      Object.keys(row).forEach((k) => { delete row[k]; });
      Object.assign(row, fresh);
      Q.touch();
      return row;
    },
  });

  // ── the initial board ──────────────────────────────────────────────────
  // "Today" offsets are squeezed so they never reach into yesterday, whatever the local time is.
  const sinceMidnight = Math.max(20, U.minsSinceMidnight());
  const todayScale = Math.min(1, (sinceMidnight - 8) / 290);
  const today = (mins, i) => Math.max(4 + i * 3, Math.round(mins * todayScale));
  const day = (d, hour) => d * 1440 + hour * 60 % 1440;   // d days ago, pseudo-hours

  const ACME_WEB = 'acme-web', ACME_API = 'acme-api', NOTES = 'pocket-notes';
  const seed = [
    // running / queued / launchpad (live rows)
    { kind: 'running', project: ACME_WEB, promptNumber: 143, queueRowId: 9001, description: 'Dark-mode tokens for the settings sheet', complexity: 'medium', createdMinsAgo: 16, startedMinsAgo: 8, sessionId: 'demo-session-143' },
    { kind: 'launchpad', project: ACME_API, promptNumber: 89, queueRowId: 9002, description: 'Add cursor pagination to /v1/orders', complexity: 'medium', createdMinsAgo: 14 },
    { kind: 'queued', project: NOTES, promptNumber: 58, queueRowId: 9003, description: 'Swipe-to-archive on the note list', complexity: 'medium', createdMinsAgo: 26, position: 1 },
    // History — today
    { kind: 'shipped', project: ACME_WEB, promptNumber: 142, description: 'Add avatar component to user list', complexity: 'medium', done: today(12, 0), dur: 23, reportSummary: 'Extracted a shared Avatar component with initials fallback; the user list render path is unchanged.' },
    { kind: 'shipped', project: ACME_API, promptNumber: 88, description: 'Rate-limit the public search endpoint', complexity: 'high', done: today(45, 1), dur: 31, reportSummary: 'Token-bucket limiter at 60 requests/minute per key, with a Retry-After header and tests for burst and refill.' },
    { kind: 'partial', project: NOTES, promptNumber: 57, description: 'Offline sync conflict banner', complexity: 'medium', done: today(95, 2), dur: 38, reportSummary: 'The merge UI: it needs a design decision on how to show diverging edits.' },
    { kind: 'shipped', project: ACME_WEB, promptNumber: 141, description: 'Checkout: show inline address validation errors', complexity: 'medium', done: today(150, 3), dur: 19 },
    { kind: 'shipped', project: ACME_API, promptNumber: 87, description: 'Add OpenAPI examples for /v1/customers', complexity: 'low', done: today(205, 4), dur: 9 },
    { kind: 'failed', project: NOTES, promptNumber: 56, description: 'Migrate note storage to SQLite WAL mode', complexity: 'high', done: today(265, 5), dur: 44,
      failureHeadline: 'Migration tests failed on Android API 28 and the agent stopped before committing',
      error: 'Migration tests failed on Android API 28: "database is locked" during the WAL switch. The agent stopped before committing; the working tree was left clean.' },
    // History — this week
    { kind: 'shipped', project: ACME_WEB, promptNumber: 140, description: 'Lazy-load product gallery images', complexity: 'low', done: day(1, 16) + 25, dur: 14 },
    { kind: 'shipped', project: ACME_WEB, promptNumber: 139, description: 'Fix cart badge count after quantity edit', complexity: 'low', done: day(1, 11) + 40, dur: 8 },
    { kind: 'shipped', project: ACME_API, promptNumber: 86, description: 'Add request-id logging middleware', complexity: 'medium', done: day(2, 15) + 10, dur: 17 },
    { kind: 'shipped', project: NOTES, promptNumber: 55, description: 'Pin notes to the top of the list', complexity: 'medium', done: day(2, 10) + 35, dur: 22 },
    { kind: 'shipped', project: ACME_WEB, promptNumber: 138, description: 'Replace moment with date-fns in the order view', complexity: 'medium', done: day(3, 17) + 5, dur: 26 },
    { kind: 'shipped', project: ACME_API, promptNumber: 85, description: 'Webhook retries with exponential backoff', complexity: 'high', done: day(3, 12) + 50, dur: 41 },
    { kind: 'shipped', project: NOTES, promptNumber: 54, description: 'Dark theme for the editor toolbar', complexity: 'low', done: day(4, 14) + 15, dur: 12 },
    { kind: 'shipped', project: ACME_WEB, promptNumber: 137, description: 'Skeleton loaders for the product grid', complexity: 'low', done: day(5, 13) + 30, dur: 15 },
  ].filter((row) => demo.options.scene !== 'landing' || row.kind !== 'failed');
  seed.forEach((s, i) => {
    const row = makeRow(s.done != null
      ? { ...s, completedMinsAgo: s.done, startedMinsAgo: s.done + s.dur, createdMinsAgo: s.done + s.dur + 6 + (i % 4) * 3 }
      : s);
    S.queue.items.push(row);
  });
  S.queue.capped = false; S.queue.limit = 200; S.queue.updatedAt = iso(0);

  // ── completions (Completions tab + History details) ────────────────────
  const OLDER = {
    'acme-web': ['Add Open Graph tags to product pages', 'Persist the cart across sessions', 'Order history: paginate and add status filters', 'Accessibility pass on checkout form labels', 'Add 404 and error boundary pages', 'Product search: debounce input and highlight matches', 'Migrate image components to next/image', 'Wishlist page with an empty state', 'Fix layout shift on the hero carousel', 'Add Playwright smoke tests for checkout', 'Sticky add-to-cart bar on mobile', 'Currency formatting for EUR and GBP', 'Generate sitemap.xml and robots.txt', 'Coupon code field on the cart page', 'Trim the account area bundle by 18 percent'],
    'acme-api': ['Add pagination to /v1/customers', 'Verify webhook signatures with a timing-safe compare', 'Idempotency keys on POST /v1/orders', 'Postgres connection pool metrics', 'Structured problem+json error responses', 'Soft-delete products and hide them from listings', 'Add healthz and readyz endpoints', 'Cache catalog reads with a 60 second TTL', 'Backfill order totals migration', 'Rotate API keys endpoint', 'Tighten CORS for the public API', 'Add a request timeout to outbound calls'],
    'pocket-notes': ['Checklist items with drag-to-reorder', 'Full-text search over note bodies', 'Markdown preview toggle', 'Attach photos from the camera roll', 'Biometric lock screen', 'Export a note as PDF', 'Tag autocomplete', 'Sync status indicator in the header', 'Haptic feedback on pin and archive', 'Empty-state illustrations', 'Widget for quick capture'],
  };
  const olderRows = {};
  for (const p of cast.projects) {
    const firstSeedNumber = Math.min(...S.queue.items.filter((r) => r.project === p.slug).map((r) => Number(r.promptNumber)));
    olderRows[p.slug] = OLDER[p.slug].map((desc, i) => {
      const num = firstSeedNumber - 1 - i;
      const r = U.rng(num * 7 + p.colorIndex);
      const ago = (6 + i * 1.7 + r()) * 1440;
      const cx = r() < 0.25 ? 'low' : r() < 0.7 ? 'medium' : 'high';
      const dur = 8 + Math.floor(r() * 34);
      return makeRow({ kind: i === 6 && p.slug === 'pocket-notes' ? 'partial' : 'shipped', project: p.slug, promptNumber: num, description: desc, complexity: cx,
        completedMinsAgo: ago, startedMinsAgo: ago + dur, createdMinsAgo: ago + dur + 8,
        reportSummary: i === 6 && p.slug === 'pocket-notes' ? 'Core flow shipped; the attachment size limit UI is still to do.' : undefined });
    });
  }
  // Acme API #82 is the demo's ghost ship (fixtures/workspaces.js integrity flag): reported Shipped, but its only
  // tagged commit touches COMPLETION_LOG.md, so it carries no work-present proof and its verification failed.
  const ghost = (olderRows['acme-api'] || []).find((r) => String(r.promptNumber) === '82');
  if (ghost) Object.assign(ghost, { ghostShip: true, integrationContentState: null, integrationContentCheckedAt: null, integratedCommitHash: null });

  const CHANGED = {
    'acme-web': ['src/components/Avatar.tsx', 'src/components/UserList.tsx', 'src/styles/tokens.css', 'tests/avatar.spec.ts'],
    'acme-api': ['src/routes/search.ts', 'src/middleware/rateLimit.ts', 'test/search.test.ts'],
    'pocket-notes': ['src/components/SyncBanner.tsx', 'src/sync/conflicts.ts', '__tests__/sync.test.ts'],
  };
  function makeCompletion(row) {
    const ms = Date.parse((row.completedAt || iso(0)).replace(' ', 'T').replace(/Z?$/, 'Z'));
    const local = new Date(ms);
    const off = -local.getTimezoneOffset();
    const pad = (n) => String(Math.abs(n)).padStart(2, '0');
    const tz = `${off >= 0 ? '+' : '-'}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
    const shifted = new Date(ms + off * 60000).toISOString().slice(0, 19) + tz;
    const shipped = row.verdict === 'shipped';
    const status = shipped ? '✅ Shipped' : row.verdict === 'partial' ? '⚠️ Partial' : '❌ Failed';
    const files = row.changedFiles || CHANGED[row.project] || [];
    const summary = row.reportSummary || row.error || row.description;
    // Delivery and verification are separate dimensions (src/completion-verdict-reader.cjs); the
    // Completions counters and filters read them, so every entry carries both.
    const partial = row.verdict === 'partial';
    const deliveryStatus = shipped ? 'shipped' : partial ? 'partial_implementation' : 'not_shipped';
    const verificationStatus = (!shipped && !partial) || row.ghostShip ? 'failed' : partial || U.rng(Number(row.promptNumber) * 13)() < 0.18 ? 'pending' : 'verified';
    const deliveryLabel = { shipped: 'Shipped', partial_implementation: 'Partial implementation', not_shipped: 'Not shipped' }[deliveryStatus];
    const verificationLabel = { verified: 'Verified', pending: 'Verification pending', failed: 'Verification failed' }[verificationStatus];
    return {
      implementationCompleteness: shipped ? 'complete' : partial ? 'incomplete' : 'none', missingScope: partial ? summary : null,
      deliveryStatus, verificationStatus, deliveryLabel, verificationLabel, outcomeLabel: `${deliveryLabel} · ${verificationLabel}`, legacyStatusExplanation: null,
      number: row.promptNumber, description: row.description, status, finalState: row.finalState, notShippedKind: shipped ? null : (row.verdict === 'partial' ? 'partial' : 'failed'),
      needsInput: false, commit: row.commit || '', commitDisplay: row.commitDisplay, reportedCommitHash: row.reportedCommitHash, commitVerifiedHash: row.commitVerifiedHash,
      integrationContentState: row.integrationContentState, integrationContentCheckedAt: row.integrationContentCheckedAt,
      integrationContentTargetRef: row.integrationContentTargetRef, integrationContentTargetHash: row.integrationContentTargetHash, integrationContentEvidence: null,
      date: shifted, timestamp: shifted, notes: summary, reportStatus: row.reportStatus, reportSummary: summary, reportIntegrity: row.reportIntegrity,
      displaySummary: summary,
      fieldNotes: { text: summary, authorType: 'agent', authorName: row.model || 'claude-sonnet-5-5', source: 'queue-report', humanWritten: false, trustMarker: 'Agent-written' },
      model: row.model, complexity: row.complexity, costInputTokens: null, costOutputTokens: null, queueRowId: row.queueRowId, changedFiles: files,
      sandboxSessionId: null, terminalReason: { ...row.terminalReason, provisional: false }, verdictSource: 'agent_report', verdictSourceCanonical: 'canonical_git_evidence',
      originalTerminalReason: null, finalizationRepair: null, claimIntegrity: null, source: 'orbit-prompt', sourceNode: cast.nodeName,
      ranOnAnotherNode: false, completionLogSpine: false, localQueueOrphan: false, logNumberCollision: false, createdAt: row.createdAt, completedAt: row.completedAt,
      flags: [], secondary: [], hasAgentLog: true, log_path: row.log_path,
      agentReport: { status: row.reportStatus, summary, notes: '', source: 'result-file' }, summarySource: 'agent', verdictEvidenceSource: 'result-file-completion-report',
      verdictReason: shipped ? 'Integrated commit is reachable on the remote.' : row.verdict === 'partial' ? 'Agent reported a partial outcome.' : 'No commit was produced.',
      logExcerpt: null, treeDebt: { detected: 0, truncated: false, treeDebtStatus: 'clean', artifact: null },
      checks: { highFindings: 0, worstSeverity: null,
        semantic_diff: { source: 'semantic_diff', status: 'clean', outcome: 'clean', findingCount: 0, severity: null, didNotRun: false, disabledInSettings: false },
        presence_check: { source: 'presence_check', status: 'clean', outcome: 'clean', findingCount: 0, severity: null, didNotRun: false, disabledInSettings: false } },
      qa_enabled_date: sqlTime(60 * 24 * 30), qa_result: null,
    };
  }
  Q.makeCompletion = makeCompletion;
  Q.olderRows = olderRows;
  Q.completionsFor = (slug) => {
    const done = S.queue.items.filter((r) => r.project === slug && r.section === 'history');
    const all = [...done, ...(olderRows[slug] || [])];
    all.sort((a, b) => Date.parse(String(b.completedAt).replace(' ', 'T')) - Date.parse(String(a.completedAt).replace(' ', 'T')));
    return all.map(makeCompletion);
  };

  Q.publicRow = (r) => { const { commitShort, changedFiles, generated, ...rest } = r; return rest; };
  return Q;
  }
  const Q = S.Q || build();
  const publicRow = Q.publicRow;

  // ── routes ─────────────────────────────────────────────────────────────
  // "Queue position N" is counted per project over the runnable waiting rows, oldest first (src/queue-position-contract.js).
  function withPositions(rows) {
    const byProject = new Map();
    for (const r of rows) {
      if (r.status !== 'pending') continue;
      if (!byProject.has(r.project)) byProject.set(r.project, []);
      byProject.get(r.project).push(r);
    }
    const pos = new Map();
    for (const peers of byProject.values()) {
      peers.sort((a, b) => (Date.parse(a.createdAt.replace(' ', 'T') + 'Z') - Date.parse(b.createdAt.replace(' ', 'T') + 'Z')) || (a.queueRowId - b.queueRowId));
      peers.forEach((r, i) => pos.set(r.queueRowId, i + 1));
    }
    return rows.map((r) => {
      const out = publicRow(r);
      if (pos.has(r.queueRowId)) out.queueDisplay = { contract: 'eligible-waiting-v1', state: 'waiting', position: pos.get(r.queueRowId), label: `Queue position ${pos.get(r.queueRowId)}`, gate: null };
      return out;
    });
  }
  Q.withPositions = withPositions;
  const queueAll = () => ({
    items: withPositions(S.queue.items), capped: false, limit: 200, total: S.queue.items.length, activeOnly: false,
    dataVersion: S.queue.dataVersion, updatedAt: S.queue.updatedAt || iso(0), deltaEntryCount: 0, verdictIntegrityCount: 0,
  });
  fx['GET /queue/all'] = queueAll;
  fx['GET /queue/summary'] = () => {
    const start = sqlTime(U.minsSinceMidnight());
    const rows = S.queue.items.filter((r) => r.section === 'history' && r.verdict === 'shipped' && r.time >= start);
    const projects = cast.projects.map((p) => {
      const mine = rows.filter((r) => r.project === p.slug).map((r) => Number(r.promptNumber));
      return { projectName: p.project, slug: p.slug, color: p.color, count: mine.length, minPrompt: mine.length ? Math.min(...mine) : null, maxPrompt: mine.length ? Math.max(...mine) : null };
    }).filter((p) => p.count > 0);
    return { generatedAt: iso(0), total: rows.length, projects };
  };
  demo.route('GET', /^\/queue\/([a-z0-9-]+)$/, (ctx) => {
    const slug = ctx.match[1];
    if (!cast.bySlug[slug]) return [];
    return withPositions(S.queue.items.filter((r) => r.project === slug));
  });
  demo.route('GET', /^\/queue\/([a-z0-9-]+)\/(\d+)\/content$/, (ctx) => {
    const row = Q.find(ctx.match[2]);
    return row ? { id: row.queueRowId, content: promptContent(row) } : { __status: 404, __body: { error: 'not found' } };
  });
  demo.route('GET', /^\/api\/queue\/item\/(\d+)$/, (ctx) => { const r = Q.find(ctx.match[1]); return r ? publicRow(r) : { __status: 404, __body: { error: 'not found' } }; });
  demo.route('GET', /^\/api\/queue\/(\d+)\/live-message-status$/, () => ({ ok: true, supported: true, pending: false }));

  fx['GET /api/queue/ledger'] = () => S.queue.items
    .slice().sort((a, b) => b.queueRowId - a.queueRowId)
    .slice(0, 28).map((r) => ({ id: r.queueRowId, prompt_number: r.promptNumber, project: r.project, status: r.status, description: r.description }));

  fx['GET /api/daily-summary'] = () => {
    const start = sqlTime(U.minsSinceMidnight());
    const rows = S.queue.items.filter((r) => r.section === 'history' && r.time >= start);
    const projs = cast.projects.map((p) => {
      const mine = rows.filter((r) => r.project === p.slug);
      const nums = mine.map((r) => Number(r.promptNumber));
      const hourly = Array.from({ length: 24 }, (_, h) => mine.filter((r) => new Date(Date.parse(r.completedAt)).getHours() === h).length);
      return { name: p.project, color: p.color, count: mine.length, range: nums.length ? `#${Math.min(...nums)} - #${Math.max(...nums)}` : '', cost: null,
        fail: mine.filter((r) => r.verdict === 'failed').length, hours: Math.round(mine.reduce((a, r) => a + (r.elapsed || 0), 0) / 360) / 10,
        sparkline: [1, 2, 1, 3, 2, 4, 3, 2, 4, 3, 5, Math.max(1, mine.length)], hourly };
    }).filter((p) => p.count > 0);
    const total = rows.length;
    return { generatedAt: iso(0), window: 'day', scope: 'fleet', projects: projs,
      machines: [{ id: cast.nodeId, label: cast.nodeName, count: total, fail: rows.filter((r) => r.verdict === 'failed').length }],
      totals: { count: total, cost: null, hours: Math.round(rows.reduce((a, r) => a + (r.elapsed || 0), 0) / 360) / 10, success: rows.filter((r) => r.verdict === 'shipped').length, fail: rows.filter((r) => r.verdict === 'failed').length },
      delta: { count: 2, cost: null }, high30d: { count: 11, date: iso(60 * 24 * 9).slice(0, 10) }, high7d: { count: 9, date: iso(60 * 24 * 2).slice(0, 10) },
      highAllTime: { count: 14, date: iso(60 * 24 * 21).slice(0, 10) }, sourceElapsedMs: 42, milestoneCandidates: [],
    };
  };

  // /completions/:slug — list (?count=, ?search=, ?number=)
  demo.route('GET', /^\/completions\/([a-z0-9-]+)$/, (ctx) => {
    const slug = ctx.match[1];
    const p = cast.bySlug[slug];
    if (!p) return { entries: [], color: '#888888', colorIndex: 0, qa_enabled_date: null, external_entries: [], mcp_operations: [] };
    let entries = Q.completionsFor(slug);
    const number = ctx.url && ctx.url.searchParams.get('number');
    const search = ctx.url && (ctx.url.searchParams.get('search') || '').toLowerCase();
    const count = Number(ctx.url && ctx.url.searchParams.get('count')) || 100;
    if (number) entries = entries.filter((e) => String(e.number) === String(number));
    if (search) entries = entries.filter((e) => `${e.number} ${e.description} ${e.reportSummary}`.toLowerCase().includes(search));
    return { entries: entries.slice(0, count), color: p.color, colorIndex: p.colorIndex, qa_enabled_date: sqlTime(60 * 24 * 30), external_entries: [], mcp_operations: [] };
  });
  demo.route('POST', /^\/completions\/([a-z0-9-]+)\/refresh$/, () => ({ ok: true }));
})();
