# Orbit Development Workflow

## Agent quick contract

Use this prompt shape:

```text
[Project] Prompt #NNN — Feature description
complexity: low|medium|high|ludicrous|local
audit: true|false
depends_on: #NNN
model: provider/model

## Context
## Task
## Verification
## FAILURE CONDITIONS
```

`audit:` is optional. Include it only when useful; use `true` only when the
operator explicitly requested an audit and `false` otherwise. The queue does
not require this line. `depends_on:` and `model:` are also optional. A
dependency is only the prompt number with its leading `#`; never append
annotation text. Use `model:` only for an intentional routing override. The
queue-assigned prompt number is authoritative.

## Complexity and queueing

- **low** — routine documentation, bookkeeping, or minor fixes that do not
  change business logic or security protocols. Queue directly; the dashboard
  is the human approval gate.
- **medium** — significant logic changes, new features, or refactoring. Draft
  the complete prompt and wait for explicit approval in a separate message
  before queueing.
- **high** — structural, security-critical, or system-wide architecture
  changes. Draft the complete prompt and wait for explicit approval in a
  separate message before queueing.
- **ludicrous** — unusually large, intertwined, or novel work where a wrong
  answer is costly, or escalation after a lower tier failed. State the goal and
  definition of done without prescribing the implementation method; draft and
  wait for explicit approval before queueing.

Work only in the active project. Preserve unrelated shared-worktree changes and
stage only task-owned files. Implement and verify first; commit those files
second. Follow the injected finalization contract exactly: a shared-tree run
prepends `COMPLETION_LOG.archive.md` only after its commit succeeds, while an
isolated-worktree run leaves completion-log projection to Orbit after
integration. Always end with the required structured completion report.

Current project knowledge lives in
`context/core/<slug>-reference-delta.md`. Reconciliation creates immutable
`context/core/<slug>-reference-vN.md` registries and resets the delta. Never
restore the legacy rule that agents manually update
`context/<slug>-reference.md`.

## Prompt lifecycle

1. Draft the prompt in Orbit or a planning conversation.
2. Optionally request a review for complex or high-risk work.
3. Queue the prompt for the intended project.
4. Review the complete queued text and approve it deliberately.
5. Orbit starts the configured runner in an interactive captured terminal.
6. The runner works, verifies, commits, and emits its structured completion
   report.
7. Orbit finalizes the run and projects completion history according to the
   active worktree mode.

Approval is a human decision point. Do not assume an approved prompt grants
authority for unrelated repositories, destructive cleanup, or external
publishing.

## Writing a prompt

### Header

```text
[ProjectName] Prompt #NNN — Concise outcome
complexity: low|medium|high|ludicrous|local
audit: true|false
depends_on: #NNN
model: provider/model
```

- **ProjectName** must match the registered project.
- **Prompt number** is sequential for that project. Orbit may add a collision
  suffix; once queued, use the assigned value everywhere.
- **complexity** is the standard routing hint, including the `ludicrous`
  frontier tier.
- **audit** is optional. Use `true` only when the operator explicitly
  requested an audit; the queue does not require this line.
- **depends_on** is optional and blocks execution until the referenced work is
  complete. Cross-project dependencies use the queue's supported project form.
- **model** is optional. Omit it for normal routing.

### Required sections

- **Context** — why the work exists and which current behavior is wrong.
- **Task** — concrete implementation boundaries and desired behavior.
- **Verification** — commands and observable acceptance checks.
- **FAILURE CONDITIONS** — outcomes that would make a confident-looking change
  unacceptable.

Add a file-path boundary when similar surfaces exist. For example, a phone/PWA
UI issue must name the mobile React surface rather than a desktop or backend
file with a similar name.

## Shared-worktree discipline

Orbit snapshots the starting tree and tracks task ownership. Unrelated tracked
or untracked changes are expected.

- Continue when ownership evidence shows the other changes are unrelated.
- Preserve compatible edits already present in a target file.
- Stop only for a same-line conflict or when ownership cannot be verified.
- Never reset, stash, revert, delete, stage, or commit another task's work.
- Stage explicit task-owned paths through Orbit's commit guard.
- Report quarantined or blocked commits truthfully; do not bypass the guard or
  rewrite history.

## Interactive execution and input

Queued CLI work runs in a PTY-backed session so output and interactive state can
survive normal UI navigation. If the runner emits the structured
`{"orbit":"needs_input",...}` sentinel, Orbit parks that run for input and
resumes the same session after the answer. A runner must not declare completion
while it is waiting for input.

Ordinary ambiguity should be resolved from the prompt and current code. Use the
input sentinel only when the work genuinely cannot continue without a user
decision.

## Git and finalization

The injected prompt preamble is authoritative for the current run. Its normal
implementation order is:

1. Make and verify task changes.
2. Stage explicit task-owned paths and commit with
   `[Project] Prompt #N — Description`.
3. After the commit succeeds, perform the worktree-mode-specific completion
   projection.
4. Emit the exact structured `<completion_report>` requested by the preamble.

`COMMIT: none` is valid only for an expected no-change/deploy result or a genuine
read-only audit. Audits that produce findings must save them under
`context/audits/` and commit the artifact.

### Completion history

- `COMPLETION_LOG.md` is a compact active index maintained by Orbit's
  projection/compaction flow.
- `COMPLETION_LOG.archive.md` is the durable detailed history.
- In a shared-tree run, write the requested archive entry only **after** the
  task commit. Never include an advance/ghost entry in the implementation
  commit.
- In an isolated worktree, do not edit either log. Orbit projects the result
  after successful integration.
- A log-only diff does not prove that work shipped.

## Reference currency

The reference system is intentionally split:

- `context/core/<slug>-reference-delta.md` — the only routine agent-authored
  reference file; record durable user-facing behavior changes here.
- `context/core/<slug>-reference-vN.md` — reconciled snapshots generated from
  the previous registry plus delta.
- `context/<slug>-reference.md` — legacy/history only. Do not recreate it and do
  not instruct agents to maintain it manually.

Consult the highest versioned registry plus the live delta before broad
architectural work. Avoid adding implementation trivia, bug-fix narration, or
one-off diagnostics to the delta.

## Verification standard

Match verification effort to risk:

- run focused tests for the changed contract;
- run a build or syntax check when generated/bundled output is affected;
- inspect user-visible copy and states when UI cannot be opened;
- state any unverified external-service behavior explicitly;
- never claim a live visual check when project settings require a static
  fallback.
