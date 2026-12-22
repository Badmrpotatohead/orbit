Saved coding replays are copied into Orbit's `benchmark-replays/coding` storage
on first use, or with `node scripts/benchmark-replay.mjs import`.

In Benchmark Mode, open Advanced and choose **Replay a shipped prompt**. The
picker includes saved tasks for the selected project and shipped queue records.
Selecting a record fills its original prompt, the fix commit's first parent,
added/modified tests, and the verification command. Replay runs use agentic code
mode, clean context, and disabled integrations.

New jobs also accept `base_commit`, `fix_commit`, `hidden_tests` (repository-relative
paths), `verify_command`, and optional `verify_env`. A `replay_id` selects a saved
task or a shipped queue record instead. Full commit hashes are required. The
agent sees the base checkout; modified tests retain their **base** version until
the agent exits. Orbit captures the agent's diff and static health against that
base, then overwrites the oracle paths with fix-commit blobs and verifies.
Existing tests edited by the agent are included in its captured diff.

The dependency-resolution hook loads packages from the main checkout without
creating links in the worktree. Import rewrites `NODE_OPTIONS` to the hook in
Orbit's storage. Original task metadata and standalone reviews are retained.
Every imported task carries the warning that #7955 and #8027 tests pin names
the original prompt does not specify.

For a local reproduction:

```powershell
node scripts/benchmark-replay.mjs run blc-1049 claude claude-haiku-5-5 medium
node scripts/benchmark-replay.mjs run blc-1049 codex gpt-6-luna high
```

The command stores the transcript, base hash, agent diff, verification, and
standalone comparison in `benchmark-replays/results`. Set
`ORBIT_REPLAY_OUTPUT_DIR` to choose a different artifact directory.
Haiku's standalone BLC result passes; Luna's fails an assertion that pins a
removed visibility helper. Agent runs can vary; comparison metadata reports
the observed match instead of changing the oracle to force one.

The sandbox blocks Git transports and shims railway, vercel, gh, and netlify
on PATH. It disables Git hooks, limits Claude settings to project/local with
an empty strict MCP configuration, and gives Codex an isolated auth-only home
with apps/plugins/MCP disabled through its JS entry. This is CLI isolation,
not a security boundary against deliberately bypassing PATH or changing the
environment. Worktree cleanup uses the existing benchmark ownership authority.
