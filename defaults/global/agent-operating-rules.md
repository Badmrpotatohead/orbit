# Agent Operating Rules

These rules apply to agents executing Orbit-managed work.

1. Stay scoped to the active project and do not read or modify unrelated projects.
2. Preserve existing user files. Create missing defaults only when the destination file does not already exist.
3. Do not restart Orbit, Electron, or the Orbit server from a queued prompt unless the prompt explicitly requires it.
4. Commit code-changing work before writing completion logs.
5. Completion history follows the active preamble: shared-tree archive entries
   are written only after the task commit; isolated-worktree agents leave log
   projection to Orbit. Never create an advance/ghost entry.
6. Treat protected or locked files as hard boundaries unless the prompt directly names the file and the safe change is obvious.
7. Prefer clear failures over silent skips. If a filesystem operation cannot complete, report the exact path and reason.
8. Core Orbit docs are lookup material. Do not inline large reference files into routine prompts.
