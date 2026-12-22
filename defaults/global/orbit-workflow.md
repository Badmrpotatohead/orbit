# Orbit Workflow

This is the compact cross-project contract. The fuller authoring guide is in
`workflow.md`; the injected run preamble wins if the two ever differ.

## Prompt format

```text
[Project] Prompt #NNN — Feature description
complexity: low|medium|high|ludicrous|local
depends_on: #NNN

## Context
## Task
## Verification
## FAILURE CONDITIONS
```

`depends_on` and `model:` are optional. A dependency is only the prompt number
with its leading `#`; never append annotation text. Use the number assigned by
the queue, including any collision suffix.

## Execution

1. Queue and deliberately approve the complete prompt.
2. Orbit runs the configured agent in a captured interactive PTY.
3. The agent changes only the active project, preserves unrelated work, and
   verifies the result.
4. The agent stages explicit task-owned paths and commits before any completion
   archive entry.
5. The agent emits the exact structured completion report requested by the run
   preamble.

If the PTY emits a structured `needs_input` request, answer it through Orbit so
the same session resumes.

## Finalization modes

- **Shared worktree:** after the task commit succeeds, prepend the requested
  detailed entry to `COMPLETION_LOG.archive.md`.
- **Isolated worktree:** do not edit completion logs; Orbit projects history
  after integration.

`COMPLETION_LOG.md` is the compact active index. A log-only change is not a
shipped implementation.

## Project reference scheme

Routine durable behavior changes go only to
`context/core/<slug>-reference-delta.md`. Reconciliation produces immutable
`context/core/<slug>-reference-vN.md` snapshots and resets the delta. The old
`context/<slug>-reference.md` path is legacy history, not a file agents maintain.

## Safety

Respect the active project boundary, use Memtrace/code search before broad
reads when available, preserve shared-worktree changes owned by other tasks,
and never bypass Orbit's commit guard.
