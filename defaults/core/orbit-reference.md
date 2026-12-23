# Orbit Feature Registry - v7
_Canonical. Read-only. Last reconciled: Oct 16, 2026_
_Feature-entry content is frozen — append new features to `orbit-reference-delta.md`. The only in-place edits permitted here are Condensed one-liners and the reconciliation fold process._

## How to use this document
This is the **Tier 1 master index** of every confirmed-shipped Orbit feature - one tight entry each (what it does and where to find it, never how it's built, never a changelog). It is the always-loaded source of truth for what exists. Deep mechanics live in Tier 2 spec files (linked per entry, or marked "spec needed"); full prompt-by-prompt history lives in `COMPLETION_LOG.md` (Tier 3) and is never duplicated here. **Feature-entry content is frozen** — new shipped features go in `orbit-reference-delta.md` using the same entry schema and are folded in at the next reconciliation. The only edits permitted directly in this file are adding or updating an entry's optional Condensed one-liner and the reconciliation fold process itself.

## Reconciliation process

Reconciliation is curation, not concatenation. When folding `orbit-reference-delta.md` into this file:

1. For each delta entry, check whether it describes a genuinely new capability not already represented by an existing v[N] entry. If it's an iteration, improvement, or extension of an existing entry's capability, UPDATE that existing entry in place (revise the Summary, bump the cited #NNNN to the latest relevant prompt) — do not create a second entry for the same feature area.
2. Discard any delta entry that, on reflection, does not meet the delta file's append criteria (non-user-facing, cosmetic, or a bug fix restoring prior behavior) — these should not have been added, but if they were, they get dropped here rather than carried forward.
3. After folding in genuine new entries and updating iterated ones, clear every processed entry from `orbit-reference-delta.md`, leaving it empty except for the header/schema template.
4. Update "Last reconciled: [date]" at the top of this file.
5. If two or more delta entries describe the same underlying feature area shipped incrementally, consolidate them into ONE v[N] entry citing the most recent/most complete prompt — this file holds one tight entry per feature, never a changelog of every increment.
6. Review the optional Condensed one-liners on any folded or updated entries: refresh the Condensed line when an entry's Summary materially changes, and give a newly folded entry a Condensed line only if it belongs in the in-app Reference browser.

Entry schema: **UI location | MCP tool | Status (#prompt) | Summary | Condensed (optional) | Deep dive**. The `#NNNN` is the most relevant shipping prompt; iterated features cite the latest. Consolidated entries fold a feature's many ship-prompts into one canonical row. The optional `- **Condensed:**` one-liner is a plain-language summary that controls whether an entry appears in the in-app Reference browser — entries without it are intentionally omitted from that view.

---

## Queue & Approval

### Prompt Queue
- **UI location:** Pipeline panel; New Prompt button (Shift+N)
- **MCP tool:** `orbit_queue_prompt`, `orbit_queue_list`, `orbit_cancel_prompt`
- **Status:** Shipped (#8025)
- **Summary:** Per-project SQLite-backed queue (~/.orbit/queue.db) where prompts wait, one at a time, until the user approves them; prompts carry complexity:/model: routing tags, can use #XXXX/#NEXT placeholders that Orbit substitutes at dispatch, can be reprioritized, and orbit_queue_prompt returns a status snapshot with recent completion, active rows, and project code status. Each prompt claims a unique per-project number from an authoritative ledger that accounts for existing completion and Git evidence, never reuses orphaned assignments, revalidates and renumbers atomically at dispatch (repairing dependencies), refreshes after node bootstrap/primary selection, and fails closed when evidence cannot be inspected; a one-command out-of-band claim and Needs You surfacing cover Git-only prompt numbers, and Orbit-generated retries and relabels are recorded automatically. Automatic retries mint fresh suffixed rows like an operator re-queue, old terminal rows move to an archive that history readers still search, and the runner skips provider-saturated Antigravity prompts so later eligible prompts still launch.
- **Condensed:** Per-project SQLite queue where prompts wait one at a time until you approve; carries complexity/model routing tags and a per-project prompt number from an authoritative ledger.
- **Deep dive:** spec needed

### Approval gate & review
- **UI location:** Pipeline approval cards and action rows; Settings → Workflow / Model Tiers → Prompt Review
- **MCP tool:** none
- **Status:** Shipped (#8164)
- **Summary:** Nothing runs until approved; each complexity tier can Auto-review (GPT-5.6 Luna primary, Gemini Flash-Lite fallback, via configurable review and triage model ladders with fallback provenance), show a Manual reminder, or Skip. Deep Review is one compact always-visible action on every card state, opening a spacious accessible conversational modal with selectable findings, accept-all, retained-reviewer discussion (customizable reviewer/model/effort, including automated High/Ludicrous tiers) and a readable amended-prompt diff; its recommendations stay advisory until the user requests them, and discussion alone never amends the prompt. Apollo reviews score five prompt-text-only checks with evidence-backed PASS/FAIL rubric checks (search before verdict), may attach localized patches to optional findings that use the fused apply flow, can receive securely resolved source and project-context bundles, and offer a replay-safe Retry review after transport failures. Approval is bound to a receipt for the exact snapshotted prompt body, row, project and lineage, so later edits, retries, dependency changes and delegation cannot inherit an unverified approval; an approved prompt blocked by a dependency or hold stays approved and explains the hold. Per-project automatic approval needs native desktop confirmation and a separate opt-in, with audit records; a one-click human Bypass and an approval history/revocation panel are available.
- **Condensed:** Nothing runs until approved. Each complexity tier can auto-review (Luna with Flash-Lite fallback), show a manual reminder, or skip; Deep Review adds a conversational modal, and approvals are receipt-bound with history and revocation.
- **Deep dive:** `src/modules/pipeline.js`, `src/modules/retained-review.js`

### Prompt pre-check warning chips
- **UI location:** Pipeline card (awaiting approval)
- **MCP tool:** none
- **Status:** Shipped (#5660)
- **Summary:** A synchronous heuristic pre-check tags each queued prompt with amber chips for risks (large prompt, install commands, multi-part, wide file scope, mid-run input) without blocking approval; the Code Impact section can collapse in Basic mode while remaining expanded in Advanced mode, and Advanced cards collapse and expand per section. A threshold-based, configurable warning also appears before dispatch when a project has a significant uncommitted backlog, showing ignored-file-safe counts, the top affected paths and risk guidance, with a dismissal option.
- **Condensed:** Heuristic pre-check tags queued prompts with amber risk chips (large prompt, install commands, wide file scope) without blocking approval.
- **Deep dive:** spec needed

### Waiting-prompt dependencies & pre-approval
- **UI location:** Launchpad dependency notices; Pipeline waiting cards (`depends_on`)
- **MCP tool:** none
- **Status:** Shipped (#7919)
- **Summary:** depends_on: holds a prompt as waiting until its dependency ships; unapproved prompts with unmet dependencies stay in Launchpad with an informational wait notice, and approving moves them to Waiting with durable pre-approval (labelled Pre-approve), so they auto-run when the dependency clears. Users can edit dependency fields from the dashboard. Resolution uses durable shipped evidence even after queue-row pruning and fails safe into Waiting with a manual-review note when truth cannot be confirmed. Dependents are re-evaluated when a blocker reaches a terminal state, including across projects, with failed and cancelled blockers surfaced; an approved dependent launches when its dependency is partial but committed, keeps its original dependency owner through renumbering, and a waiting prompt whose baseline is already present can be released with a Recheck action.
- **Condensed:** Hold a prompt as waiting until its dependency ships; waiting cards can be pre-approved to auto-run when the dependency clears.
- **Deep dive:** spec needed

### Cross-project prompt dependencies
- **UI location:** Prompt editor / Pipeline waiting cards
- **MCP tool:** none
- **Status:** Shipped (#7561)
- **Summary:** Lets prompts depend on work in another project using `slug#number` references; cross-project dependencies are tracked as provenance only and are never pinned into the dependent project's repository baseline (same-project dependencies are pinned when required).
- **Condensed:** Chain prompts across projects with `slug#number` dependencies.
- **Deep dive:** spec needed

### Prompt pause-for-input (NEEDS_INPUT)
- **UI location:** Pipeline card (turns amber with question + response box)
- **MCP tool:** none
- **Status:** Shipped (#6826)
- **Summary:** A running prompt can pause to ask the user a question; Pipeline extracts and displays the question text, accepts an answer that resumes the already-approved queue row (the answer goes only into the continuation payload, never the stored prompt, and stale approvals offer re-approval instead of Retry), or lets the user dismiss the parked question while Orbit tears down the session and PID lock cleanly.
- **Condensed:** A running prompt can pause to ask you a question; answer to resume the approved row, or dismiss to tear the session down cleanly.
- **Deep dive:** spec needed

### Auto Validation
- **UI location:** Completions tab / focus rail
- **MCP tool:** none
- **Status:** Shipped (#6984)
- **Summary:** A lightweight post-completion pass checks the actual commit an agent produced (not a reconstructed twin) for ghost ships, unrelated changes, semantic drift, presence-check findings, and mandatory verification omissions, then labels the run Validated (Auto), Ghost Ship, Wrong Files, Auto Skipped, or an operator-review omission while preserving the shipped verdict. Investigations that produce non-code artifacts are not treated as defects. Exact operator-authored verification commands run in the isolated worktree with bounded evidence.
- **Condensed:** Post-completion pass checks the commit diff for ghost ships, unrelated changes, and drift, labelling the run Validated, Ghost Ship, Wrong Files, or Skipped.
- **Deep dive:** spec needed

### Prompt verification evidence and omission review
- **UI location:** Pipeline and Completions verification details; Needs You
- **MCP tool:** none
- **Status:** Shipped (#8163)
- **Summary:** Orbit runs exact operator-authored verification commands in isolated worktrees, records bounded evidence (output, exit status, duration), labels prose checks as operator-needed, and surfaces omitted mandatory verification for review without changing the shipped verdict. Implementation completeness and verification status are reported separately, so unresolved verification does not by itself make the implementation incomplete, and Needs You verification items can be answered by asking an agent or marking them yourself.
- **Condensed:** Keep exact verification evidence and review omissions without silently changing verdicts; resolve open checks by asking an agent or marking them yourself.
- **Deep dive:** `src/prompt-verification-runner.js`, `src/completion-report-integrity.js`, `src/completion-report-verification-reprompt.js`

### Stale-stash / pre-pull recovery
- **UI location:** Pipeline banner; Settings → Queue & Sessions
- **MCP tool:** none
- **Status:** Shipped (#1656, #2623)
- **Summary:** Before dequeue Orbit scans `git diff --check`, runs a guarded pre-prompt pull/stash, and on conflict pauses the project queue with a banner naming the project and affected files until the user re-scans.
- **Condensed:** Before dequeue Orbit scans git, runs a guarded pull/stash, and on conflict pauses the project queue with a banner until you re-scan.
- **Deep dive:** spec needed

### Restart-persistent queue pause
- **UI location:** Pipeline project controls; mobile Pipeline
- **MCP tool:** none
- **Status:** Shipped (#6806)
- **Summary:** Pauses and resumes each project's queue across restarts on desktop and mobile; paused state is visibly consistent across Status, Queue and the project sidebar, the manual global pause is the fleet-wide control only, and system-paused projects are reported separately with project-scoped counts and notices.
- **Condensed:** Pause a project's queue across restarts; global and system pauses are shown separately.
- **Deep dive:** spec needed

### Unqueue to Launchpad
- **UI location:** Pipeline queued-card actions
- **MCP tool:** none
- **Status:** Shipped (#7203)
- **Summary:** Moves a queued prompt back to Launchpad without cancelling it: the existing prompt row returns directly to Launchpad, keeping its prompt number and creating no draft or History entry.
- **Condensed:** Return a queued prompt to Launchpad without cancelling it.
- **Deep dive:** spec needed

### Edit pending queue prompts through MCP
- **UI location:** Pipeline prompt editor
- **MCP tool:** `orbit_edit_prompt`
- **Status:** Shipped (#8162)
- **Summary:** Edits pending queue prompts in place through MCP; a revised prompt is announced to the agent, shown to its owner as a revision, and no longer retried blindly on the superseded text.
- **Condensed:** Edit a pending queue prompt through MCP, with the revision visible to the agent and owner.
- **Deep dive:** spec needed

### Stop-running-prompt confirmation
- **UI location:** Pipeline → running prompt → Stop
- **MCP tool:** none
- **Status:** Shipped (#6807)
- **Summary:** Confirms before stopping a long-running prompt; the stop is operator-authorized and records truthful termination evidence.
- **Condensed:** Confirm before stopping a running prompt.
- **Deep dive:** spec needed

### Reviewer-suggested complexity bump
- **UI location:** Desktop and mobile prompt review cards
- **MCP tool:** none
- **Status:** Shipped (#5643)
- **Summary:** Applies a reviewer's suggested prompt-complexity increase from the review card.
- **Condensed:** Apply a reviewer's suggested complexity increase.
- **Deep dive:** spec needed

### Per-prompt effort override tag
- **UI location:** Prompt routing / Settings -> Model Tiers & Agents; Advanced-mode pending prompt cards
- **MCP tool:** none
- **Status:** Shipped (#8161)
- **Summary:** Prompt dispatch carries the resolved model-tier effort through to Claude and Codex spawn arguments, including Codex reasoning-effort config and Claude --effort where applicable; benchmark rows can also specify effort/tier per candidate, with verified effort mappings recorded in run metadata and shown in controls, history and verdict notices. Advanced-mode pending prompt cards show the effort chip.
- **Deep dive:** src/server.js, src/agent-cli-spawn.js

### Per-project paid verification opt-out
- **UI location:** Project settings
- **MCP tool:** Project settings MCP tools
- **Status:** Shipped (#6811)
- **Summary:** Lets each project opt out of paid LLM verification calls (`settings.paidLlmVerification` gates four paid call types, with audit logging).
- **Condensed:** Disable paid verification calls for a project.
- **Deep dive:** spec needed

### Concurrency and worktree capacity caps
- **UI location:** Project Settings → Queue and Sessions → Concurrency; project run configuration (worktree pool settings)
- **MCP tool:** none
- **Status:** Shipped (#7047)
- **Summary:** Set a project-specific maximum number of parallel agent sessions instead of using only the global limit (validated, resolved when dispatching, shown in diagnostics), and cap the number of run worktrees in link mode with a `maxWorktrees` limit (default 12) that is separate from pool-mode canary-slot limits; invalid values and mixed link/pool settings are rejected.
- **Condensed:** Override the parallel-session limit per project and cap link-mode run worktrees.
- **Deep dive:** spec needed

### Dependency-slot capacity strip
- **UI location:** Project window header; Slot Inspector; Pipeline cards
- **MCP tool:** none
- **Status:** Shipped (#8103)
- **Summary:** Shows every configured dependency-pool slot with its real lifecycle state; the Slot Inspector offers clear-stale-error and terminate-holders actions behind an in-app typed confirmation, blocked slots are resolvable from the UI, and repairing one project's slot is never blocked by another project's. Pipeline cards identify the owning slot and launch stage, and retryable pool blocks are visible in the queue.
- **Condensed:** See real dependency-pool capacity and ownership in the project and Pipeline views, and repair blocked slots from the Slot Inspector.
- **Deep dive:** `src/project-slot-capacity.js`

### Nested-parent project execution
- **UI location:** Pipeline execution for a registered project nested in a Git repository
- **MCP tool:** none
- **Status:** Shipped (#7990)
- **Summary:** Runs a registered project nested inside a larger Git repository from the repository's real Git root while keeping the agent's working directory, instructions, dependencies and completion identity within the registered project; commit and integration scope default to that project unless extensions are explicitly named.
- **Condensed:** Run projects nested inside a larger Git repository with commit scope kept to the project.
- **Deep dive:** spec needed

### Prompt-number correction repair dry-run
- **UI location:** MCP operator/developer surface
- **MCP tool:** `orbit_prompt_number_repair_dry_run`, `orbit_repair_bookkeeping`
- **Status:** Shipped (#6478)
- **Summary:** Inventories prompt-number surfaces and reports proposed renumber, void, suppress, and foreign corrections without mutating project state; an operator bookkeeping-repair tool (`orbit_repair_bookkeeping`) corrects project queue sequences and bookkeeping discrepancies left by failed or interrupted runs.
- **Condensed:** Preview historical prompt-number repairs before changing anything.
- **Deep dive:** `context/design-prompt-number-correction-ledger.md`

---

## Pipeline & History

### Pipeline panel
- **UI location:** Main window "All Projects" / per-project Pipeline
- **MCP tool:** `orbit_status`, `orbit_status_markdown`
- **Status:** Shipped (#8228)
- **Summary:** Live cross-project feed of staged/pending/running/completed/failed prompts in a fixed Launchpad, In Queue, Running order, with approve, cancel (including prompts of deleted projects, force- and bulk-cancel), retry, edit-and-approve, move-to-top, project-open shortcuts, real-time run timers, per-project queues, 25-item pagination with filter-aware resets, collapsible Launchpad, History and Cancelled sections, and click-to-expand cards. Every payload row appears in exactly one section (filters de-emphasize rather than hide), and the Errors view and counts use the same server-authoritative set of actionable failures; failed cards can be dismissed. Retry creates one safely fenced successor row (or retries in place) that keeps approval, dependency and artifact state, uses evidence-based classification that blocks unsafe possible-work requeues, and treats a guard_dead refusal as a distinct retryable failure. Launch preflights are row-scoped, so one blocked row keeps its reasons without stopping another eligible row; provisioning failures escalate after two attempts into Needs You. History can show completed prompts from completion records even when no queue row remains, Needs Attention View actions open the matching row in the Needs You recovery panel, and the untracked-directories warning shows readable sizes and LFS/junction/internal/incomplete labels.
- **Condensed:** Live cross-project feed of prompts in fixed Launchpad / In Queue / Running order with approve, cancel, retry, edit-and-approve, pagination, and real-time run timers.
- **Deep dive:** spec needed

### Live Pipeline state counts
- **UI location:** Pipeline header; mobile Pipeline header
- **MCP tool:** none
- **Status:** Shipped (#5767)
- **Summary:** Shows live Launchpad, Queue, and Running counts on desktop and mobile; Running placement, counts and IN FLIGHT badges derive from live sessions, with verifying and finalizing rows in their own group.
- **Condensed:** See live Launchpad, Queue, and Running counts.
- **Deep dive:** spec needed

### Needs Attention pipeline surface
- **UI location:** Pipeline → Needs Attention
- **MCP tool:** none
- **Status:** Shipped (#7027)
- **Summary:** Automatically collects pipeline rows that did not cleanly ship (incomplete, failed, partial or otherwise unresolved) into one focused surface for operator follow-up, complementing the per-row recovery and disposition actions while preserving each row's original outcome.
- **Condensed:** One place to follow up on every pipeline row that did not cleanly ship.
- **Deep dive:** spec needed

### Needs Review disposition actions
- **UI location:** Pipeline → Needs Review card
- **MCP tool:** none
- **Status:** Shipped (#8001)
- **Summary:** Lets users mark a run shipped, re-queue it, or dismiss it with inline Git evidence; superseded cards are labeled honestly with completed-elsewhere evidence and View evidence / Re-queue / Dismiss actions, PARTIAL cards explain the outcome and next steps with Apollo outcome checks and confirmed manual resolution to Shipped, and dismissal persists across polls and restarts, including for Partial history cards that have no local queue record. Needs Review runs are auto-triaged through an escalation ladder (deterministic script, then Apollo judgment, then frontier-model escalation) with PWA recommendations and audit history.
- **Condensed:** Resolve Needs Review and Partial runs with Git-backed actions and persistent dismissal.
- **Deep dive:** spec needed

### Needs You dismissal
- **UI location:** Pipeline → Needs You cards
- **MCP tool:** none
- **Status:** Shipped (#8001)
- **Summary:** Lets users dismiss every admitted Needs You item, including rowless Partial cards; dismissals are non-destructive, reappear when the item's signature changes, and are recorded in Reference.
- **Condensed:** Dismiss admitted Needs You items after review.
- **Deep dive:** spec needed

### Pipeline scroll flight recorder
- **UI location:** Diagnostics (`Ctrl+Shift+D`) → Pipeline Scroll Trace
- **MCP tool:** none
- **Status:** Shipped (#6799)
- **Summary:** Operators can capture a bounded, correlated Pipeline scroll trace with renderer/server activity, incident markers, rotating trace files, and ranked likely-cause diagnosis; flight-recorder crash reports also attribute in-flight requests and retain the worst lag.
- **Condensed:** Capture and diagnose fast-scroll failures with a bounded Pipeline trace.
- **Deep dive:** `src/modules/pipeline-scroll-flight-recorder.js`, `src/flight-recorder.js`

### Completions Log & raw logs
- **UI location:** Project window → Completions tab; "View Raw Log" modal
- **MCP tool:** `orbit_get_completions`, `orbit_get_completion_full`, `orbit_register_completion`
- **Status:** Shipped (#7931c)
- **Summary:** Per-project completion audit trail (prompt #, description, commit, model, notes) with live-refresh, collision-safe suffixed entries, inline verification findings, and raw stdout/stderr transcripts under logs/prompts/ viewable inline, with long runs falling back to a PTY/clean-log replay rather than an empty log. Completion-log verdicts are authoritative across the queue, projections, history and grace windows through an additive completion ledger; COMPLETION_LOG.md can be backfilled from that projection, and `orbit_register_completion` registers completions with collision suffixing, backups and transactional numbering, including for direct (non-queued) sessions that receive a prompt number.
- **Condensed:** Per-project completion audit trail (prompt #, commit, model, notes) with inline verification findings, raw stdout/stderr transcripts, and registration of direct-session completions.
- **Deep dive:** Tier 3 — `COMPLETION_LOG.md`

### Full completion-history search
- **UI location:** Project window → Completions → Search
- **MCP tool:** none
- **Status:** Shipped (#5641)
- **Summary:** Searches the complete server-side completion history instead of only loaded entries.
- **Condensed:** Search the complete completion history.
- **Deep dive:** spec needed

### UI Visual-Evidence Contract
- **UI location:** Completions view / Pipeline (`missing_visual_evidence` flag)
- **MCP tool:** `orbit_get_completions`
- **Status:** Shipped (#8021)
- **Summary:** UI-changing coding prompts require a visual-verification artifact or concrete skip reason; completion data raises a structured warning when shipped UI work lacks valid evidence, without burdening backend-only work. Sweep's default surface map and generated target registries are recognized when judging evidence.
- **Condensed:** UI-changing runs must supply visual proof or a concrete skip reason; missing proof is flagged in completions.
- **Deep dive:** context/run-notes/prompt-4719-ui-visual-evidence-contract.md

### Verdict integrity scanner
- **UI location:** Patterns panel warning; `context/audits/verdict-integrity-latest.md`; status at `~/.orbit/verdict-integrity-status.json`
- **MCP tool:** none
- **Status:** Shipped (#4756)
- **Summary:** A nightly read-only scan of recent completion verdicts across registered projects compares completion-log verdicts with repository history, flags false-fail records (real tagged non-chore commits exist) and ghost records (commit hashes absent), and writes an audit report and status file; a nonzero disagreement count raises a Patterns-panel warning for operator review.
- **Condensed:** Nightly scan flags completion verdicts that disagree with repository history.
- **Deep dive:** spec needed

### Run Diary
- **UI location:** Agent interaction sidebar / run-specific dashboard; mobile project cards and Pipeline; CLI `node scripts/register-diary.mjs --project <slug> --run-id <id>`
- **MCP tool:** `orbit_register_diary`
- **Status:** Shipped (#5866a)
- **Summary:** An append-only diary and feedback channel for a run. For a queued run, steer the active agent with direct human input while it works. For terminal or side-project work that never enters the queue, register a diary yourself from the CLI or MCP: Orbit returns the run ID, the project-relative diary and feedback paths, and the complete instruction block to paste into that agent's context. Registration uses the project's configured `diary.path`; re-registering an existing run reports `already-exists` and leaves its files untouched. The diary view has a toolbar (refresh, open in new window, PDF export of the selected run), updates live over a reconnecting stream, is reachable on mobile from project cards and running/completed Pipeline cards with deep links, and can be shared through expiring, revocable read-only links.
- **Condensed:** Send direct feedback to steer a running agent, register a diary for terminal runs, and share a run diary through expiring read-only links.
- **Deep dive:** `context/diary-external-registration.md`

### History sidebar (Activity panel)
- **UI location:** Right-rail History/Activity panel
- **MCP tool:** none
- **Status:** Shipped (#2251, #2252, #2496)
- **Summary:** Day/Week/Custom hero stat + multi-line chart, per-project ranking with plot toggles, a kind-filtered activity feed, an all-time weekly record badge, and CSV/JSON/Markdown range exports.
- **Condensed:** Day/Week/Custom hero stat + chart, per-project ranking, kind-filtered activity feed, all-time weekly record, and CSV/JSON/Markdown exports.
- **Deep dive:** spec needed

### Daily Summary modal
- **UI location:** "Daily Sum" button in All-Projects pipeline header
- **MCP tool:** none
- **Status:** Shipped (#7194)
- **Summary:** Three-tab (Numbers / Story / Timeline) recap of the local calendar day — KPI grid + sparklines, an AI-generated narrative, and a per-project activity heatmap — with a Local/Fleet toggle to switch between this machine's activity and fleet-wide activity.
- **Condensed:** Three-tab (Numbers / Story / Timeline) recap of the day — KPI grid + sparklines, an AI narrative, and a per-project heatmap, switchable between Local and Fleet.
- **Deep dive:** spec needed

### Notifications bell
- **UI location:** Dashboard titlebar bell
- **MCP tool:** none
- **Status:** Shipped (#6800)
- **Summary:** Actionable-by-default feed (failures, stuck/ghost prompts, deploy/QA failures, queue-paused) with project + prompt numbers; a "Show all events" toggle reveals the full feed. Server-unreachable outages raise one immediate in-place warning with a single recovery notice.
- **Condensed:** Actionable-by-default feed (failures, stuck/ghost prompts, deploy/QA failures, queue-paused, server outages) with project + prompt numbers.
- **Deep dive:** spec needed

### Recoverable toast history
- **UI location:** Titlebar → Notifications
- **MCP tool:** none
- **Status:** Shipped (#5946)
- **Summary:** Preserves every toast in a recoverable history with its original text.
- **Condensed:** Revisit dismissed toast notifications.
- **Deep dive:** spec needed

### Diagnostics panel & metrics
- **UI location:** `Ctrl+Shift+D` (docked/overlay panel)
- **MCP tool:** none
- **Status:** Shipped (#1966a, #1968, #1981b, #6880)
- **Summary:** Live System Load / Project Growth / Largest Dirs metrics with anomaly tinting (e.g. worktree-count alerts), section copy + JSON export, resizable docking. A pressure view adds cached server-pressure scoring, a dashboard load bar, red approval warnings, pressure transition history, and the top three event-loop offenders with attributed advice so overload is visible before failures.
- **Condensed:** Live System Load / Project Growth / Largest Dirs metrics with anomaly tinting, server-pressure scoring and event-loop offenders, section copy + JSON export, resizable docking.
- **Deep dive:** spec needed

### Renderer crash logger
- **UI location:** Startup crash banner
- **MCP tool:** none
- **Status:** Shipped (#4953)
- **Summary:** Unhandled renderer errors/rejections are written to `~/.orbit/renderer-crash.log` and replayed in a banner on next startup — no DevTools needed; the replayed previous-crash banner can be dismissed persistently while active crash panels cannot.
- **Deep dive:** spec needed

### Audit Center
- **UI location:** Sidebar → Audits; Docs tab `audits/` subfolder
- **MCP tool:** none
- **Status:** Shipped (#949-era; ongoing)
- **Summary:** Severity-banded list + keyboard triage of diagnostic audit reports, with a structured detail view (verdict, flaws, "Orbit's proposed fix") and one-click "Queue this fix". At submission Orbit asks whether a prompt is an audit and passes the same classification to the executing session.
- **Condensed:** Severity-banded list + keyboard triage of diagnostic audit reports, with verdict/flaws/proposed-fix detail and one-click Queue this fix.
- **Deep dive:** spec needed

---

## Git, Recovery & Publication

### Canonical checkout health and prompt outcome ownership
- **UI location:** Dashboard health banner; Needs You; Pipeline prompt cards; Errors tab
- **MCP tool:** none
- **Status:** Shipped (#7970)
- **Summary:** Orbit names canonical checkout drift across configured projects (including three distinct ways the active checkout can be broken), isolates unhealthy peers from healthy ones, and keeps environment drift in Needs You while prompt-owned push, partial, and verification outcomes stay on their Pipeline cards with truthful lower-bound coverage. Cards distinguish what actually ran, what reached the integration target, and what verification evidence proved; Partial cards explain five evidence-derived outcomes with one primary action and no harmful retry when saved work exists. A prompt with a reachable landed commit but an agent-reported Partial stays Partial (original report, missing scope and verification kept separate), while a containment reconciler corrects stale Partial or awaiting-push labels once the work is proven contained in master (patch-equivalence for cherry-picked twins; hourly, with a dry-run). The Errors tab honors the git-reconciled ship verdict and offers a manual recheck, byte-verified Orbit-owned files are shown apart from user-run files, and read-only divergence checks appear when shipping-evidence layers disagree. Canonical checkouts reject direct agent commits, provision MCP worktree sessions and fast-forward attached worktrees; dev launch syncs Orbit's own canonical checkout to origin (salvaging local work to branches, marking a failed sync) and restarts once when loaded source changes. Truth-surface checks proceed-and-record rather than block, and operator messages suppress contradictory alarms. A Git-truth reconciliation service continuously compares run verdicts with the canonical repository tip and corrects drift through CAS-enforced writes with durable correction events.
- **Condensed:** See canonical checkout drift in the banner and environment issues in Needs You; prompt-owned outcomes stay on their Pipeline cards with separate run, integration and verification truth.
- **Deep dive:** `context/audits/checkout-health-7096.md`, `src/canonical-checkout-health.js`, `src/needs-you.js`

### Integration-content status
- **UI location:** Pipeline and Completions prompt rows
- **MCP tool:** none
- **Status:** Shipped (#7080)
- **Summary:** Shows whether every commit owned by a finished prompt reached the integration target by content, distinguishing proven missing work from inconclusive replay.
- **Condensed:** See whether finished prompt work reached integration, with missing and inconclusive states distinct.
- **Deep dive:** `src/integration-content-audit.js`, `scripts/audit-integration-content.mjs`

### Immediate integration publication settlement
- **UI location:** Pipeline → terminal run outcome
- **MCP tool:** none
- **Status:** Shipped (#8048)
- **Summary:** A remotely confirmed integrated commit or equivalent patch settles durable push state and canonical Shipped status in one transaction (an "already on upstream" result counts as success, and settlement only follows verified canonical ancestry), while failed publication and conflicts remain explicit. Verified committed-but-unintegrated work shows as PENDING_INTEGRATION with an Integrate & Push action rather than Partial; an integrated but unpublished run commit settles as INTEGRATED_NOT_PUBLISHED; a run branch that cannot fast-forward can have every commit integrated; rejected pushes are reconciled against the commit that actually became reachable; transient isolated-run integration failures retry on a bounded, pause-aware schedule; and publication is serialized per repository.
- **Condensed:** Settle integrated work with truthful publication and conflict states, with Integrate & Push for committed-but-unintegrated runs.
- **Deep dive:** `src/worktree-run-integration.js`, `src/repository-publication-queue.js`, `src/server.js`

### Failed-ship audit
- **UI location:** Needs You → Failed row has integrated work; API audit endpoint
- **MCP tool:** none
- **Status:** Shipped (2026-08-19)
- **Summary:** Re-audits recent terminal failed rows whose verified work is provably on the canonical branch and flags them for operator review without rewriting verdicts.
- **Condensed:** Find failed rows whose work integrated despite the recorded failure.
- **Deep dive:** `src/failed-ship-audit.js`

### Publication repair doors
- **UI location:** Pipeline recovery cards / Git status; Needs You
- **MCP tool:** none
- **Status:** Shipped (#6311)
- **Summary:** Provides operator recovery actions for every parkable publication and reachability state, covering all five known stranded states with automatic repairs and confirmed Mark shipped and Cancel actions for blocked or stuck rows. Finalizing-blocked integrations appear in Needs You with self-contained conflict evidence and actions to retry, supersede, or review the preserved branch (superseding does not falsely mark the work shipped); recovery-apply actions refuse to run beside a live run in the same project or on an unclean worktree.
- **Condensed:** Recover parkable publication and reachability states from the UI.
- **Deep dive:** spec needed

### Canonical dependency guard recovery
- **UI location:** Dependency-integrity notification; external MCP
- **MCP tool:** `orbit_rearm_dependency_guard`
- **Status:** Shipped (#7031)
- **Summary:** Keeps queueing and read-only inspection available during a dependency-integrity trip, retries transient reads, halts dispatch centrally (not as per-project retry storms) on real canonical damage, and re-arms only after two clean inspections or a localhost-only per-project operator reset after fresh verification; worktree deletion refuses targets inside the canonical checkout.
- **Condensed:** Recover a tripped dependency guard without hiding queue or read-only access.
- **Deep dive:** `src/canonical-dependency-integrity.js`, `src/routes/dependency-integrity.js`

### Dirty-pull recovery actions
- **UI location:** Project window → Git tab
- **MCP tool:** none
- **Status:** Shipped (#6007)
- **Summary:** Offers safe recovery actions when a Git pull is blocked by dirty work: contextual Git-tab actions, an explicit stash-all, pull and transactional-restore flow, and persistent commit-or-discard guidance that names the blocking files and preserves the Git output.
- **Condensed:** Recover safely when dirty work blocks a Git pull.
- **Deep dive:** spec needed

### Recovery-ref discovery
- **UI location:** Pipeline failed/partial card
- **MCP tool:** none
- **Status:** Shipped (#6011)
- **Summary:** Shows recovery-ref links when a run leaves work without a normal commit, with a guarded review-only apply that checks refs, diffs against HEAD, blocks dirty target paths, and never commits or pushes.
- **Condensed:** Find and review recoverable work when a run leaves no normal commit.
- **Deep dive:** spec needed

### Unreachable local-commit warning
- **UI location:** Project window → Git tab / project status; Needs You
- **MCP tool:** none
- **Status:** Shipped (#6194)
- **Summary:** Warns, via dismissible Needs You alarms, when local project commits are absent from the reachable remote and provides recovery guidance; explicitly local-only projects are exempt.
- **Condensed:** Find local commits that are not reachable from the remote.
- **Deep dive:** spec needed

### Git stash inventory
- **UI location:** Project window → Git tab
- **MCP tool:** none
- **Status:** Shipped (#6310)
- **Summary:** Lists the project's Git stashes with age, Apply and confirmed Drop actions, an empty state, and navigation into stale-stash recovery.
- **Condensed:** Inspect, apply, or drop Git stashes from the project Git tab.
- **Deep dive:** spec needed

### Commit quarantine review, assessment and auto-triage
- **UI location:** Project Window → Git / Version Control → commit-quarantine review modal; Pipeline commit-quarantine recovery state
- **MCP tool:** `orbit_apollo_assess`
- **Status:** Shipped (#5769)
- **Summary:** Quarantined commits are reviewed with clear context, concurrent-file warnings, collapsed classification details and a non-destructive recovery as the primary action. Server-injected evidence and a direct handoff let Apollo assess a quarantine before review, and auto-triage silently resumes provably safe cases and pauses only when defensible evidence requires operator review, with an explainable review state.
- **Condensed:** Review quarantined commits safely, get an Apollo assessment, and let provably safe cases resume automatically.
- **Deep dive:** spec needed

### Run-work salvage
- **UI location:** Pipeline recovery cards / Git commit-guard outcomes; Pipeline pool-slot management
- **MCP tool:** none
- **Status:** Shipped (#6267)
- **Summary:** When a commit guard blocks a run whose changed files are safely attributable, Orbit automatically salvages whole files by pathspec (recovering a poisoned index, refusing foreign-index situations, verifying the resulting commit), and before a dependency-pool slot is reset or reused it commits staged and unstaged tracked work to a salvage branch linked to the previous run so uncommitted work is not lost.
- **Condensed:** Automatically salvage attributable or uncommitted run work instead of leaving it stranded.
- **Deep dive:** spec needed

### Pull-request list and guarded merge
- **UI location:** Project window → Git tab
- **MCP tool:** none
- **Status:** Shipped (#5732)
- **Summary:** Lists open pull requests and provides a confirmed, queue-aware merge action that validates against GitHub fresh and only fast-forwards local checkouts.
- **Condensed:** Review open pull requests and merge them through a guarded action.
- **Deep dive:** spec needed

### Build history from git
- **UI location:** First-launch project discovery; project setup / project Git settings; Git bootstrap controls and MCP
- **MCP tool:** Git bootstrap/reconciliation MCP tool
- **Status:** Shipped (#5731)
- **Summary:** Bootstraps visible project history from existing Git commits and can discover and adopt an existing local Git repository read-only (no init or commits; fresh scaffolds protected; remote captured without embedded credentials). Bootstrap and reconciliation parse history deterministically, persist state, protect prompt-number counters, handle rewritten history and provide dry-run attestations before any mutation.
- **Condensed:** Start project history from existing Git commits and adopt existing repositories safely, with dry-run reconciliation.
- **Deep dive:** spec needed

### Optional private GitHub backup
- **UI location:** New Project completion / Project Settings; onboarding
- **MCP tool:** none
- **Status:** Shipped (#5764)
- **Summary:** Creates an optional private GitHub backup (private repositories only, credentials protected during pushes, with preflight checks and crash-safe recovery), offered after project creation, from onboarding, and in Project Settings.
- **Condensed:** Create a private GitHub backup when you choose.
- **Deep dive:** spec needed

### Commit & Push Credentials Guard
- **UI location:** Project Window → Git / Version Control
- **MCP tool:** none
- **Status:** Shipped (#5705)
- **Summary:** Scans tracked paths and enforces staging guards to prevent accidental authentication-token leakage during commits and pushes; oversized content is scanned in chunks, unknown scan results are distinguished from confirmed secrets with reason-specific quarantine evidence, and partial staging is transactional so allowed changes survive without corrupting the index.
- **Condensed:** Scans staged project files and blocks commits or pushes that could leak credentials.
- **Deep dive:** spec needed

### Destructive Command Guard
- **UI location:** Agent session command interception / local CLI hooks; first-launch onboarding protection setup; Settings → Setup → CLI providers → Destructive command protection
- **MCP tool:** none
- **Status:** Shipped (#5926)
- **Summary:** Intercepts destructive shell commands before they execute across supported agent CLIs (including Antigravity through a fail-closed PreToolUse hook bridge); an agent session can report the attempted command as blocked. Onboarding offers an opt-in install of a pinned version with hooks for detected agents and visibly explains skipped or failed installs, and the Setup settings page shows agent detection, version and hook status with install and repair actions that guarded prompts can link to.
- **Condensed:** Blocks destructive shell commands before supported coding agents execute them; install, check, or repair it from onboarding or Settings → Setup → CLI providers.
- **Deep dive:** spec needed

---

## Coordinator Mode (parallel multi-phase builds)

_Built end to end on both layers (decompose, gated phased subtasks, integration branch with integration QA, Gate 1 and Gate 2), and the shared substrate for Benchmark agentic runs and Security Mode._

### Coordinator decompose + Gate 1/Gate 2
- **UI location:** Coordinator top-row mode / Coordinator panel; Decompose button
- **MCP tool:** `orbit_decompose`
- **Status:** Shipped (#7928)
- **Summary:** Breaks a high-level task into parallel phased subtasks, each in its own git worktree, with Gate 1 plan/cost approval (Review plan cards on the Pipeline, atomically linked to the spawning row, auto-navigating only when the coordinator is live-ready), advisor review, per-subtask complexity/model routing, keyword/structure confirmation guards (parked ambiguity confirmations can be answered from the Pipeline card), configurable per-subtask retry ceilings with exhausted-subtask reasons, restart-resume reconciliation, and Gate 2 review before anything reaches the main branch. Subtasks cannot push or integrate directly: the subtask contract forbids it and server-side publication guards refuse subtask pushes, including `--no-verify`.
- **Condensed:** Breaks a task into parallel phased subtasks, each in its own git worktree, with Gate 1 plan/cost approval, per-subtask model routing, and Gate 2 review before merge.
- **Deep dive:** `context/coordinator-mode.md`

### Coordinator Gate 2 — Apollo verification
- **UI location:** Gate 2 "Ready to Merge" banner → Apollo Verification panel
- **MCP tool:** none
- **Status:** Shipped (#7060)
- **Summary:** Before merge, Apollo mechanically verifies each subtask's claims against the actual diff (deterministic git/grep layer + one interpretive Flash call); divergences expand with Investigate / Accept / Send-back actions, and Apollo finding decisions persist immediately, independent of prompt-patch updates.
- **Condensed:** Before merge, Apollo mechanically verifies each subtask's claims against the actual diff; divergences expand with Investigate / Accept / Send-back.
- **Deep dive:** `context/coordinator-mode.md`

### PTY-faithful Coordinator output
- **UI location:** Coordinator → running subtask output
- **MCP tool:** none
- **Status:** Shipped (#5595)
- **Summary:** Streams Coordinator subtask output with terminal-faithful PTY rendering.
- **Condensed:** See Coordinator output with terminal-faithful rendering.
- **Deep dive:** spec needed

---

## Apollo (built-in AI co-pilot)

### Apollo window & context injection
- **UI location:** Floating always-on-top Apollo window (titlebar Apollo pill)
- **MCP tool:** `orbit_chat_send` (Apollo is also an MCP client)
- **Status:** Shipped (#8152)
- **Summary:** Lightweight, always-available assistant that knows your projects live via the Orbit MCP server (loads AI_README, recent completions, active queue on open) through a broad read-only native tool schema, with visible tool arguments and elapsed time on tool cards; Observatory visual system with live status pills. Agent handoffs carry underlying evidence rather than a presented diagnosis, mobile Apollo can run read-only on-demand project lookups without auto-injecting CLAUDE.md or the completion log, and a separate private Live conversation lives in the same window (see Apollo Live). Covered by the Sivants subscription.
- **Condensed:** Always-available assistant that knows your projects live via MCP (loads README, recent completions, active queue on open), with a private Live conversation. Covered by the Sivants subscription.
- **Deep dive:** spec needed

### Apollo included Luna model
- **UI location:** Apollo footer and Mobile PWA Apollo header
- **MCP tool:** none
- **Status:** Shipped (#7121)
- **Summary:** Apollo identifies the Sivants-included GPT-5.6 Luna model without offering a separate model selector (no picker in the footer, Preferences or mobile); Agent Sessions continue to report their own agent and model.
- **Condensed:** Apollo uses the included Luna model while Agent Sessions report their own model.
- **Deep dive:** `context/audits/audit-041-apollo-is-luna.md`

### Apollo Action system
- **UI location:** Inline in Apollo transcript (status/result cards, confirmation cards)
- **MCP tool:** none (Apollo emits `[ACTION:...]` markers)
- **Status:** Shipped (#1190a, #1222, #2536)
- **Summary:** Apollo executes real Orbit operations (generate image, read file, queue prompt, open panel, embed icons, run git via orbit_exec_shell) via intercepted action markers, with confirmation cards for high-complexity/destructive actions plus dismiss and auto-resolve states for completed or expired cards.
- **Condensed:** Apollo runs real Orbit operations (generate image, queue prompt, open panel, run git) via action markers, with confirmation cards for destructive actions.
- **Deep dive:** spec needed

### Apollo conversation sidebar, persistence & handoff
- **UI location:** Apollo left sidebar; "Hand off" button; context fill bar
- **MCP tool:** none
- **Status:** Shipped (#7243)
- **Summary:** Server-side SQLite conversation history (survives restart, cleared on sign-out) with search/star/rename, folders, persisted collapse state, provider/model footer, lifecycle event cards, a context-fill meter, and a handoff flow that generates a recap for a fresh conversation. Agent Sessions get context-aware handoff: Orbit watches context, offers a handoff, the current agent writes it, and a new session resumes it from a pointer marked as sent by the previous session, with any supported agent and mobile viewer parity; Apollo handoffs for quarantine, stale-stash and merge-conflict fallbacks receive bounded diff evidence packs and stay advise-only.
- **Condensed:** Server-side conversation history (survives restart) with search/star/rename, folders, a context-fill meter, and handoff flows that recap into a fresh chat or Agent Session.
- **Deep dive:** spec needed

### Apollo Preferences & Memory panels
- **UI location:** Apollo → Preferences / Memory inline panels
- **MCP tool:** none
- **Status:** Shipped (#2266, #2316/#2327)
- **Summary:** Inline panels for model selection (concrete variants - subscription + BYOK), personality/thinking level, event-card settings, Apollo queue-list collapse preference, and full editable saved memory.
- **Condensed:** Inline panels for model selection, personality/thinking level, event-card settings, and full editable saved memory.
- **Deep dive:** spec needed

### Apollo Voice (push-to-talk + spoken replies)
- **UI location:** Apollo footer mic; Preferences → Voice; mobile
- **MCP tool:** none
- **Status:** Shipped (#6328)
- **Summary:** Push-to-talk and hands-free "Continuous" voice with Web-Speech/Whisper transcription and optional spoken replies (ElevenLabs "James", system-voice fallback, with mobile falling back to native device speech when ElevenLabs fails), including full mobile support and barge-in.
- **Condensed:** Push-to-talk and hands-free voice with Whisper transcription and optional spoken replies (ElevenLabs, system-voice fallback), including mobile + barge-in.
- **Deep dive:** spec needed

### Apollo Artifacts panel
- **UI location:** Apollo right rail (Ctrl/Cmd+Shift+A)
- **MCP tool:** none
- **Status:** Shipped (#2354, #2359, #2365)
- **Summary:** Collapsible panel holding Apollo's generated artifacts — live setup checklist, auto-extracted long-reply documents (drag-out as `.md`), and generated images (preview, save-to-project).
- **Condensed:** Collapsible panel holding Apollo's artifacts — live setup checklist, auto-extracted long-reply docs (drag out as .md), and generated images.
- **Deep dive:** spec needed

### Apollo Chat Attachments
- **UI location:** Apollo window → chat input
- **MCP tool:** none
- **Status:** Shipped (#3251)
- **Summary:** Apollo accepts up to four dropped or pasted image/PDF files, shows removable previews above the input, and sends ready attachments to supported Gemini models with the user message. The input blocks submission while files are encoding and warns when the selected model cannot accept attachments.
- **Condensed:** Accepts up to four dropped/pasted image or PDF files with removable previews, sent to supported Gemini models with your message.
- **Deep dive:** spec needed

---

## Apollo Live

### Apollo Live
- **UI location:** Apollo window → Live conversation; Apollo Live companion window (own taskbar entry); panel tabs Meeting / Review / Settings
- **MCP tool:** none
- **Status:** Shipped (#8220)
- **Summary:** A private Live conversation separate from ordinary Apollo chat, with goal editing, scoped evidence, reviewed proposals and session-bound stop recovery; Live cannot dispatch ordinary Chat or outward actions. It runs in a dedicated independent window (own taskbar entry, bounds and pinning) with an Orbit-themed responsive panel for meeting-draft review (preview, edit, filter, revision safeguards), provider, Recall-region and included-time controls, and with consent proactively offers private, evidence-grounded meeting suggestions from a meeting goal and curated knowledge of a selected project (at most one read-only lookup and two model calls per turn, each recorded). Claude, Codex and Grok Build agents can connect to Apollo Live.
- **Condensed:** A private Live meeting assistant in its own window: goal-aware, evidence-grounded suggestions for local review, with Claude, Codex and Grok Build connectable.
- **Deep dive:** spec needed

---

## Sessions workspace

### Sessions workspace mode
- **UI location:** Orbit canvas → Sessions mode
- **MCP tool:** none
- **Status:** Shipped (#7927b)
- **Summary:** A top-level Sessions mode, alongside Image Studio, Coordinator and Benchmark, turns the Orbit canvas into an agent workspace.
- **Condensed:** A top-level Sessions mode that turns the canvas into an agent workspace.
- **Deep dive:** spec needed

### Structured Agent Sessions
- **UI location:** Apollo → Agent Session chrome and conversation edge; Apollo → Preferences
- **MCP tool:** none
- **Status:** Shipped (#8158)
- **Summary:** Shows the answering model and effort, provides leased model/effort controls from a validated curated catalogue (ordered fallbacks, provider filters, refresh without restart; Claude Code default first), derives context limits from the stream, and adds keyboard-reachable turn navigation colored only by measured context consumption. Sessions can be named and collapsed from the sidebar, launches honor the selected model and report mismatches with the model and account in the footer, and Grok and OpenCode sessions get an ACP-backed conversation view with raw terminal output as an optional view.
- **Condensed:** Control and navigate structured Agent Sessions using measured stream state.
- **Deep dive:** `src/agent-sessions/session-controls.js`, `src/modules/agent-session-conversation.js`, `context/specs/apollo-agent-sessions-ui-spec-v2.md`

### Unified sidebar row actions
- **UI location:** Apollo sidebar → chat or agent-session row → right-click or `···`
- **MCP tool:** none
- **Status:** Shipped (#7212)
- **Summary:** Chat and agent-session rows share keyboard-accessible actions for opening, ordering, pinning, renaming, grouping, archiving, ending running sessions, and an explicit Delete; project-group headers outrank their rows in ordering, archived conversations are reached as a view, and archived sessions can return through the coding agent's saved memory without exposing vendor identifiers.
- **Condensed:** Manage chat and agent-session rows from one keyboard-accessible actions menu.
- **Deep dive:** `src/dashboard.html`, `src/routes/agent-sessions.js`

### Session recording default
- **UI location:** Agent Sessions / recording settings
- **MCP tool:** none
- **Status:** Shipped (#7000)
- **Summary:** Choose once, before any Session is recorded, whether the session-recording default applies per project or globally.
- **Condensed:** Pick per-project or global session recording before recording starts.
- **Deep dive:** spec needed

---

## Orbit Chat (multi-provider planner)

### Orbit Chat panel
- **UI location:** Main dashboard Chat panel
- **MCP tool:** `orbit_chat_send`
- **Status:** Shipped (#2.0 / 3.x)
- **Summary:** Full multi-provider conversation (Anthropic, Google, OpenAI, local) with history, per-message cost, mid-conversation model switching, project-context injection, and "Save to Docs" from any message — the planner counterpart to Apollo's operational co-pilot.
- **Condensed:** Full multi-provider conversation (Anthropic, Google, OpenAI, local) with history, per-message cost, mid-chat model switching, and Save to Docs.
- **Deep dive:** spec needed

---

## Project Window

### Orbit Map
- **UI location:** All Projects drawer → Orbit tab
- **MCP tool:** none
- **Status:** Shipped (#3125)
- **Summary:** Visual overview of all projects arranged around a Mission Control hub by urgency — waiting projects closest in, working projects in the middle ring, idle/stale outside. Selecting a node shows project status, queue count, activity, and Review/Open actions in the right rail.
- **Condensed:** Visual overview of all projects arranged around a Mission Control hub by urgency — waiting closest in, working in the middle, idle outside.
- **Deep dive:** spec needed

### Project sidebar sections and status dots
- **UI location:** Project sidebar
- **MCP tool:** none
- **Status:** Shipped (#7093)
- **Summary:** Organizes projects into durable collapsible sidebar sections (explicit grouping outranks automatic placement; Recents handled separately) and shows status dots backed by Needs You and session state so the indicator signals actionable status.
- **Condensed:** Group projects into collapsible sidebar sections with Needs You-aware status dots.
- **Deep dive:** spec needed

### Multi-project tab strip
- **UI location:** Main dashboard project-navigation tab strip
- **MCP tool:** none
- **Status:** Shipped (#5062)
- **Summary:** A persistent visible tab strip switches among project views, with wired tab interactions and high-contrast keyboard focus states.
- **Condensed:** Switch project views from a persistent tab strip.
- **Deep dive:** spec needed

### Project Window — Bold surfaces (CLI, Preview, Code Graph, Mobile Builds, Git/Deploy)
- **UI location:** Per-project window tabs
- **MCP tool:** none
- **Status:** Shipped (#6507, #6448, #2437, #2540, #2546, #2547, #2505/#2524/#2531)
- **Summary:** Redesigned per-project tabs: CLI (split session, durable agent messaging, selectable transcript, and live diagnostics), Preview (local/web; detects failed or blank content and offers an open-in-browser fallback), Code Graph (Memtrace), Mobile Builds (Android APK/AAB targets, history and shipping consolidated into Dispatch), and separate top-level Git (status, dependency-slot inspection, GitHub Issues and Pull Requests) and Deploy (Vercel/Railway deploy health) tabs.
- **Condensed:** Redesigned per-project tabs: CLI (split session + diagnostics), Preview, Code Graph (Memtrace), Mobile Builds, and separate Git and Deploy tabs.
- **Deep dive:** spec needed

### Reliable live-agent messaging and transcript
- **UI location:** Project window → CLI → Message Agent / Interactive Terminal / Transcript
- **MCP tool:** `orbit_amend_prompt`
- **Status:** Shipped (#8112)
- **Summary:** The CLI tab provides durable message delivery states (each message waits for the expected terminal echo before Enter, concurrent deliveries in a session are serialized, and Codex acknowledgements need explicit protocol events), managed attachments, permission-specific actions, an independently selectable transcript that replays the full durable log of completed sessions, diagnostics, and display recovery without restarting the agent. Resume and capture cover every supported runner, and runner-owned per-run job holders let a restarted server adopt live sessions and replay their output (adopted sessions accept input).
- **Condensed:** Message a live agent and inspect its durable transcript with truthful delivery state; sessions survive an Orbit server restart.
- **Deep dive:** `src/live-agent-messages.js`, `src/dashboard.html`

### CLI and transcript jump-to-bottom
- **UI location:** Project window → CLI / completed transcript
- **MCP tool:** none
- **Status:** Shipped (#5449)
- **Summary:** Jumps directly to the newest output in desktop CLI and formatted transcript views.
- **Condensed:** Jump to the newest CLI or transcript output.
- **Deep dive:** spec needed

### Servers tab + tool suggestions
- **UI location:** Project window → Servers tab
- **MCP tool:** `orbit_server_start`, `orbit_server_stop`, `orbit_server_status`, `orbit_server_logs`
- **Status:** Shipped (#4936)
- **Summary:** Configure/start/stop per-project dev servers, with durable signed PID records so server state survives Orbit restarts (adoption, orphan reporting, validated reaping); scans `package.json` for known dev tools and offers one-click "Detected project tools" suggestions (server entry + MCP stdio entry).
- **Condensed:** Configure/start/stop per-project dev servers that survive Orbit restarts; scans package.json and offers one-click 'Detected project tools' suggestions.
- **Deep dive:** spec needed

### Per-server preview pane
- **UI location:** Project window → Servers tab → server card
- **MCP tool:** none
- **Status:** Shipped (#4880)
- **Summary:** Preview each configured local server from its Servers-tab card with localhost-only navigation, refresh and open-externally; one active preview per project, with stopped or crashed states (including last crash details) shown in place of an unavailable preview.
- **Condensed:** Preview a configured dev server from its card, localhost-only.
- **Deep dive:** spec needed

### Docs tab
- **UI location:** Project window → Docs tab
- **MCP tool:** `orbit_get_context`, `orbit_list_context`, `orbit_get_context_file`, `orbit_write_context`, `orbit_append_context`
- **Status:** Shipped (#719-era)
- **Summary:** In-app viewer/editor for project context files, global context files, and the read-only `audits/` subfolder; create/edit/save inline.
- **Condensed:** In-app viewer/editor for project context files, global context, and the read-only audits/ subfolder; create/edit/save inline.
- **Deep dive:** spec needed

### Project Database tab
- **UI location:** Project window -> Database tab
- **MCP tool:** `orbit_neon_query`, `orbit_neon_schema`, `orbit_supabase_query`, `orbit_supabase_schema`
- **Status:** Shipped (#3669)
- **Summary:** Project windows now include a Database tab for configuring Neon and Supabase service fields, switching the active provider, browsing table schema, and running SQL from a multiline editor. The panel stores the last 10 queries per project/provider in localStorage, renders tabular results with row count and execution time, and defaults to client-side read-only mode until the user enables write mode.
- **Condensed:** Configure Neon/Supabase, browse schema, and run SQL from a multiline editor; stores recent queries, defaults to read-only until you enable writes.
- **Deep dive:** spec needed

### Risk-tiered SQL write gate (additive auto-runs, destructive confirms with full SQL)
- **UI location:** Destructive-op confirm card (top-right overlay) shown for `orbit_neon_query` / `orbit_supabase_query`
- **MCP tool:** `orbit_neon_query`, `orbit_supabase_query`
- **Status:** Shipped (#3469)
- **Summary:** The database write gate keys on irreversibility rather than write-ness: additive/reversible SQL runs immediately, while destructive or unparseable SQL always raises a confirm modal with the complete SQL for orbit_neon_query and orbit_supabase_query.
- **Deep dive:** `src/classify-sql-risk.js` (`classifySqlRisk`), tests in `tests/classify-sql-risk.test.mjs`

### Deployment health
- **UI location:** Project rows/cards (health dot); Git → Deploy
- **MCP tool:** `orbit_vercel_status`, `orbit_railway_deployments`, `orbit_vercel_logs`, `orbit_railway_logs`
- **Status:** Shipped (#1596)
- **Summary:** Vercel/Railway projects show a live deploy-health dot (live/failed/building/unknown) opening a Deploy Health panel with logs, failure snippets, and an Apollo draft-fix action (never auto-queues).
- **Condensed:** Vercel/Railway projects show a live deploy-health dot opening a panel with logs, failure snippets, and an Apollo draft-fix action.
- **Deep dive:** spec needed

### Configurable per-file project scaffold
- **UI location:** New Project wizard / scaffold preview
- **MCP tool:** none
- **Status:** Shipped (#5279)
- **Summary:** Choose and preview which files Orbit creates for a new project scaffold, including a standardized `.orbit/tmp/` scratch directory with root-anchored ignore defaults and a conflict-safe, non-destructive migration for existing projects.
- **Condensed:** Choose the files created by a new project scaffold.
- **Deep dive:** spec needed

### Scaffolded Sweep seam
- **UI location:** New project scaffold / new project preview
- **MCP tool:** none
- **Status:** Shipped (#4394)
- **Summary:** New Orbit projects are scaffolded with a .sweep/surfaces.js seam and preview inventory so Sweep can discover project surfaces consistently from the start.
- **Condensed:** New projects ship a .sweep/surfaces.js seam and preview inventory so Sweep can discover project surfaces from the start.
- **Deep dive:** src/project-scaffold.js

### Reference and delta docs scaffold
- **UI location:** New project scaffold / new project preview; Settings → Intelligence → Automatic summaries & updates
- **MCP tool:** none
- **Status:** Shipped (#7156)
- **Summary:** New projects receive reference-registry and delta-log docs under context/core/ plus project-level reference guide files when missing, giving every scaffolded project the same canonical/delta documentation structure. Bootstrap is consent-gated with verified attestations; shipped capabilities are proposed as delta entries, reviewed periodically against evidence by Apollo Luna, and published by a single controlled writer into project-scoped ledgers, governed by the Reference-doc auto-updates setting.
- **Deep dive:** src/project-scaffold.js, `context/reference-curation.md`

---

## Vault & Secrets

### Vault
- **UI location:** Left-sidebar key icon; Settings → Vault
- **MCP tool:** `orbit_vault_get`, `orbit_vault_set` (create-only), `orbit_vault_list`, `orbit_vault_search`, `orbit_vault_detect_services`
- **Status:** Shipped (#8231)
- **Summary:** Local AES-256-GCM secret storage (never sent to Sivants); Global or per-project scoping with project-scope-wins resolution; two-tab Secrets/Backups UI with timed reveal, backup health, restart-persistent recovery phrase, Select All/Deselect All on the import checklist, a themed load-failure state with Retry that keeps already-loaded secrets visible, and optional one-key save-to-all-computers sync.
- **Condensed:** Local AES-256-GCM secret storage (never sent to Sivants); global or per-project scoping with project-wins resolution, timed reveal, backups, and a recovery phrase.
- **Deep dive:** `context/vault-key-storage.md`, `context/vault-oauth-recovery-design.md`

### Vault key save-to-all-computers
- **UI location:** Vault → Edit key → Save this update
- **MCP tool:** none
- **Status:** Shipped (#6676)
- **Summary:** Save a vault-key update locally or securely send that single update to every known Orbit computer with per-destination confirmation; a Mac can also list and import vault bundles from another computer through an authenticated, approval-ordered pull with conflict-safe import.
- **Condensed:** Sync one edited vault key across known Orbit computers with per-computer results.
- **Deep dive:** `src/vault-sync.js`, `src/relay-client.js`

### Service Registry & Integrations
- **UI location:** Settings → Integrations
- **MCP tool:** `orbit_mcp_detect_services`, `orbit_mcp_get_service_url`
- **Status:** Shipped (#2.0)
- **Summary:** Maps vault keys to known MCP server URLs; connected services show "MCP Available" (Copy URL) or "Built-in Tools", and unconfigured services show Add Key.
- **Condensed:** Maps vault keys to known MCP server URLs; connected services show 'MCP Available' or 'Built-in Tools', unconfigured show Add Key.
- **Deep dive:** spec needed

---

## Image Studio

### Image Studio
- **UI location:** Left sidebar / titlebar workspace button "Sivants Studio" → Image Studio (own window; Image / Video / Icon Gen / World tabs)
- **MCP tool:** ~45 `is_*` tools (editor, world and skybox generation, background removal, character workflows, credit top-up; e.g. `is_generate_image`, `is_generate_preview`, `is_get_balance`); legacy `orbit_image_generate`, `orbit_image_models`
- **Status:** Shipped (#5465)
- **Summary:** Built-in image/video/icon generation; Image Mode (exploration), Icon Gen (batch app-icon pipeline → Pick Winners → Send to Apollo), Video Mode (Kling/Veo/Wan). Uses fal.ai (`FAL_KEY`) and Recraft (`RECRAFT_API_KEY`); BYOK bypasses credits. The bundled studio launches through Orbit's own Electron runtime without system Node, and opens as a dedicated full-canvas workspace from the titlebar workspace switcher (label "Sivants Studio"). The `is_*` surface includes the Editor suite wrappers (with idempotency keys and explicit timeouts), `is_generate_image_b64` (returns the first image inline as base64, 5 MB guard) and `is_pixelart_generate` (Pixel Art through a shared dispatcher covering nine native generators).
- **Condensed:** Built-in image/video/icon generation. Image Mode for exploration, Icon Gen for cohesive sets → Pick Winners → Send to Apollo, Video Mode (Kling/Veo/Wan). BYOK bypasses credits.
- **Deep dive:** `context/core/apollo-is-integration.md`

### Addressable Image Studio async jobs
- **UI location:** Image Studio MCP tools / job status
- **MCP tool:** Image Studio job tools
- **Status:** Shipped (#5882)
- **Summary:** Gives long-running Image Studio MCP operations addressable job IDs and status lookup.
- **Condensed:** Track long-running Image Studio operations by job ID.
- **Deep dive:** spec needed

### Planetarium — Studio Star-Map (backend)
- **UI location:** `/planetarium/` (standalone page, opened in a browser/window)
- **MCP tool:** none
- **Status:** Shipped (#3406)
- **Summary:** The Planetarium star-map app is now served from inside Orbit at `/planetarium/`, and its ORBIT mode pulls a live studio scan from the auth-gated `/studio-map` endpoint (localhost/token only, whitelisted display fields). On fetch failure it falls back to baked example data and shows a LIVE/EXAMPLE indicator so a stale render isn't mistaken for current. UI embedding/launch wiring is a follow-up.
- **Condensed:** A star-map view of your studio served inside Orbit, pulling a live studio scan with an example-data fallback and a LIVE/EXAMPLE indicator.
- **Deep dive:** spec needed

### Planetarium mode
- **UI location:** Center mode panel -> Planetarium
- **MCP tool:** none
- **Status:** Shipped (#7242)
- **Summary:** Orbit hosts the Planetarium star-map app as a center-mode panel that lazy-loads the local /planetarium/ route and preserves the full-screen mode until the user exits; the ORBIT view includes a selectable five-star "The Dealer" constellation (SKY navigation, camera fly-to, tooltips, information card) kept out of COSMOS mode.
- **Deep dive:** spec needed

---

## Sandbox

### Sandbox sessions (per-prompt worktrees)
- **UI location:** Left sidebar → Sandbox Sessions panel; Pipeline "Run in:" selector
- **MCP tool:** `orbit_list_sandbox_sessions`, `orbit_queue_prompt` with `sandbox_session_id`
- **Status:** Shipped (#1590, #1760a, #663, #3182, #7152)
- **Summary:** Run prompts in isolated git worktrees, then Promote, Discard, or View Cumulative Diff; the drawer supports empty/create states, active project filtering, pipeline-in-session views, auto-install/server startup, auto-refresh, and escape hatches for frozen sandboxes; Add to main project shows progress and reports the actual outcome. AI clients can list sessions and route queued prompts directly to a healthy sandbox session.
- **Condensed:** Run prompts in isolated git worktrees, then Promote, Discard, or view Cumulative Diff; auto-install + server startup and escape hatches for frozen sandboxes.
- **Deep dive:** `context/sandbox-architecture-v2.md`, `context/sandbox-mode.md`

### Server Sandbox sidecar + Sandbox Pipeline
- **UI location:** Sandbox Sessions drawer (green status panel + amber Sandbox Pipeline)
- **MCP tool:** none (REST: `/api/sandbox-server/*`)
- **Status:** Shipped (#1777, #1782)
- **Summary:** A full second Orbit server child bound to `~/.orbit-sandbox/` on port 4856 with its own queue; the New Prompt modal's "Run In: Live | Sandbox" routes prompts to it for risk-free experiments.
- **Condensed:** A full second Orbit server bound to ~/.orbit-sandbox/ on its own port and queue; New Prompt 'Run In: Live | Sandbox' routes risk-free experiments.
- **Deep dive:** `context/sandbox-architecture-v2.md`

### Sandbox cleanup
- **UI location:** Settings → Queue & Sessions → Sandbox
- **MCP tool:** none
- **Status:** Shipped (#6950)
- **Summary:** Background detection of orphaned sandbox worktrees/branches/session rows with per-card Clean Up / Ignore, boot-time and scheduled reclamation of orphaned session worktrees, and visibility (without disposal actions) for stranded session branches. Cleanup refuses any path inside the canonical checkout.
- **Condensed:** Background detection of orphaned sandbox worktrees/branches/session rows with per-card Clean Up / Ignore, plus scheduled reclamation.
- **Deep dive:** spec needed

---

## Memtrace / Code Intelligence

### Memtrace code search & Code Graph
- **UI location:** Memtrace top-row mode; Code Intelligence sidebar drawer; project window Code Graph tab
- **MCP tool:** `orbit_code_search` (+ memtrace MCP tools)
- **Status:** Shipped (#6952)
- **Summary:** Auto-started Memtrace daemon (localhost:4848/4848-mcp) indexes all project paths for live semantic code search; the drawer and project Code Graph show per-project index status, setup progress, status/version/update controls, and Parent-Directory workspace traces for sibling repos. Auto-start can wait for queue idle (at most three minutes, with a Start now button); a periodic search-capability probe shows a degraded indicator when search is unavailable and offers optional capped auto-restart; stable channels never offer prerelease updates.
- **Condensed:** Auto-started daemon indexes all project paths for live semantic code search; shows per-project index status, a degraded-search indicator, and parent-directory workspace traces.
- **Deep dive:** spec needed

### Memtrace Fleet observation log
- **UI location:** Memtrace panel → Fleet log; conflict warnings; Needs You
- **MCP tool:** none
- **Status:** Shipped (#6749)
- **Summary:** Records prompt intents and edit episodes when Memtrace is healthy, surfaces Class B/C overlap warnings, and routes Class C collisions to Needs You without gating launch, integration, or shipping.
- **Condensed:** Observe cross-agent overlap and review Class C collisions without blocking work.
- **Deep dive:** `src/memtrace-fleet-observer.js`

### Cortex governance intake and decision lineage
- **UI location:** Settings → Memtrace → Governance intake; Pipeline Code Impact Check
- **MCP tool:** `orbit_recall_decision`, `orbit_why_here`, `orbit_decision_detail`
- **Status:** Shipped (#6750)
- **Summary:** Orbit previews managed rule changes into Cortex (idle-gated backfill, freshness-gated), preserves stable decision IDs, explains why symbols exist, verifies decision detail, and surfaces governing decisions during approval without blocking when Cortex is unavailable.
- **Condensed:** Connect managed rules, decisions, symbol rationale, and approval context through Cortex.
- **Deep dive:** `src/memtrace-governance-intake.js`, `src/memtrace-cortex.js`, `src/memtrace-preflight.js`

### File locks
- **UI location:** Pipeline advisory chips; preamble enforcement
- **MCP tool:** `orbit_lock_file`, `orbit_list_locks`, `orbit_unlock_file`
- **Status:** Shipped (#2293a)
- **Summary:** Mark files/globs that queued prompts must not touch; agents self-enforce via preamble and Orbit rejects a completion (❌ Failed) if the commit modified a locked file (commit itself never rolled back). Surfaced in `orbit_status` as `fileLocks`.
- **Condensed:** Mark files/globs queued prompts must not touch; agents self-enforce and Orbit fails a completion if a locked file was modified.
- **Deep dive:** spec needed

---

## QA Intelligence

### QA harness (per-project + universal scripts)
- **UI location:** QA window/tab; Pipeline QA badge (green/red/gray/amber)
- **MCP tool:** `orbit_run_script` (full scope), `orbit_get_qa_history`, `orbit_get_qa_results`
- **Status:** Shipped (#8075)
- **Summary:** After each completion, Orbit runs per-project (scripts/qa/*.mjs) and universal cross-project scripts, honors per-project .qaignore suppressions, stores five-state results in ~/.orbit/qa-results.db, and can ask Flash to diagnose failures. A persistent per-test result ledger distinguishes NEW from STALE failures with a changed-files test lane, and a nightly release-test check runs when the queue is quiet.
- **Condensed:** After each completion runs per-project and universal scripts, honors .qaignore, tells NEW from STALE failures, runs a nightly release check, and can ask Flash to diagnose failures.
- **Deep dive:** `context/specs/archive/orbit-product-spec-v3.0.md` (Phase 7b)

---

## Mobile PWA & Standalone App

### Mobile PWA
- **UI location:** Any phone browser → your Orbit tunnel URL (orbit.sivants.com or equivalent); bottom tab bar: Projects · Pipeline · Apollo · CLI · Captures
- **MCP tool:** none
- **Status:** Shipped (#7259)
- **Summary:** Full mobile interface served over the Cloudflare Tunnel or equivalent, with phone-first Projects/Pipeline/Captures/CLI/Apollo tabs, authoritative in-place Pipeline refresh, standalone PWA/Capacitor shell, offline action queueing, mobile credit/trial state, Apollo voice input and spoken replies, independent Apollo review decisions, Agent Sessions (listed inside Apollo, launched from the New chat sheet and driven from the paired phone over LAN or the Orbit tunnel with the device token), project status/completions/docs/git/builds, completed-prompt details as a desktop-parity completion card with a View Log action, live agent output, shell/PTY access, server/token/model/theme settings, release history/actions, token validation with boot-hang recovery, and install guidance.
- **Condensed:** Full mobile interface over the tunnel — Projects/Pipeline/Apollo/CLI/Captures tabs, Agent Sessions, live agent output, shell access, Apollo voice, offline queueing, install banner.
- **Pipeline live output detail:** Tapping a running Pipeline entry opens a full-screen slide-up live output view that consumes existing `/events/stream` broadcasts through the mobile SSE hook. It shows the rolling last ~8KB of agent output with a Live/Finished indicator, auto-follow that pauses when the user scrolls up, a Jump to bottom control, and a disabled CLI input bar for display-only context.
- **Settings parity and install:** The mobile Settings sheet uses grouped Account, Defaults, and Device sections for copying the server URL, revealing/copying the token, selecting display-only model tier and theme preferences, toggling the offline action queue preference, restarting the server, and signing out. On the Pipeline tab, a dismissible install banner appears only when the browser exposes a PWA install path, using the native prompt on Android/Chrome and Share -> Add to Home Screen guidance on iOS.
- **Deep dive:** context/design-references/design_handoff_mobile_pwa/

### Mobile Apollo conversation style
- **UI location:** Mobile PWA → Settings → Apollo
- **MCP tool:** none
- **Status:** Shipped (#5527)
- **Summary:** Lets mobile users choose Apollo's conversation style.
- **Condensed:** Choose Apollo's conversation style on mobile.
- **Deep dive:** spec needed

### Mobile Dispatch history and actions
- **UI location:** Mobile PWA → Builds / Pipeline
- **MCP tool:** none
- **Status:** Shipped (#5636)
- **Summary:** Shows read-only Dispatch history, status, logs, and iOS actions on mobile.
- **Condensed:** Inspect Dispatch history and iOS actions on mobile.
- **Deep dive:** spec needed

### Native web push notifications
- **UI location:** Settings → Notifications; mobile/PWA service worker
- **MCP tool:** none
- **Status:** Shipped (#5426)
- **Summary:** Enrolls browsers (including mobile) for native push notifications about queue, diary, and completion events, with per-device notification preferences and test actions.
- **Condensed:** Receive native push notifications for Orbit work, with per-device preferences.
- **Deep dive:** spec needed

### Web Orbit QR pairing
- **UI location:** Sidebar → Mobile Setup
- **MCP tool:** none
- **Status:** Shipped (#5319)
- **Summary:** Shows the Web Orbit URL and a token-bearing QR code for pairing a mobile device.
- **Condensed:** Pair a mobile device with Orbit using a QR code.
- **Deep dive:** spec needed

---

## Multi-Node / Relay / Bridge

### Linux (WSL) project execution
- **UI location:** Setup Checklist → Set up a Linux project (step 2 "Orbit helper", step 4 "Agent"); Project Settings → Run this project in Linux; Dispatch → Builds → publish checks
- **MCP tool:** none
- **Status:** Shipped (#7305)
- **Summary:** Run Ubuntu-native projects through Orbit while the dashboard stays on Windows — files, commands, agents, servers, builds and releases route to Linux. A six-step guide checks WSL2 and Ubuntu, the Orbit helper and its updates, the project location, Linux-local agent install and auth, then hands off to Project Settings for routing, and stays available as a ready check when something breaks. Step 2 has one Install helper (or Update helper) button that fetches the Ubuntu helper built for this exact Orbit version, sets it up and connects it (refusing by name a helper for another version or with a mismatched name or checksum; root is needed once, via passwordless administration or one generated, checksummed, expiring command; failures name the step and command); step 4 has Install and Sign in buttons for Claude Code and Codex. The helper is built by GitHub Actions from the same commit as the Windows release, the Dispatch panel shows whether it is queued, building, published or failed, and a release counts as complete only with both the Windows installer and the matching helper. **The project must already exist inside Ubuntu** (e.g. `/home/user/projects/my-app`): Orbit never moves, copies, converts or syncs a Windows project, and `C:\...`, `/mnt/c/...`, `\\wsl$` and `\\wsl.localhost` are all rejected as Linux project locations. The install command `wsl --install -d Ubuntu-24.04` is shown to copy and is never run for you.
- **Condensed:** Run Ubuntu-native projects through Orbit from a Windows dashboard, with a guided setup that installs the matching helper, verifies WSL2 and the project location, and signs in Linux agents. The project must already live inside Ubuntu — Orbit never copies one across.
- **Deep dive:** `context/audits/wsl-node-linux-setup-guide-report.md`

### Native macOS and Linux PTY execution
- **UI location:** Pipeline execution on macOS/Linux nodes
- **MCP tool:** none
- **Status:** Shipped (#5467)
- **Summary:** Runs agentic prompts through a native PTY path on macOS and Linux nodes.
- **Condensed:** Run agentic prompts through native macOS/Linux PTYs.
- **Deep dive:** spec needed

### Multi-Node Relay
- **UI location:** Settings → Sivants → Connected Machines; "Run on: [machine ▾]" picker
- **MCP tool:** `orbit_list_nodes`
- **Status:** Shipped (#8178)
- **Summary:** Multiple machines as first-class peers on one account (no longer alpha); queue a prompt on one machine targeting another, executing remotely and streaming output back, with reconnect reconciliation (ring buffer + `prompt:sync`), per-project default execution target and authority, primary-node selection, shared prompt-number claiming, isolated worktrees, and clean-and-pushed Git coordination. Moving a prompt to another node needs human approval on the sender, and the relay's node project list stays current as projects are added, removed or renamed.
- **Condensed:** Multiple machines as peers on one account; queue a prompt on one targeting another, executing remotely and streaming output back, with sender approval for moves.
- **Deep dive:** `context/multi-node-relay-alpha-scope.md`

### Cross-node project import and removal
- **UI location:** Import Project wizard → connected machine; Dashboard project management → remote project removal
- **MCP tool:** none
- **Status:** Shipped (#8028)
- **Summary:** Imports a project from another connected Orbit node, and removes a project hosted on another connected machine with the dashboard updating only after the target accepts the deletion; remote deletion reports server errors and update guidance for older nodes, and retired project identities cannot be registered or re-imported.
- **Condensed:** Import a project from, or remove a project on, a connected machine.
- **Deep dive:** spec needed

### Build-only project role
- **UI location:** Project Settings → machine/project role
- **MCP tool:** none
- **Status:** Shipped (#5464)
- **Summary:** Lets a non-owning node participate in a project as a build-only machine: it builds the project without taking on auto-commit, audit-ingestion, prompt-number allocation, or queue-management responsibilities.
- **Condensed:** Assign a connected node a build-only project role.
- **Deep dive:** spec needed

### Node MCP (two-tier MCP routing)
- **UI location:** Settings → Sivants → Connected Machines → MCP Tokens
- **MCP tool:** all tools accept optional `node` param; `node.orbit.sivants.com/mcp-v2`
- **Status:** Shipped (2026-05-20)
- **Summary:** One account-wide MCP URL routes tool calls to any machine via relay (account-scoped tools need no node param; node-local tools default to the primary node), with Individual MCP per-machine URLs as fallback.
- **Condensed:** One account-wide MCP URL routes tool calls to any machine via relay, with per-machine URLs as fallback.
- **Deep dive:** `context/multi-node-relay-alpha-scope.md`

### Bridge — inter-instance relay
- **UI location:** Right-rail Bridge panel
- **MCP tool:** none
- **Status:** Shipped (#8111)
- **Summary:** A human-gated message channel between two Claude instances — every outbound post is a pending draft whose exact text must be shown before a separate approval delivers it; blocked drafts stay visible with the safety-judge reason and delivered messages retain any judge flag. Channels carry account-login ownership, guest invitations and honest attribution, identify participants and invite/reply status accurately, and notify on inbound messages while the drawer is closed; the Nodes tab lists node notes above collapsed handoff files and can resume a thread.
- **Condensed:** A human-gated message channel between two Claude instances — every drafted reply waits in an Outbox until Approve & send; supports guest invitations and clear attribution.
- **Deep dive:** `context/relay-spec-v1.2.md`

### Receiver-owned Bridge execution grants
- **UI location:** Right rail → Bridge; inbound approval flow; Automation access
- **MCP tool:** none
- **Status:** Shipped (#5921)
- **Summary:** Authorizes inbound Bridge queue insertion through receiver-owned execution grants (receiver-bound identity, encrypted persistence, policy enforcement, audit and decision records, immediate revocation, and a dedicated Automation access UI); proposals insert through the canonical queue with idempotency, claim-time reauthorization, abuse controls, quarantine handling and external-request labels.
- **Condensed:** Control inbound Bridge queue insertion with receiver-owned, revocable grants.
- **Deep dive:** spec needed

---

## Dispatch

### Verified mobile release pipeline
- **UI location:** Project window → Mobile Builds / Dispatch mobile targets
- **MCP tool:** none
- **Status:** Shipped (#7173)
- **Summary:** Mobile release lanes synchronize current web/native sources, stamp after synchronization, verify artifact provenance and platform requirements, and fail closed when versions or sources are stale or missing (a shipped mobile-source change requires a fresh PWA bundle). Dispatch is the sole release-start authority: a cross-node version preflight catches mismatches across build machines, builds are grouped with store classification and explicit upload selection and fan out across nodes, the ship dialog reconciles build numbers into native project files, version read/set and bump shortcuts assign the version before a build, Android AAB uploads coordinate with deterministic artifact selection, iOS routes to an explicitly selected connected Mac with node-aware signing validation, and a scan-and-review wizard sets up targets (release configurations may declare only targets).
- **Condensed:** Verify synchronized mobile release artifacts before store upload, with Dispatch as the single place releases start.
- **Deep dive:** `docs/mobile-release-integrity.md`, `src/modules/release-version-preflight.js`

### Release-by-tag multi-node build intents
- **UI location:** Mobile Builds / Dispatch build lanes; Ship / Upload modal
- **MCP tool:** none
- **Status:** Shipped (#7554)
- **Summary:** Dispatch publishes one annotated release tag, creates durable per-target intents, and has each assigned node claim and build that tag in a detached worktree from the pinned commit rather than the live working directory, while preserving target truth across refresh. A stale-master guard runs before a release version is recorded, and a rejected publication explains the reason.
- **Condensed:** Build every release target from one immutable tag with durable per-node intent state and a stale-master guard.
- **Deep dive:** `src/release-intents.js`, `src/modules/release-provenance.js`, `src/routes/release.js`

### Coordinated desktop draft publication
- **UI location:** Project window → Builds / Dispatch → Build All
- **MCP tool:** none
- **Status:** Shipped (#6755)
- **Summary:** Build All records one desktop release version, builds Windows and macOS from the same tag, and joins verified artifacts into one non-clobbering GitHub draft; if the node roster cannot be read it aborts before starting any target and marks remote lanes unavailable. macOS releases use the signed and notarized pipeline (notarization skipped when Apple credentials are absent), Windows builds can use config-gated Azure signing with a warning on unsigned fallback; Go Live remains a human action.
- **Condensed:** Assemble signed Windows and macOS artifacts into one verified GitHub draft release.
- **Deep dive:** `context/desktop-draft-release-coordination-6755.md`

### Dispatch build cancellation
- **UI location:** Project window → Builds / Dispatch history; Dispatch build lanes
- **MCP tool:** none
- **Status:** Shipped (#7810)
- **Summary:** Cancels Dispatch builds from their history or lanes: regular builds terminate gracefully then forcibly with truthful statuses, preparing and running local or remote lanes (including Build All) can be cancelled with remote requests routed to the assigned node, and cancelled rows cannot be published. Cancel also recovers isolated builds whose owner process is proven dead and releases the build lane, while live or identity-unknown owners are refused.
- **Condensed:** Cancel Dispatch builds (local or remote, including Build All) from their history.
- **Deep dive:** spec needed

### Reviewed release notes for every Dispatch publication
- **UI location:** Dispatch panel, Release notes section
- **MCP tool:** none
- **Status:** Shipped (#7175)
- **Summary:** Every customer-facing Dispatch publication needs source-linked release notes that a person reviewed and approved, on desktop, web, backend, Android, iOS and custom targets alike. Orbit drafts them from the commits since that exact target and channel last published, sends them to destinations that accept release text, and always keeps them in its own release history.
- **Condensed:** Dispatch drafts release notes from commits since the last publish; a person reviews and approves them before anything ships.
- **Deep dive:** `context/dispatch-release-notes-contract.md`

### Dispatch Build settings editor
- **UI location:** Project window → Builds / Dispatch settings
- **MCP tool:** none
- **Status:** Shipped (#4981)
- **Summary:** Configure per-project Dispatch build targets, publish behavior, commands and vault-backed signing references through a validated settings editor (schema-v2 read/write endpoints); signing references are stored rather than raw secrets.
- **Condensed:** Edit a project's Dispatch targets, publish behavior and signing references in a validated editor.
- **Deep dive:** spec needed

### Build artifact retention and Dispatch cleanup
- **UI location:** Project window → Builds / Dispatch history
- **MCP tool:** none
- **Status:** Shipped (#6085)
- **Summary:** Corrects Windows build-artifact manifests and retains published artifacts through safe periodic cleanup tied to publication state, with explicit Dispatch cleanup actions for operators.
- **Condensed:** Published build artifacts are retained safely and Dispatch offers cleanup actions.
- **Deep dive:** spec needed

### iOS Fastlane deployment
- **UI location:** Project Window → Mobile Builds / Dispatch
- **MCP tool:** none (Dispatch `kind: ipa`; `orbit_deploy_ios` does not exist)
- **Status:** Shipped (#5558)
- **Summary:** Builds native iOS `.ipa` files through Dispatch (`kind: ipa`) using a generated Fastfile `build_only` lane, with schema validation, lifecycle reporting, credential redaction, iOS concurrency protection, target-declared build intent and request-level confirmation.
- **Condensed:** Build native iOS `.ipa` files through Dispatch's generated Fastlane lane.
- **Deep dive:** spec needed

---

## Security

### Security Mode — project security audits
- **UI location:** Titlebar → Security button; Security workspace (Dashboard, Findings, Trends, Manage, Set-aside, Checklist, Schedules, Export); Notifications panel
- **MCP tool:** `orbit_security_*` (see Security MCP tool family)
- **Status:** Shipped (#4679)
- **Summary:** Audits registered projects for security risks with deterministic code, secret, dependency, Semgrep and package checks plus an optional bounded model-backed Deep review, with severity-organized results, masked evidence and coverage gaps (one audit at a time; cancellation is recorded). Findings carry lifecycle history (first/last seen, dwell time, recurrence, regressions) and can be triaged, set aside (not a problem, accepted risk, deferred) and restored, suppressed by explicit audited file-scoped rules, marked fixed pending an independent re-scan, and paired with explicit credential-rotation confirmation. Each project gets an OWASP ASVS 5.0.0 checklist mapped to findings with optimistic-concurrency assessments, weekly deterministic scheduled audits (recurring Deep reviews are refused), cross-project trends (unresolved counts, median dwell, regressions, repeats) and durable notifications, including for newly introduced secret leaks, with a Review Security action.
- **Condensed:** Audit registered projects for security risks, triage findings through a full lifecycle, track an OWASP ASVS checklist, and schedule weekly audits with trends and notifications.
- **Deep dive:** spec needed

### Security fixes and fix plans
- **UI location:** Security workspace → Finding fixes / Plans
- **MCP tool:** `orbit_security_fix_preview`, `orbit_security_fix_approve`, `orbit_security_plan_*`
- **Status:** Shipped (#4661)
- **Summary:** Preview and individually approve source-bound security fixes (a preview is tied to the source state and a hash; approval queues one scoped fix prompt only if it is unchanged, and stale previews or source drift fail safely), then run verified multi-step remediation plans built from completed audits, with code steps previewed and approved after prior steps verify, explicit pauses for credential rotation, and portable Markdown export.
- **Condensed:** Preview and approve source-bound security fixes, or run verified multi-step remediation plans with credential-rotation pauses.
- **Deep dive:** spec needed

### Security MCP tool family
- **UI location:** AI chat / MCP clients
- **MCP tool:** `orbit_security_*` (readiness, audit start/cancel/results, dashboard, trends, schedules, checklist and checklist record, finding triage/restore/mark-fixed/verify/confirm-rotation, suppression, fix preview/approve, plan create/start/pause/step/export, notifications, cost watch, evidence export)
- **Status:** Shipped (#4688)
- **Summary:** MCP clients can inspect Security readiness, audits, findings, plans, trends, schedules, checklists and notifications, and perform approval-gated lifecycle and plan operations; fix approvals remain human-gated.
- **Condensed:** Drive Security Mode from MCP clients, with approval gates on fixes.
- **Deep dive:** spec needed

---

## Agent Wiki

### Agent Wiki findings
- **UI location:** Context viewer → Wiki list; AI chat / MCP clients; project managed rule files
- **MCP tool:** `orbit_findings_add`, `orbit_findings_search`, `orbit_findings_mark`; `orbit_start_worktree_session`
- **Status:** Shipped (#7238)
- **Summary:** Project-scoped Agent Wiki findings are stored durably and exposed through three MCP tools; the context viewer's Wiki list browses entries and offers a retirement flow, and direct authenticated author sessions can use the findings tools with an explicitly selected or previously bound project without a queued worker run. Managed `ORBIT.md`, `AGENTS.md` and `CLAUDE.md` files include a generated Project Wiki section; queued workers keep their run-bound rules.
- **Condensed:** Store, browse, search and retire project findings in the Agent Wiki, from the app or any MCP client.
- **Deep dive:** spec needed

### Findings briefing pilot mode
- **UI location:** Project Settings → Execution; Pipeline cards
- **MCP tool:** `orbit_get_project_settings`, `orbit_set_project_setting`
- **Status:** Shipped (#7153)
- **Summary:** Each project can keep findings briefings on (dispatch-time briefings with lazy evidence validation, PTY budgeting, metadata recording and managed capture guidance), turn them off while continuing capture and findings tools, or alternate the briefing per dispatch. Every run records the applied mode for pilot measurement, and alternate mode survives restart.
- **Condensed:** Per-project findings briefings: on, off, or alternating per dispatch, with the applied mode recorded for each run.
- **Deep dive:** `src/project-findings-briefing.js`

---

## Connections & MCP Developer Tools

### MCP server enable/disable toggle
- **UI location:** Settings → Developer Settings → MCP Servers
- **MCP tool:** none
- **Status:** Shipped (#2983)
- **Summary:** Individual MCP servers can be temporarily disabled via a toggle without deleting them. Disabled servers are excluded from all agent config files (Claude Code, Codex, Claude Desktop), preventing connection warnings or startup hangs when a server is offline.
- **Condensed:** Temporarily disable a server without deleting it; disabled servers are excluded from all agent config files to prevent startup hangs.
- **Deep dive:** spec needed

### Connections — external MCP servers
- **UI location:** Settings → Connections (next to Vault)
- **MCP tool:** Apollo gains `mcp.<server>.<tool>` per enabled tool
- **Status:** Shipped (#2310, Phase 8a/8b)
- **Summary:** Connect external MCP servers (None/Bearer/OAuth auth, global or per-project); each discovered tool must be classified then enabled before Apollo can call it, with the same approval flow and untrusted-description quarantine as Orbit's own actions.
- **Condensed:** Connect external MCP servers (None/Bearer/OAuth, global or per-project); each tool must be classified then enabled before Apollo can call it.
- **Deep dive:** `context/apollo-phase8a-preflight.md`, `context/apollo-phase8b-preflight.md`

### MCP Developer tooling (Testing & Debug)
- **UI location:** Settings → Developer → MCP Testing / MCP Debug
- **MCP tool:** none
- **Status:** Shipped (#2310-era, Phase 8c)
- **Summary:** Run a real tool call against any connected server with a schema-generated form (Raw + Envelope result tabs, copy-as-curl), plus a redacted MCP call-log viewer; "Local process" connection type spawns a command as a local MCP server.
- **Condensed:** Run a real tool call with a schema-generated form (Raw/Envelope tabs, copy-as-curl) plus a redacted call-log viewer.
- **Deep dive:** `context/apollo-phase8c-preflight.md`

### Connections Gallery
- **UI location:** Connections tab → Gallery
- **MCP tool:** none
- **Status:** Shipped (Phase 9a)
- **Summary:** Sivants-curated, pre-classified MCP bundles (GitHub, Stripe, Gmail — "✓ Verified") plus "Import from GitHub" for community `mcp-bundle.json`; adding installs in a review-before-enable state.
- **Condensed:** Sivants-curated, pre-classified MCP bundles (GitHub, Stripe, Gmail — ✓ Verified) plus Import from GitHub, added in a review-before-enable state.
- **Deep dive:** `context/apollo-phase9a-preflight.md`

### Custom MCP servers (config)
- **UI location:** Settings → MCP Servers
- **MCP tool:** none
- **Status:** Shipped (#2007-era)
- **Summary:** Add/edit/delete HTTP(S) MCP server entries (no-auth / bearer / custom header, credential from Vault) that new agent sessions can connect to; schema versioning via `X-MCP-Schema-Version` / `/mcp-v2/schema-version`.
- **Deep dive:** spec needed

### Per-tool RunPod MCP controls
- **UI location:** Settings → Developer Settings → MCP Servers → RunPod
- **MCP tool:** none
- **Status:** Shipped (#5394)
- **Summary:** Allows or denies individual RunPod MCP tools.
- **Condensed:** Choose which RunPod MCP tools are allowed.
- **Deep dive:** spec needed

### MCP client startup failure warnings
- **UI location:** Pipeline run cards and run diagnostics
- **MCP tool:** none
- **Status:** Shipped (#6383)
- **Summary:** Orbit detects MCP client startup failures in spawned runs from the raw agent stream and warns on the Pipeline card without blocking the queue, pointing to localhost REST fallback paths.
- **Condensed:** Get a non-blocking warning when a spawned agent's MCP client fails to start.
- **Deep dive:** spec needed

---

## Plugins

### Plugin system + Discord plugin
- **UI location:** Right icon strip → Plugins/Discord panel; Settings → Plugins
- **MCP tool:** plugin-registered tools (`discord_read`, `discord_channels`, `discord_monitor_add`, `discord_digest`)
- **Status:** Shipped (#5596)
- **Summary:** Crash-isolated plugin loader (`~/.orbit/plugins/`) with an event bus and namespaced vault; the first plugin, Discord, does outbound ship/fail/promote webhooks, channel monitoring with watch rules, auto Apollo digests of flagged messages, and announcements of highlighted GitHub draft releases Orbit created once they publish (backfilling missed events on first boot).
- **Condensed:** Crash-isolated plugin loader with an event bus and namespaced vault; the Discord plugin does ship/fail webhooks, channel monitoring, release announcements, and Apollo digests.
- **Deep dive:** `context/plugin-ecosystem.md`

---

## Quota / Cost Monitoring

### Quota monitor — multi-provider
- **UI location:** Sidebar → Quota drawer (Developer Tools); separate panel per provider
- **MCP tool:** none
- **Status:** Shipped (#7172a)
- **Summary:** Live quota visibility for all major provider types. Claude Max: connects a captured claude.ai browser session to show real 5-hour and weekly usage with a one-click Reconnect when the session expires. Antigravity (agy): a hidden, off-screen `agy /usage` session polled periodically (first run about two minutes after startup, then hourly, and on Refresh) shows a Weekly Limit and a Five Hour Limit per model group (Gemini Models; Claude & GPT Models) with percent used and plain-English reset, with the local gRPC reader kept as a five-hour fallback; `/usage` consumes no model quota. Codex: provider-specific quota detection. Grok: subscription usage ingestion with telemetry (time to first token, tokens per second, latency). When any model hits a confirmed quota wall, Orbit auto-retries the prompt on the tier's configured fallback model and cross-links the two pipeline cards with an explanation badge.
- **Condensed:** Live quota for Claude Max (5-hour + weekly), Antigravity (per-model), Codex, and Grok; on a quota wall Orbit auto-retries on the tier's fallback model.
- **Deep dive:** spec needed

### Quota auto-fallback
- **UI location:** Pipeline panel → queue cards (orange "⤵ fallback" badge on retry card; "↻ retried with <model>" on original)
- **MCP tool:** none
- **Status:** Shipped (#5217)
- **Summary:** When a queued prompt's primary model hits a confirmed quota wall, Orbit clones the prompt into a fresh auto-approved row targeting the tier's fallback model, shows a toast, and cross-links both cards. A fallback that also hits quota goes straight to FAILED with no second retry; a fallback that completes successfully resolves the lineage as SHIPPED, with fallback model attribution and no Retry.
- **Condensed:** On a confirmed quota wall, clones the prompt to a fresh auto-approved row on the fallback model, toasts, and cross-links both cards.
- **Deep dive:** spec needed

### Scheduled subscription session warmups
- **UI location:** Settings → Queue & Sessions → Session warmup
- **MCP tool:** none
- **Status:** Shipped (#5334)
- **Summary:** Schedule agent subscription sessions to warm up before queued work begins, with multiple alarms; each warmup uses the cheapest eligible model, and Antigravity warmups are restricted to Gemini models.
- **Condensed:** Warm subscription sessions on a multi-alarm schedule before queued work starts.
- **Deep dive:** spec needed

### Dev Tools API cost monitoring (admin)
- **UI location:** Dev Tools drawer → API Costs / API Usage / Sivants Models
- **MCP tool:** none
- **Status:** Shipped (#5665)
- **Summary:** Admin views of monthly AI spend from sivants-api (total, P90, per-user), local per-provider token usage from the `api_usage` table, editable internal Sivants model selections per call type, control over the selectable model catalogs (including the curated Antigravity catalog) for Antigravity, MiniMax, xAI and Zhipu, a Curated Models view to add or retire curated model entries through the sivants-api proxy, and an admin-only PixelLab funded-balance ledger (balance estimates, alerts, event history, funding and reconciliation forms).
- **Deep dive:** spec needed

### Sivants Credits
- **UI location:** Credits drawer (sidebar)
- **MCP tool:** none
- **Status:** Shipped (#2336a)
- **Summary:** Prepaid balance for Sivants-proxied AI features (image/video/premium models), purchased in bundles, never expiring; BYOK keys bypass credits entirely. Warm sidebar with balance hero, runway estimate, and transaction ledger.
- **Condensed:** Prepaid, never-expiring balance for Sivants-proxied AI (image/video/premium); BYOK bypasses credits. Balance hero, runway estimate, ledger.
- **Deep dive:** `context/credits-system.md`

### Developer API Usage Panel
- **UI location:** Settings -> Developer -> Advanced
- **MCP tool:** none
- **Status:** Shipped (#7984a)
- **Summary:** Developer settings include a read-only API Usage panel with 1hr/1d/7d/30d windows, total cost and tokens (compact top-line values with exact figures on hover and in tables), provider/model/call-type breakdowns, DeepSeek peak-hour indicators, subscription-vs-imputed accounting, bounded cross-node aggregation with shared filters and explicit incomplete-coverage indication, and a user-safe aggregate endpoint that ignores client-supplied user_id values.
- **Condensed:** Read-only usage with 1h/1d/7d/30d windows, total cost/tokens, provider/model/call-type breakdowns, and cross-node aggregation.
- **Deep dive:** spec needed

### Spend Gate — Two-Threshold Daily Cap
- **UI location:** Persistent top banner (auto-appears); state at `GET /api/spend-gate/state`; owner override `POST /api/spend-gate/raise-ceiling`
- **MCP tool:** none
- **Status:** Shipped (#4695)
- **Summary:** Governs Sivants-billed spend with a daily soft cap and a hard ceiling, plus a five-hour rolling hard cap on Apollo chat. Under the soft cap calls are subscription-covered (free); over it they draw from Sivants Credits; at the hard ceiling all Sivants spend is blocked until a manual same-day "raise ceiling" override (auto-resets at midnight, America/New_York). BYOK and free/local Orbit operations are never gated. The soft cap fails open on a sivants-api outage while the local hard ceiling still enforces.
- **Condensed:** Daily soft cap (subscription-covered) → credits → hard ceiling that blocks Sivants spend until a same-day override; BYOK and local ops never gated.
- **Deep dive:** spec needed

### Tripwire Alert — Non-Allowlist Model Billing Detection
- **UI location:** Persistent top banner (auto-appears)
- **MCP tool:** none
- **Status:** Shipped (#3995)
- **Summary:** Fires an alert whenever any model outside the Sivants-covered allowlist gets billed, helping users catch unexpected charges immediately.
- **Condensed:** Fires whenever a model outside the Sivants-covered allowlist is billed, so unexpected charges surface immediately.
- **Deep dive:** spec needed

### Intelligence Toggles — Background-Call Cost Controls
- **UI location:** Settings → Intelligence → "Automatic summaries & updates" + "Prompt review"
- **MCP tool:** none
- **Status:** Shipped (#3987)
- **Summary:** Adds user-facing toggles for previously-ungated background provider calls — code-impact pre-checks (wires the existing `codeImpactCheckEnabled` gate to a real checkbox), completion-note enrichment, reference-doc auto-updates, handoff profile/README updates, daily-summary narrative/patterns, and CLAUDE.md drift checks. Each toggle has a matching server-side short-circuit so turning it off truly stops the call (no api_usage row), and each shows a "Saving…" state while persisting. A read-only "Prompt review" row surfaces the existing Workflow/Model-Tier review gate (the #1 background spender) and a BYOK cost note reminds own-key users that every background call bills their provider key.
- **Condensed:** Per-feature switches for background provider calls (code-impact pre-checks, note enrichment, doc auto-updates, daily-summary narrative) each with a real server short-circuit.
- **Deep dive:** spec needed

### Orbit AI Engine — Independent Low/High Tier Model Pickers
- **UI location:** Settings → Intelligence → Orbit AI Engine
- **MCP tool:** none
- **Status:** Shipped (#3899)
- **Summary:** Replaces the single "Model Routing" dropdown with two independent pickers — a Low tier (Gemini Flash-Lite 3.1 or DeepSeek V4 Flash) and a High tier (Gemini Flash-Lite 3.1 or DeepSeek V4 Pro). The High tier is now the single source of truth for prompt review and high-tier Apollo actions, so the prompt-review model can never silently diverge again. Picking any DeepSeek model shows a China-hosting data-residency warning; both tiers default to Flash-Lite.
- **Condensed:** Independent Low and High tier model pickers; the High tier is the single source of truth for prompt review and high-tier Apollo actions.
- **Deep dive:** spec needed

---

## Onboarding & Setup

### First-launch onboarding
- **UI location:** First-launch overlay
- **MCP tool:** `orbit_set_onboarding_milestone`
- **Status:** Shipped (#5704)
- **Summary:** First run walks the user through alpha-invite validation (which gates Google/GitHub sign-in until accepted), auth, terms acceptance, agent detection, MCP setup (requiring a real external session, with an explicit skip, and branching connector, terminal and Apollo instructions by chat surface), Memtrace enablement with optional Memtrace license import to the vault, optional alpha/setup guidance, and dashboard handoff; returning verified users skip back to the dashboard.
- **Condensed:** Walks invite code, auth, terms, agent detection, MCP setup, Memtrace enablement, and dashboard handoff; returning users skip to the dashboard.
- **Deep dive:** `context/archive/onboarding-template.md` (onboarding vision spec needed)

### Apollo as Planner — guided onboarding arc
- **UI location:** Apollo (guided path)
- **MCP tool:** none
- **Status:** Shipped (#5592)
- **Summary:** On the guided path Apollo walks the user through the Qubic build (two inputs with curated world matching → queue theme build → generate/embed icons) in one continuous conversational voice that reacts to prior answers, detects available coding agents and picks a default without overriding an explicit choice, with dashboard highlight markers and spatial cues toward clickable controls, saved onboarding choices, a foundation phase ordered around agent, MCP, project import and orbit_doc, and a final walkthrough modal with take-home documentation in a draggable panel.
- **Condensed:** On the guided path Apollo walks the Qubic build (two inputs → queue build → generate/embed icons) with dashboard highlight markers and a final walkthrough.
- **Deep dive:** `context/core/apollo-onboarding-planner.md`

### Guided Phase 3 setup guide
- **UI location:** Onboarding / Apollo setup guide
- **MCP tool:** none
- **Status:** Shipped (#4601)
- **Summary:** Apollo's guided onboarding includes a Phase 3 "connect your AI to Orbit" card where users pick Claude, ChatGPT, or Cursor and drag a provider-specific setup guide into that AI's chat, with caveats for provider UI changes and trial tunnel behavior.
- **Condensed:** A 'connect your AI to Orbit' card where you pick Claude, ChatGPT, or Cursor and drag a provider-specific setup guide into that AI's chat.
- **Deep dive:** spec needed

### Qubic demo/game launcher
- **UI location:** Left sidebar -> Qubic; onboarding guided flow
- **MCP tool:** `qubic_create`
- **Status:** Shipped (#5599)
- **Summary:** Orbit bundles a Qubic demo/game launcher used by guided onboarding, with sidebar access, default-browser launch, share/download support, icon handoff from Image Studio/Apollo, and a curated 58-world hero library with validated overrides. Installation never happens silently: onboarding takes two inputs and Qubic installs only at the explicit creation step.
- **Deep dive:** spec needed

### Connect a Coding Agent (Power Up)
- **UI location:** Icons Ready screen; Settings → AI & Models → Agent Harnesses
- **MCP tool:** none
- **Status:** Shipped (#895)
- **Summary:** Explains the three execution options (Apollo default / Claude Max-Pro subscription / API key) in plain English with setup instructions; no pressure to switch.
- **Deep dive:** spec needed

### Free trial
- **UI location:** Sidebar footer trial banner; pricing and onboarding surfaces
- **MCP tool:** none
- **Status:** Shipped (#8229)
- **Summary:** 14-day full-Pro trial that bypasses free-tier limits with welcome copy and a persistent countdown banner. No card is needed and nothing is charged when it ends: the account moves to the free plan unless the user subscribes ($9.99/month), and the UI says what still works free, how to add an AI key for independent checks, and what Pro adds. Alpha accounts do not see trial surfaces (alpha access is described as free while Orbit is in alpha); trial messaging is for post-alpha users.
- **Condensed:** 14-day full-Pro trial for post-alpha users that bypasses free-tier limits with a persistent countdown. No card, no automatic charge: it ends on the free plan, and the UI says what still works free.
- **Deep dive:** spec needed

---

## Settings & Global Context

### Settings sidebar + ⌘K command palette
- **UI location:** Settings (⌘,/Ctrl+,); ⌘K/Ctrl+K palette
- **MCP tool:** none
- **Status:** Shipped (#2348, #2351, #2358)
- **Summary:** In-place flip of the projects sidebar into a searchable settings nav with grouped tabs, About/version/license content, command palette navigation, jump-to-control actions, and a redesigned Model Tiers & Agents tab.
- **Condensed:** In-place flip of the projects sidebar into a searchable settings nav with grouped tabs, About/version, and command-palette navigation.
- **Deep dive:** spec needed

### Execution tiers & Claude auth mode
- **UI location:** Settings → Model Tiers & Agents
- **MCP tool:** none
- **Status:** Shipped (#8089)
- **Summary:** Settings let users map low/medium/high/ludicrous tiers to providers, models, auth modes, effort (including xhigh and max for OpenAI/Codex), and fallbacks, starting from user-defined defaults (no forced built-in profiles). Model selection warns when the required Vault key alias is missing, provider model lists refresh automatically when older than 24 hours, and the catalog includes the GPT-5.6 Sol/Terra/Luna, GPT-6.1 Sol, Claude Sonnet 5.5 and Claude Haiku 5.5 options. Claude runs, usage checks and auth checks use Orbit's own login in `~/.orbit/claude-spawn-config` rather than the operator's `~/.claude` login; near-expiry tokens refresh before auth is declared lost, and genuine auth loss is detected and surfaced as a re-login banner instead of a silent runner failure.
- **Condensed:** Map low/medium/high/ludicrous tiers to providers, models, auth modes, effort, and fallbacks; Claude auth refreshes automatically and loss surfaces as a re-login banner.
- **Deep dive:** spec needed

### Local AI providers (API executor)
- **UI location:** Settings → Model Tiers & Agents
- **MCP tool:** none
- **Status:** Shipped (#3026)
- **Summary:** Model Tiers can route any complexity tier to a local or custom OpenAI-compatible endpoint — DeepSeek, MiniMax, Ollama, LM Studio, or a custom base URL — in addition to the standard cloud providers. The API executor runs with a curated safe subset of Orbit MCP tools (file reads, shell, git, context) and blocks vault, deploy, and billing tools.
- **Condensed:** Route any tier to a local/custom OpenAI-compatible endpoint (DeepSeek, Ollama, LM Studio); runs with a safe MCP subset, blocks vault/deploy/billing tools.
- **Deep dive:** spec needed

### Agent harness registry, routing, permissions, and native runners
- **UI location:** Settings → AI & Models; Pipeline diagnostics
- **MCP tool:** none
- **Status:** Shipped (#7125)
- **Summary:** Orbit detects registered coding harnesses, lets model tiers choose primary and fallback harnesses, and runs native CodeWhale, Grok, and OpenCode CLIs with explicit access posture and workspace/host boundaries after preflight checks; it launches the agent the user selected or refuses with the reason, never silently substituting Claude Code. Agent Sessions use runner-owned permission rules, per-run PTY versus headless decisions and fallback reasons are persisted and surfaced (with a cost-guard warning on unexpected headless fallback), and runner model defaults include Grok 4.6 and AGY Gemini 3.8 Flash.
- **Condensed:** Route prompts through tested harnesses with explicit permissions and boundaries, never silently swapping the agent.
- **Deep dive:** `src/coding-runner-registry.js`, `src/agent-harness-runtime.js`, `src/harness-permissions.js`

### Global Context
- **UI location:** Settings → Global Context; dashboard Global Context panel
- **MCP tool:** `orbit_write_global_context`, `orbit_append_global_context`
- **Status:** Shipped (#717)
- **Summary:** Two-layer context system - installer defaults in resources/defaults/global/ overridden completely by user files in ~/.orbit/global/ - edited from Settings -> Global Context with (default)/(custom) badges, View default, Reset to default, and deep links from other UI surfaces.
- **Condensed:** Two-layer context — installer defaults overridden by user files in ~/.orbit/global/ — with (default)/(custom) badges and Reset to default.
- **Deep dive:** spec needed

### Conventions viewer + sync-rules
- **UI location:** Settings → Conventions (all (?) help icons deep-link here)
- **MCP tool:** none
- **Status:** Shipped (#719)
- **Summary:** Renders `workflow.md` as searchable HTML with a TOC and "Why" blocks, a Custom/Default badge, and a Reset intro; the rules feed CLAUDE.md/AGENTS.md/GEMINI.md generation.
- **Condensed:** Renders workflow.md as searchable HTML with TOC and 'Why' blocks; the rules feed CLAUDE.md / AGENTS.md / GEMINI.md generation.
- **Deep dive:** spec needed

### Project rule-file audit and reconciliation
- **UI location:** CLI `orbit rules`; Settings → project → Regenerate agent files
- **MCP tool:** none
- **Status:** Shipped (#7017)
- **Summary:** Audits each project's `ORBIT.md`, `AGENTS.md`, and `CLAUDE.md` against the versioned contract, distinguishes generated and custom drift, and repairs safe classes with backups while preserving hand-written content; `context/rules.md` is embedded complete into all three files, truncation from sampling is disclosed, redundant global templates are suppressed, and queued-run worktree guidance is kept apart from external-session guidance. Interactive and queued rules are separated: `AGENTS.md` and `CLAUDE.md` carry the interactive planning and queueing guidance, while `ORBIT.md` is a short assigned-execution contract (no inlined reference excerpts or prompt-authoring procedures) that queued Codex and Claude launches receive exactly once with interactive root-rule discovery suppressed per invocation; project-owned coding rules stay in `context/rules.md`, custom files are preserved and generated-file upgrades keep backups.
- **Condensed:** Audit and safely reconcile generated agent rule files while preserving custom instructions.
- **Deep dive:** `context/project-rule-files.md`

### Tasks sidebar
- **UI location:** Right-rail Tasks panel
- **MCP tool:** `orbit_tasks_create`, `orbit_tasks_update`, `orbit_tasks_delete`
- **Status:** Shipped (#2309, #2319, #2333)
- **Summary:** Grouped task panel (Smart / Project / Flat modes) with metadata chips, inline editing, schedule/priority popovers, Smart drag-and-drop, undo, and per-node "Assigned to".
- **Condensed:** Grouped task panel (Smart / Project / Flat) with metadata chips, inline editing, schedule/priority popovers, drag-and-drop, and undo.
- **Deep dive:** spec needed

### Boards workspace, organization, and shared window
- **UI location:** Sidebar → Boards (discoverable from every project); Dashboard → Boards window; Apollo
- **MCP tool:** Board MCP tools (seven REST-backed agent operations, with CLI Markdown read mode)
- **Status:** Shipped (#7141)
- **Summary:** Boards provides durable storage, all-project indexing with index-first opening and actions taken directly from the index, archive restore, history, organization, MCP and Apollo context, board item/checklist cards with a grouped checklist rail, and a display-aware shared window holding multiple boards in adjustable split panes that restores panes, order, rails, dividers, and bounds; a single Board item or a whole Board can pop out into its own window.
- **Condensed:** Organize Boards across projects and open them together in a restorable shared window; pop boards out on their own.
- **Deep dive:** `src/modules/boards-panel.js`, `src/boards/store.js`, `electron/boards-window-layout.js`

### Bug report submission
- **UI location:** Feedback / bug report modal
- **MCP tool:** none
- **Status:** Shipped (#7559)
- **Summary:** Submit bug reports through the authenticated Sivants API (replacing the local GitHub-token path); unsent reports queue locally, and the modal reports whether a report was accepted, saved locally for later delivery, or blocked by sign-in or service failure.
- **Condensed:** Send bug reports through your Sivants account; unsent reports queue locally.
- **Deep dive:** spec needed

---

## Desktop App, Updates & Server Health

### Server status and startup readiness
- **UI location:** Desktop sidebar server badge; dashboard and server-status surfaces; Settings sidebar footer; Diagnostics panel
- **MCP tool:** none
- **Status:** Shipped (#7218)
- **Summary:** Shows whether Orbit is still booting based on essential startup readiness (process launch, port binding, essential readiness, first response, dashboard readiness) rather than the first HTTP response; startup past 90 seconds reports an actionable stalled phase and crashed or unreachable servers leave the booting state at once. Status copy is consistent ("Server online", "Server slow" only for an explicit slow presentation state, plus critical, offline and transitional labels), and the health badge reflects operator-relevant responsiveness rather than a short-loop average that can stay falsely red.
- **Condensed:** Truthful server status: booting vs ready, stalled-startup detection, and a health badge based on real responsiveness.
- **Deep dive:** `src/dashboard.html`, `src/modules/settings-sidebar.js`

### Desktop server-down takeover and fresh relaunch
- **UI location:** Desktop dashboard → server-down takeover
- **MCP tool:** none
- **Status:** Shipped (#6681)
- **Summary:** Replaces stale desktop windows with a server-down view showing the last failure and cache age; Relaunch Orbit starts a fresh process and reports a redacted failure in place when recovery cannot start. A dashboard load that returns an HTTP error page is treated as failed and retried automatically, with a Ctrl+R hint.
- **Condensed:** See truthful server-down state and relaunch Orbit from the takeover screen.
- **Deep dive:** `src/modules/server-down-state.js`, `src/fresh-relaunch.js`

### Stale development launch choice
- **UI location:** Loading screen during a stale development launch
- **MCP tool:** none
- **Status:** Shipped (#7044)
- **Summary:** When Orbit detects a stale development launch, the loading screen lets the user choose to park and catch up or start anyway.
- **Condensed:** Choose to catch up or start anyway when a development launch is stale.
- **Deep dive:** spec needed

### Updates
- **UI location:** Shared desktop taskbar update indicator; Settings → Updates
- **MCP tool:** none
- **Status:** Shipped (#5232)
- **Summary:** A persistent in-app taskbar indicator shows application-update status (live changes, update actions, state-based styling) rather than relying only on an operating-system notification, and a dedicated Settings → Updates panel supports a manual check, an automatic-update preference, applying an available update, and resetting in-app update state.
- **Condensed:** See update status in the taskbar and check, apply, or reset updates from Settings.
- **Deep dive:** spec needed

### Cache controls and build information
- **UI location:** Settings
- **MCP tool:** none
- **Status:** Shipped (#7023)
- **Summary:** Provides cache-clearing controls, build information, a pinned Settings tab, and Force Update and Reset controls for the installed PWA.
- **Condensed:** Clear Orbit caches, force-update the PWA, and inspect build information from Settings.
- **Deep dive:** spec needed

### Per-machine app header tint
- **UI location:** Hidden Dev Tools drawer → Machine Header Tint
- **MCP tool:** none
- **Status:** Shipped (#6723)
- **Summary:** Each installation can keep the default header, choose a light-blue identifier, or derive a legible tint from local node identity without syncing the preference.
- **Condensed:** Visually identify a local Orbit installation without changing synced configuration.
- **Deep dive:** `src/modules/header-tint.js`, `src/routes/devtools.js`

### Spelling correction context menu
- **UI location:** Global Electron text-editing context menu
- **MCP tool:** none
- **Status:** Shipped (#5043)
- **Summary:** Right-clicking misspelled text offers spelling corrections alongside the standard editing actions across Orbit web contents.
- **Condensed:** Right-click a misspelled word to pick a correction.
- **Deep dive:** spec needed

---

## Glossary & Learning

### Glossary (Reading List) & Learning Atlas
- **UI location:** Titlebar book icon / Ctrl-Cmd+?; Learning Atlas map view
- **MCP tool:** none
- **Status:** Shipped (#8109)
- **Summary:** Categorized term Reading List (search, A–Z rail, pin/recent/need-review, term detail pages) and the Learning Atlas map with ~25 learning paths in a collapsible sidebar, published as a public Glossary and Atlas, with a host-agnostic video slot on path pages; community term suggestions mirror to Discord.
- **Condensed:** Categorized term Reading List (search, A–Z rail, pins) and the Learning Atlas map with ~25 learning paths and path videos.
- **Deep dive:** `context/atlas-paths-draft.md`

### Orbit documentation site guides
- **UI location:** Orbit documentation site → How-to Guides; Troubleshooting
- **MCP tool:** none
- **Status:** Shipped (#4672)
- **Summary:** The documentation site provides how-to guides for API and agentic benchmark runs, applying benchmark winners, Sweep review and Convergence modes, per-prompt and tier effort settings, and Spend Gate, Tripwire and Intelligence controls, plus troubleshooting pages for Benchmark Mode, Convergence Gate, database-provider failures and Spend Gate/Tripwire/intelligence issues.
- **Condensed:** How-to and troubleshooting pages for benchmarks, Convergence Gate, effort tuning, and spend controls.
- **Deep dive:** spec needed

### In-app Guide window
- **UI location:** Bottom bar → Guide
- **MCP tool:** none
- **Status:** Shipped (#4694)
- **Summary:** Opens a native, searchable in-app documentation window with a category-organized capability registry and navigation for How Orbit works, Setup checklist, Core features, and Reference; "How Orbit Works" is a concise three-screen walkthrough that replaced the longer seven-screen conversation introduction.
- **Condensed:** Searchable in-app guide to Orbit's setup, core features, and reference registry, with a short How Orbit Works walkthrough.
- **Deep dive:** context/design-references/design_handoff_guide_and_modal/README.md

---

## Reach

### DanceOS integration
- **UI location:** Settings → Integrations → Your Apps
- **MCP tool:** 18 `orbit_danceos_*` tools
- **Status:** Shipped (#8014)
- **Summary:** Built-in proxy to the DanceOS (Reach) MCP server for email-marketing workflows (contacts, tags, campaigns, sequences, inbox), with scope-split vault keys and a destructive-action confirmation on campaign send. Opt-in: the integration entry and tools appear only when a DanceOS (Reach) key is configured, and tool-list changes are announced to connected clients.
- **Deep dive:** spec needed

---

## Landing / Waitlist

### Orbit landing waitlist
- **UI location:** orbitdev.app landing site (sivants-api backed)
- **MCP tool:** none
- **Status:** Shipped (2026-05-28)
- **Summary:** Waitlist form posting to sivants-api with `?ref=` attribution, a live position/referral widget after join, `/r/:code` referral redirects, and shareable `/waitlist/:code` position pages.
- **Deep dive:** spec needed

---

## Core MCP Tools & Integrations

### Status, completions & handoff tools
- **UI location:** n/a (MCP / any AI chat)
- **MCP tool:** `orbit_status`, `orbit_get_completions`, `orbit_get_context`, `orbit_handoff`, `orbit_list_projects`, `orbit_create_project`
- **Status:** Shipped (#2009, #2165)
- **Summary:** Read live project state, completion history, and project context; `orbit_handoff` owns reading+writing handoff files under `context/handoffs/` (content-first writes, history preserved).
- **Condensed:** Read live project state, completion history, and context; orbit_handoff reads+writes handoff files with history preserved.
- **Deep dive:** spec needed

### Git, shell & GitHub tools
- **UI location:** n/a (MCP)
- **MCP tool:** `orbit_git_status/log/diff/show`, `orbit_exec_shell`, `orbit_github_prs/issues/actions/branches`, `orbit_github_issue_create/pr`
- **Status:** Shipped (#1660, #1698)
- **Summary:** Read-only git inspection, an allowlisted shell-exec tool (diagnostics, `npm run/list/outdated`, `$env:` injection) gated to registered project roots, and GitHub PR/issue/actions reads + creation.
- **Condensed:** Read-only git inspection, an allowlisted shell-exec gated to registered roots, and GitHub PR/issue/actions reads + creation.
- **Deep dive:** spec needed

### Cloud / DB / deploy provider tools
- **UI location:** n/a (MCP); Settings → Integrations
- **MCP tool:** `orbit_vercel_*`, `orbit_railway_*`, `orbit_neon_*`, `orbit_supabase_*`, `orbit_firestore_*`, `orbit_stripe_*`, `orbit_sentry_*`
- **Status:** Shipped (#2.0+)
- **Summary:** Built-in MCP tools (no external MCP URL) for Vercel/Railway deploys + env, Neon/Supabase/Firestore queries + schema, Stripe revenue/customers, and Sentry errors/issues, keyed from the Vault.
- **Condensed:** Built-in MCP tools (no external URL) for deploys+env, DB queries+schema, Stripe revenue, and Sentry errors, keyed from the Vault.
- **Deep dive:** spec needed

### Captures
- **UI location:** Captures panel; mobile Captures tab
- **MCP tool:** `orbit_list_captures`, `orbit_get_capture`, `orbit_get_capture_image`, `orbit_update_capture`, `orbit_delete_capture`, `orbit_capture_stats`
- **Status:** Shipped (#4.0 / Capture SDK)
- **Summary:** Screenshot/photo capture pipeline (open-source Capacitor SDK) surfaced in a Captures panel and viewable/queryable via MCP.
- **Condensed:** Screenshot/photo capture pipeline (Capacitor SDK) surfaced in a Captures panel and viewable/queryable via MCP.
- **Feedback modal capture:** the feedback dialog now reuses Orbit's screen-source capture APIs from inside the modal, shows an inline thumbnail picker when multiple screens exist, and falls back to Ctrl+V image paste in the same screenshot slot.
- **Deep dive:** `context/mobile-studio-api.md`

### Explicit MCP working sessions
- **UI location:** External MCP clients; Orbit working-session context
- **MCP tool:** Orbit MCP working-session API
- **Status:** Shipped (#7179a)
- **Summary:** External MCP clients can obtain an opaque working-session handle tied to the authenticated caller, task label and project; it survives reconnects and Orbit restarts so one task keeps one isolated worktree, while control-plane and read-only calls (queueing, settings, boards, findings, completion registration, handoff reads) run without provisioning a worktree.
- **Condensed:** MCP clients get a stable task-scoped working session with one isolated worktree per task.
- **Deep dive:** spec needed

### Project-scoped authenticated MCP tokens
- **UI location:** Project-scoped MCP access; AI chat / MCP clients
- **MCP tool:** Orbit MCP server
- **Status:** Shipped (#5212)
- **Summary:** Authenticated, project-scoped readonly MCP tokens whose scope — not spoofable request headers — governs tool listing, invocation and project identity, so a session can be bound to one project.
- **Condensed:** Give MCP clients readonly access bound to a single project.
- **Deep dive:** spec needed

---

## Sweep, Browser & Verified Surfaces

### Sweep reviewer surface
- **UI location:** Titlebar workspace switcher → Sweep (full-canvas workspace)
- **MCP tool:** none
- **Status:** Shipped (#5291)
- **Summary:** Orbit embeds the Sweep reviewer as a dedicated full-canvas workspace (it replaced the former left-sidebar drawer), starts the Sweep sidecar with health-gated startup, waits for its viewer to answer, and returns grounded visual-review verdicts for prompts or target surfaces without directly modifying project code; the reviewer check can also run headless without the interactive workspace.
- **Condensed:** Embeds the Sweep reviewer in a full-canvas workspace and returns grounded visual-review verdicts without modifying code.
- **Deep dive:** spec needed

### Convergence Gate
- **UI location:** Pipeline / Queue / Coordinator; REST /api/sweep-convergence/run and /api/sweep-convergence/result
- **MCP tool:** none
- **Status:** Shipped (#4615a)
- **Summary:** Runs Sweep reviewer output through a bounded Mode A/B convergence loop. Mode A prepares one sandboxed fix prompt for human approval; Mode B can auto-approve, wait for the fix, enqueue a rebuild, rerun the reviewer, stop on clean/no-progress/oscillation/max-iteration bounds, persist the result, and surface a pending human-merge card instead of merging automatically.
- **Condensed:** Runs Sweep output through a bounded fix→rebuild→re-review loop; Mode A prepares one fix for approval, Mode B auto-iterates to clean, then a human merge card.
- **Deep dive:** src/sweep-convergence.js, src/routes/sweep-convergence.js, src/convergence-gate.js

### Global browser
- **UI location:** Left sidebar -> Browser
- **MCP tool:** none
- **Status:** Shipped (prompt unknown; present in src/dashboard.html)
- **Summary:** Orbit includes an embedded global browser with tab navigation, back/forward/reload controls, address entry, external-open support, crash reload handling, data clearing, and Qubic download affordances when viewing the bundled game.
- **Condensed:** Embedded browser with tabs, navigation controls, address entry, external-open, crash reload, and Qubic download affordances.
- **Deep dive:** spec needed

### Project file browser
- **UI location:** Project window -> Files; right rail file browser
- **MCP tool:** orbit_read_file, orbit_list_files, orbit_write_file, orbit_delete_file
- **Status:** Shipped (prompt unknown; present in src/dashboard.html and src/mcp-server.js)
- **Summary:** Orbit includes project file browsing and editing surfaces for inspecting trees, opening files, creating/renaming/deleting items, and invoking the same local file operations exposed to MCP clients.
- **Condensed:** Browse trees, open files, create/rename/delete, and invoke the same local file operations exposed to MCP clients.
- **Deep dive:** spec needed

### Project roadmap tab
- **UI location:** Project window -> Roadmap
- **MCP tool:** none
- **Status:** Shipped (prompt unknown; present in src/dashboard.html)
- **Summary:** Project windows include a Roadmap tab for planning context alongside queue, docs, servers, preview, files, deployment, database, and code graph state.
- **Condensed:** A Roadmap tab for planning context alongside queue, docs, servers, preview, files, deploy, database, and code graph.
- **Deep dive:** spec needed

---

## Benchmark Mode

### Benchmark Mode Phase 1 — API mode
- **UI location:** Benchmark Mode; read-only verdict view at `/benchmark/view/:id`
- **MCP tool:** `orbit_benchmark_results`
- **Status:** Shipped (#8097)
- **Summary:** Benchmark Mode can create, auto-launch, monitor, cancel, review, and read API-mode benchmark jobs through REST and MCP: each job fans out model rows, applies outputs in per-run worktrees, runs verification/static health (including graded numeric scores), reports pass@k/cost/tokens/timing from a single pricing catalog (unpriced models stay unknown rather than $0.00), and shows a Pareto verdict with live run state. Reviews and judging use durable archived response evidence and configurable Luna defaults with fallback, and judge usage is recorded; runs are production-faithful (system prompt applied, thinking off, reply cap), and media samples can generate one image or video artifact per run through Image Studio.
- **Deep dive:** `src/benchmark-*.js` + `src/routes/benchmark.js`; spec `context/specs/benchmark-mode-spec-v2.md`; QA `scripts/qa/qa-benchmark-api-3862.mjs`. Agentic mode and quality Layers 3–5 (Memtrace, Apollo rubric, community corpus) are out of Phase-1 scope.

### Benchmark Mode MCP lifecycle tools
- **UI location:** Benchmark Mode; AI chat / MCP clients
- **MCP tool:** orbit_benchmark_create, orbit_benchmark_results, orbit_benchmark_review
- **Status:** Shipped (#8098)
- **Summary:** MCP clients can create and auto-launch benchmark jobs, list or read job results, run the benchmark review phase using the same REST lifecycle that powers Benchmark Mode, and grade jobs created outside the app including their corpus contributions.
- **Deep dive:** src/mcp-server.js, src/routes/benchmark.js

### Benchmark Mode agentic runs
- **UI location:** Benchmark Mode -> builder / run conditions
- **MCP tool:** orbit_benchmark_create, orbit_benchmark_results, orbit_benchmark_review
- **Status:** Shipped (#8100)
- **Summary:** Benchmark jobs can run in agentic mode with Claude/Codex runner rows, tier/effort settings, per-run worktrees, workspace-vs-clean context modes, and Memtrace on/off condition tracking for evaluating coding-agent performance rather than only API text-generation output; shipped prompts can be replayed as agentic benchmarks from their base commit.
- **Condensed:** Fan a task across model/agent rows in per-run worktrees, report pass@k / cost / tokens / timing, and show a Pareto verdict; agentic mode compares real coding agents and can replay shipped prompts.
- **Deep dive:** src/benchmark-agentic-executor.js, src/benchmark-store.js, src/routes/benchmark.js

### Benchmark Apply Winner
- **UI location:** Benchmark Mode -> results / winning run
- **MCP tool:** `orbit_benchmark_apply`
- **Status:** Shipped (#4724)
- **Summary:** Apply a benchmark winner's agentic-run diff to the real project as uncommitted working-tree changes. Orbit requires a clean tree, rehearses the patch in a disposable worktree before touching the project, never auto-commits, and offers verification without running it automatically.
- **Condensed:** Apply a benchmark winner's diff straight into your project, safely and uncommitted.
- **Deep dive:** context/specs/benchmark-mode-spec-v2.md

### Prose benchmarks with user-authored rubrics
- **UI location:** Benchmark Mode → New benchmark → Advanced; prose verdict
- **MCP tool:** `orbit_benchmark_create`, `orbit_benchmark_results`
- **Status:** Shipped (#6352)
- **Summary:** Benchmark Mode compares plain-text responses against an ordered user rubric and shows pass/fail evidence without code-only metrics.
- **Condensed:** Evaluate text responses against a rubric with criterion-level evidence.
- **Deep dive:** `src/benchmark-schema.js`, `src/benchmark-review.js`, `src/modules/benchmark-mode.js`

### Benchmark image attachments
- **UI location:** Benchmark Mode builder
- **MCP tool:** `orbit_benchmark_create`
- **Status:** Shipped (#5676)
- **Summary:** Supports image attachments for API benchmarks and MCP-created benchmark jobs.
- **Condensed:** Include images in API benchmark jobs.
- **Deep dive:** spec needed

### xAI Grok benchmark provider
- **UI location:** Benchmark Mode → model/provider picker
- **MCP tool:** none
- **Status:** Shipped (#5740)
- **Summary:** Adds xAI/Grok as an OpenAI-compatible benchmark provider.
- **Condensed:** Compare xAI/Grok in Benchmark Mode.
- **Deep dive:** spec needed

### Benchmark project switcher and Sandbox creation
- **UI location:** Benchmark Mode left project rail / header / empty state
- **MCP tool:** none
- **Status:** Shipped (#7122)
- **Summary:** Switches benchmark projects in-tab from a persistent left project rail (with a distinct All projects scope, persisted project scopes and explicit no-project states) and creates a Sandbox in one action using the shared project scaffold path.
- **Condensed:** Switch benchmark projects from a left rail and create a Sandbox from Benchmark Mode.
- **Deep dive:** spec needed

### Benchmark review-pass history
- **UI location:** Benchmark Mode → verdict / review history
- **MCP tool:** none
- **Status:** Shipped (#6377)
- **Summary:** Shows review-pass history with immutable summaries, validity labels, default selection, explicit empty-information flags, and per-run/per-goal comparison for benchmark verdicts.
- **Condensed:** Inspect and compare benchmark review passes, including explicit empty results.
- **Deep dive:** spec needed

### Benchmark verdict prompt disclosure
- **UI location:** Benchmark Mode → verdict header → View full prompt
- **MCP tool:** none
- **Status:** Shipped (#6793)
- **Summary:** Benchmark verdicts retain a short title while exposing the complete escaped prompt with preserved line breaks and scrolling for long content.
- **Condensed:** Inspect the complete prompt behind a compact benchmark verdict title.
- **Deep dive:** `src/modules/benchmark-mode.js`

### Benchmark corpus contribution consent
- **UI location:** Benchmark verdict → Optional · the corpus; Benchmark Mode → Data
- **MCP tool:** none
- **Status:** Shipped (#6754)
- **Summary:** Completed benchmark runs can be reduced to metrics-only contributions after explicit per-run or global consent, with local waiting, complete shared/never lists, and revocation before sharing.
- **Condensed:** Control metrics-only benchmark contribution with explicit consent and revocation.
- **Deep dive:** `context/specs/benchmark-aggregate-data-optin-addendum.md`

---

## MCP Tool Families

### Web Fetch MCP tool
- **UI location:** AI chat / MCP clients
- **MCP tool:** orbit_web_fetch
- **Status:** Shipped (prompt unknown; present in src/mcp-server.js)
- **Summary:** MCP clients can fetch HTTP/HTTPS URLs through Orbit and receive stripped plain-text content with configurable character bounds for documentation, article, API-response, or planning context.
- **Condensed:** Fetch HTTP/HTTPS URLs through Orbit and get stripped plain-text with configurable bounds for docs/article/API context.
- **Deep dive:** spec needed

### Project settings MCP tools
- **UI location:** Settings; AI chat / MCP clients
- **MCP tool:** orbit_get_project_settings, orbit_set_project_setting
- **Status:** Shipped (prompt unknown; present in src/mcp-server.js)
- **Summary:** MCP clients can inspect and update registered project settings through Orbit's validated config path, including snake_case alias normalization and protected-key blocking for path/slug/id/color fields.
- **Deep dive:** spec needed

### Node inventory and relay MCP tools
- **UI location:** Multi-Node / Relay surfaces; AI chat / MCP clients
- **MCP tool:** orbit_list_nodes, relay_status, relay_channels, relay_history, relay_poll, relay_post
- **Status:** Shipped (#8076)
- **Summary:** Orbit exposes account node inventory and Bridge relay channels through MCP so clients can list machines, inspect channel health/history, poll inbound messages, and queue outbound relay posts for approval; MCP tool results announce waiting Bridge messages until the user reads them.
- **Deep dive:** spec needed

### Stripe billing MCP tools
- **UI location:** AI chat / MCP clients; Settings -> Integrations
- **MCP tool:** orbit_stripe_summary, orbit_stripe_customers, orbit_stripe_revenue
- **Status:** Shipped (prompt unknown; present in src/mcp-server.js)
- **Summary:** Orbit exposes read-only Stripe billing summaries, customer/subscription lists, and revenue aggregates to MCP clients using configured Stripe credentials.
- **Deep dive:** spec needed

### App Store and Play Store status tools
- **UI location:** Project window -> Mobile Builds; AI chat / MCP clients
- **MCP tool:** orbit_appstore_status, orbit_appstore_builds, orbit_playstore_status
- **Status:** Shipped (prompt unknown; present in src/mcp-server.js)
- **Summary:** Orbit can read mobile release status through MCP, including App Store Connect latest build/version review state, recent TestFlight builds, and Google Play production/internal testing track status.
- **Deep dive:** spec needed

### Sentry issue tools
- **UI location:** Settings -> Integrations; AI chat / MCP clients
- **MCP tool:** orbit_sentry_errors, orbit_sentry_issues, orbit_sentry_resolve
- **Status:** Shipped (prompt unknown; present in src/mcp-server.js)
- **Summary:** Orbit can list recent Sentry error events and issues for configured projects and can resolve a specific Sentry issue through an approval-gated MCP write tool.
- **Deep dive:** spec needed

### Firestore database tools
- **UI location:** Project window -> Database tab; AI chat / MCP clients
- **MCP tool:** orbit_firestore_query, orbit_firestore_collections, orbit_firestore_schema
- **Status:** Shipped (prompt unknown; present in src/mcp-server.js)
- **Summary:** Orbit exposes Firestore collection listing, schema sampling, and filtered/ordered collection queries alongside its SQL database integrations.
- **Deep dive:** spec needed

### Slack and Discord notification tools
- **UI location:** Settings -> Integrations; AI chat / MCP clients
- **MCP tool:** orbit_slack_notify, orbit_slack_deploy_notify, orbit_discord_notify
- **Status:** Shipped (prompt unknown; present in src/mcp-server.js)
- **Summary:** Orbit can send approval-gated Slack messages, formatted deploy notifications, and Discord webhook messages for configured projects through MCP clients.
- **Deep dive:** spec needed

### Godot project tools
- **UI location:** AI chat / MCP clients
- **MCP tool:** orbit_godot_list_projects, orbit_godot_get_project_info, orbit_godot_launch_editor, orbit_godot_run_project, orbit_godot_stop_project, orbit_godot_get_debug_output, orbit_godot_get_version, orbit_godot_create_scene, orbit_godot_add_node, orbit_godot_save_scene
- **Status:** Shipped (prompt unknown; present in src/mcp-server.js)
- **Summary:** Orbit can proxy Godot project discovery, metadata, editor launch, run/stop/debug output, version checks, scene creation, node insertion, and scene saves to a configured Godot backend.
- **Deep dive:** spec needed

---

## Architecture (load-bearing facts)

_Not user features, but canonical for any agent reasoning about Orbit. Deep dive: `context/specs/archive/orbit-product-spec-v3.0.md`._

- **Electron ⟂ Server split:** the Orbit Server is a separate sidecar process managed by Electron over HTTP (localhost:4853) — NOT a child of Electron's main process. The Electron app loads and runs without the server.
- **System files:** all under `~/.orbit/` (config.json, vault.json, queue.db, global/, locks/, logs/, memory/), path constants in `src/paths.js`.
- **Queue:** SQLite (`~/.orbit/queue.db`) replaces ORCHESTRATOR.md; `running` rows reset to `pending` on restart.
- **Remote access:** Cloudflare Tunnel (independent Windows Service) + Wake Receiver service (port 4854) + SSE keep-alive pings; mobile authenticates with a vault shared secret.

---

## Tier 2 specs needed (priority order)
Subsystems deep enough to warrant a dedicated Tier 2 file. Existing source material noted; a future prompt writes each spec and updates the matching registry "Deep dive" link.

1. **Coordinator Mode** — decompose, worktrees, Gate 1/2, Apollo verification, model routing, parked-PTY lifecycle. Source: `context/coordinator-mode.md`, COMPLETION_LOG (#2264, #763b, #2811-era PTY lifecycle).
2. **Queue & execution lifecycle** — staging/approval/routing, PTY vs headless spawn, grace/heartbeat/inactivity monitors, completion finalization. Source: COMPLETION_LOG (#2725, #2811, #2819), product spec §Queue.
3. **Sandbox** — sessions vs sidecar, promote/discard/diff, cleanup. Source: `context/sandbox-architecture-v2.md`, `context/sandbox-mode.md`.
4. **Multi-Node Relay & Node MCP** — peer model, routing tiers, reconnect reconciliation, MCP tokens, Bridge. Source: `context/multi-node-relay-alpha-scope.md`, `context/relay-spec-v1.2.md`.
5. **Apollo** — context injection, action system, voice, artifacts, persistence/handoff, onboarding arc. Source: `context/core/apollo-onboarding-planner.md`, COMPLETION_LOG (#1190a, #2154, #2266, #2354).
6. **Connections / external MCP** — connect/classify/enable, testing/debug, gallery, untrusted-description handling. Source: `context/apollo-phase8a/8b/8c-preflight.md`, `context/apollo-phase9a-preflight.md`.
7. **QA Intelligence** — script tiers, mapping.json, result states, Flash integration, security model. Source: `context/specs/archive/orbit-product-spec-v3.0.md` (Phase 7b).
8. **Vault & secrets** — scoping/resolution, backups, OAuth recovery. Source: `context/vault-key-storage.md`, `context/vault-oauth-recovery-design.md`.
9. **Image Studio** — modes, providers, Icon Gen pipeline, `is_*` API surface. Source: `context/core/apollo-is-integration.md`.
10. **Plugins** — loader, event bus, plugin MCP tools, Discord capabilities. Source: `context/plugin-ecosystem.md`.
11. **Credits & pricing** — bundles, markup, BYOK split, trial. Source: `context/credits-system.md`.
12. **MCP tool catalog** — full per-tool reference (params, scopes, node routing). Source: §"MCP Tools — Intent to Tool Mapping" in `orbit-reference.md` + live `/mcp-v2`.

---

## Notes

- **Coordinator Mode is a shared substrate.** It is built and wired on both the backend (detection by tag or title, `orbit_decompose` to phased gated subtasks, worktree-per-subtask, integration branch with integration QA, Gate 1 and Gate 2) and the frontend, and has been proven end to end (coordinator job #38, Mobile PWA v2.0, prompt #2765a). Benchmark Mode agentic runs reuse its per-run worktree logic, and Security Mode's scan → fix → verify → merge flow has the same shape.
