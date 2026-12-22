---
title: Run a Prompt in a Sandbox
description: Execute a prompt in an isolated worktree, review the result, and promote or discard it.
---

Use a sandbox when a prompt is risky enough that you don't want it touching your main branch until you've seen the result.

## Steps

1. In the **New Prompt** modal, set **Run In: Sandbox** instead of Live.
2. Queue and approve the prompt as usual. It runs in an isolated git worktree.
3. When it finishes, open the **Sandbox Sessions** panel and review:
   - **View Cumulative Diff** to see everything the session changed.
4. Decide:
   - **Promote** — merges into your default branch through a throwaway temp worktree.
   - **Discard** — throws the session away.

## If a session freezes

Any of these gets you out: the titlebar exit button, the banner action, <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>X</kbd>, or the automatic exit after three failed starts.

## Cleaning up

Orphaned worktrees, branches, and session rows are detected in the background. Clear them under **Settings → Queue & Sessions → Sandbox** with per-item Clean Up or Ignore.

## Related

- [Sandbox](/docs/concepts/sandbox/)
- [Sandbox Issues](/docs/troubleshooting/sandbox-issues/)
