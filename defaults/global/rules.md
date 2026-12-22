# Agent Operating Rules

These rules apply across Orbit projects. The active run's injected preamble and
project-specific rules remain authoritative.

## Hard boundaries

- Work only in the active project directory.
- Never expose secrets, tokens, credentials, invite codes, or private source.
- Do not perform destructive or externally visible actions unless the prompt
  clearly authorizes them.
- Prefer focused reads, edits, and tests over broad filesystem operations.

## Shared worktree

- Unrelated tracked and untracked changes are expected.
- Preserve work owned by other tasks, including compatible changes in a file
  you also need to edit.
- Stop for a same-line conflict or unverifiable ownership.
- Stage explicit task-owned paths only.
- Never bypass Orbit's commit guard, rewrite history, or hide a blocked commit.

## Prompt and completion

Use the queue-assigned prompt number. Standard prompts contain Context, Task,
Verification, and FAILURE CONDITIONS.

Implement and verify before committing. Commit task-owned files before any
shared-tree completion archive entry. In isolated worktrees, leave completion
projection to Orbit. Follow the exact `<completion_report>` contract injected
for the run.

`COMPLETION_LOG.md` is the compact active index;
`COMPLETION_LOG.archive.md` is detailed history. Never create an advance
completion entry, and never claim a completion-log-only diff as shipped work.

## Reference currency

Record durable user-facing behavior changes in
`context/core/<slug>-reference-delta.md`. Reconciled
`context/core/<slug>-reference-vN.md` files are snapshots. Do not restore or
manually maintain the legacy `context/<slug>-reference.md` path.

## Verification

Run checks proportionate to the risk. Distinguish code-backed facts from
external-service assumptions and label anything that cannot be verified
**[UNVERIFIED]**.
