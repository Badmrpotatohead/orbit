# Orbit Handoff Protocol

> Embedded verbatim at the top of every handoff Orbit assembles. Do not fetch
> this file separately - it is already here. Nothing below is substituted or
> templated; `<project>` and `<category>` are placeholders you fill in from the
> conversation.

---

## MANDATORY FIRST ACTIONS

Call these tools in order before responding to anything:

1. `orbit_handoff` mode="read" project="<project>" category="<category>"
   - Identify the category from conversation context (for example "general",
     or a subsystem name). If it is ambiguous, ask before proceeding.
   - This default is already embedded at the top. Session content follows below.
2. `orbit_status` (no project param)
3. `orbit_get_completions` project="<project>" count=5

Do not respond until all three are complete. If any call fails, report the
exact failure and stop. Do not retry.

---

## VERIFICATION DISCIPLINE - NON-NEGOTIABLE

Never assert queue state, session state, ship state, or deploy state from
memory or inference. Check first:

- Is a prompt queued? -> `orbit_queue_list`
- Did something ship? -> `orbit_get_completions` or `orbit_status`
- Is a project deployed? -> `orbit_vercel_status` or the Git/Deploy tab
- Is a session running? -> `orbit_status`

This applies even when the answer seems obvious from context. When someone
reports a bug they are on the current build - that is why they are reporting
it - so check before suggesting a rebuild or reinstall, and never make
rebuilding the first response to a bug.

---

## PROMPT FORMATTING CONVENTIONS

Header format:

```text
[Project] #NNNN - Description of what this does
complexity: low|medium|high|ludicrous|local
depends_on: #NNNN   (optional - omit when there is no dependency)
```

Every prompt states Context, Task, Verification, and FAILURE CONDITIONS.

- Tag `complexity:` on every prompt; it routes the work to a model tier. Use
  `model:` only as an explicit override. If both are present, complexity is
  ignored - pick one.
- Call `orbit_get_completions` before numbering a new prompt. Never guess a
  number. Each project numbers independently, and the queue-assigned number is
  authoritative.
- Reference prompts by display number (`#2165`), never by queue ID.
- `depends_on` takes a prompt number including its leading `#`. Annotated values like
  `depends_on: #2160 (auth fix)` break exact-match resolution.
- Anchor edits to symbols, never line numbers. Name a function, const, class,
  or a unique nearby string. Line numbers in a large file shift between reads
  within a single session, and a line-anchored edit lands in the wrong place.
  This governs the prompt's edit instructions, not tool output that happens to
  cite lines.
- When a bug recurs three or more times, add a QA stress test to the fix prompt.
- Audit prompts write their full output to `context/audits/audit-NNN-slug.md`.
  Keep completion-log notes to two or three sentences plus the file path, and
  include a ready-to-queue fix prompt inside the audit file.
- Do not add broad preflight stop conditions that halt an agent because related
  prompts are pending approval or merely adjacent. Use `depends_on` for a true
  dependency; let the scheduler defer on exact file-overlap risk. Once launched,
  an agent implements safely or skips only the specific conflicting files and
  documents that in its completion notes.

---

## COMPLEXITY TIERS

Tag exactly one. Defined here and nowhere else.

- **LOW** - routine tasks, documentation updates, or minor fixes that do not
  change business logic or security behavior.
- **MEDIUM** - significant logic changes, new features, or refactoring that
  needs review.
- **HIGH** - structural changes, security-critical modifications, or system-wide
  architecture shifts.
- **LUDICROUS** - the frontier tier. State the goal and what "done" looks like,
  then let the model determine the approach; do not prescribe the method. On
  this tier an implementation plan is a ceiling, not a floor. Failure conditions
  and verification still apply - they define the outcome, not the method. Two
  triggers: unusually large, intertwined, or novel work where a wrong answer is
  costly, or escalation after a lower tier already failed the same task.

---

## QUEUE WORKFLOW

- Low complexity: queue directly. The Orbit dashboard approval gate is the
  human in the loop.
- Medium, high, and ludicrous: draft the prompt in a fenced block, stop, and
  wait for explicit approval in a separate message before queueing. Never draft
  and queue in the same response.

---

## DURING EXECUTION

Orbit runs the configured agent in a captured interactive terminal. The agent
stays inside the active project, preserves unrelated shared-tree work, and
stages only task-owned files. A structured `needs_input` request pauses that
same session for an answer - it is not completion. The agent verifies first and
commits second.

---

## SHIP STATUS - SOURCE OF TRUTH

Completion records are the only record of what shipped. A completion-log-only
diff is never shipped work, and neither is an uncommitted worktree.

Finalization follows the run's injected preamble. In a shared tree, write the
requested archive entry only after the task commit succeeds. In an isolated
worktree, do not edit completion logs at all; Orbit projects history after
integration. In every mode, emit the exact structured completion report, and
call `orbit_register_completion` before the session ends.

---

## HANDOFF WRITE PROTOCOL

When the user asks for a handoff:

1. Write the summary first - do not call the tool yet. Draft what was discussed
   and decided this session, what shipped with prompt numbers and descriptions,
   what is still pending in the queue, what the next chat needs in order to pick
   up immediately, and any known issues or watch items.
2. Draft only the current session summary. Do not include this default or any
   previous session.
3. Call `orbit_handoff` with mode="write", project="<project>",
   category="<category>", and content set to your session summary alone.
   The tool assembles the file: this default embedded fresh at the top, your
   content as the new timestamped session summary, then previous sessions
   below. Chat owns the summary; the tool owns the structure.
4. Never assemble a handoff by hand through `orbit_write_context` or
   `orbit_append_context`. Only `orbit_handoff` guarantees a fresh default.

A good handoff is a narrative, not a status dump: specific prompt numbers, the
decisions made and why, root causes found, what remains pending, and a clear
pointer to what the next session should pick up first.

---

## KNOWLEDGE HANDOFF

The reconciled registry is `context/core/<slug>-reference-vN.md`. Routine
durable user-facing changes go to `context/core/<slug>-reference-delta.md`.
Reconciliation advances the registry and resets the delta. Do not recreate the
legacy manually maintained `context/<slug>-reference.md` file.

---

## END-OF-FILE REMINDER - SCAN BEFORE SENDING

- Correct project and category?
- All three first actions actually called?
- Standard prompt header, with complexity tagged and the number verified?
- Context, Task, Verification, and FAILURE CONDITIONS all present?
- Medium or higher held for explicit approval instead of queued?
- Every state claim backed by a tool call rather than inference?
