# Orbit smoke test runners

`scripts/smoke/orbit-smoke-test.mjs` is an opt-in local smoke-test harness for a built or already-running Orbit instance. It is not wired into `npm test`, CI, build, or release scripts.

`scripts/smoke/orbit-runner-matrix-smoke.mjs` is the Part B runner matrix harness. It imports Part A's queue, polling, project setup, and runner metadata helpers, then queues one smoke prompt each for Claude Code, Codex, and Antigravity.

`scripts/smoke/orbit-full-smoke-test.mjs` is the full isolated harness. It launches a built Orbit app with a fresh `ORBIT_CONFIG_DIR`, proves the launched instance resolved its queue DB, vault, project registry, and captures directory inside that sandbox, preflights runner credentials, auto-approves only its own per-run smoke prompts, runs the Part B matrix verifier, then closes the app and deletes the sandbox.

## Run it

Use an already-running Orbit instance:

```powershell
$env:ORBIT_SMOKE_BASE_URL = "http://127.0.0.1:<port>"
node scripts/smoke/orbit-smoke-test.mjs
```

Or launch a built app first:

```powershell
$env:ORBIT_SMOKE_APP_PATH = "C:\path\to\Orbit.exe"
node scripts/smoke/orbit-smoke-test.mjs
```

Run the three-runner matrix against an already-running instance:

```powershell
$env:ORBIT_SMOKE_BASE_URL = "http://127.0.0.1:<port>"
node scripts/smoke/orbit-runner-matrix-smoke.mjs
```

Run the full isolated matrix against a built app:

```powershell
$env:ORBIT_SMOKE_APP_PATH = "C:\path\to\Orbit.exe"
npm run smoke-test:full
```

If `ORBIT_SMOKE_APP_PATH` is set without `ORBIT_SMOKE_BASE_URL`, either script polls `http://127.0.0.1:<port>` using `ORBIT_SMOKE_PORT`, then `ORBIT_PORT`, then `4853`.

The scripts refuse to run unless one of `ORBIT_SMOKE_BASE_URL` or `ORBIT_SMOKE_APP_PATH` is supplied.

## What Part A verifies

- Health polling through `/api/health` or `/health`, with a default 75 second timeout.
- Queue isolation before adding noise. By default, active queue rows fail the run. Set `ORBIT_SMOKE_WAIT_FOR_QUIET=1` to wait for a quiet queue.
- Reuse of the local `test` project, or creation through the local REST project endpoint `POST /api/projects`.
- Queueing one clearly marked low-complexity smoke prompt through `POST /prompt/:project`.
- Polling the queue row through `GET /api/queue/item/:id`.
- Separate reporting for queue-wait time and run time.
- Readback of the actual runner from queue row metadata.

## What Part A does not verify

- No runner forcing.
- No Claude Code / Codex / Antigravity matrix.
- No artifact verification.
- No cleanup of queue rows, completion rows, or the Test project.

Those are reserved for Part B after the infrastructure is proven.

## What Part B verifies

- Explicit runner selection through the Part A-confirmed `model` request field:
  - Claude model IDs resolve to the `claude` runner.
  - GPT/OpenAI model IDs resolve to the `codex` runner.
  - Gemini model IDs resolve to the `antigravity` runner.
- Readback of the actual runner from `metadata.launchRunner`; missing or mismatched values fail the runner.
- Genuine completed/shipped queue state, not completion state alone.
- Changed-file/artifact metadata includes the expected smoke file.
- The expected smoke file exists in the Test project and contains exactly `ok`.
- Finalization mismatch detection when a raw transcript shows a clean completion signal but the queue row ends failed or retrying.

Part B initializes the Test project as a git repository if needed. Before each runner queues, the harness pre-seeds that runner's deterministic file with non-`ok` content. The runner must overwrite the same path with `ok`, so repeated smoke runs do not accumulate files and still produce a changed-file artifact:

- Claude Code: `smoke/smoke-claude.txt`
- Codex: `smoke/smoke-codex.txt`
- Antigravity: `smoke/smoke-antigravity.txt`

## What the full harness verifies

- Creates a new temp config directory named `orbit-smoke-{timestamp}-{random}` under the OS temp directory for every run.
- Launches the built app with `ORBIT_CONFIG_DIR` pointing at that temp directory.
- Queries the launched app's smoke-only diagnostic endpoint and fails before queueing if `orbitDir`, `queueDb`, `vaultPath`, `projectRegistryPath`, or `capturesDir` resolve outside the temp directory.
- Verifies Claude Code, Codex, and Antigravity can authenticate from OS-user-level CLI state outside `ORBIT_CONFIG_DIR`; it never copies Orbit vault secrets into the sandbox. If Antigravity settings or CLI auth cannot be proven, the run hard-stops with `isolated Antigravity auth unavailable`.
- Creates the Test project inside the sandbox, not from the user's real project registry.
- Auto-approves only rows matching all smoke invariants: process env enabled, sandbox path proof passed, `metadata.smokeTest === true`, the per-run random `metadata.smokeRunId` matches, and the row was queued after the smoke process started.
- Reuses Part B's matrix verifier for shipped state, changed-file/artifact evidence, assigned-runner metadata, artifact contents, and finalization-mismatch detection.
- Terminates the launched instance and verifies both process exit and health endpoint shutdown.
- Deletes the temp config directory with Windows-aware retries unless `ORBIT_SMOKE_KEEP_TEMP=1` is set.
- Prints the actual runner, provider, and model used for each runner because the test invokes real AI runners and may incur real usage/cost.

## Runner field investigation

The local enqueue endpoint used by the dashboard is `POST /prompt/:project`. The request fields available in `src/server.js` are:

- URL param: `project`
- JSON body: `content`
- JSON body: `complexity`
- JSON body: `model`
- JSON body: `source`

There is no direct local REST field that explicitly forces `claude`, `codex`, or `antigravity`. Runner selection is currently derived from model/provider resolution:

- `anthropic` maps to `claude`
- `openai` maps to `codex`
- `google` maps to `antigravity`

For actual runner readback, `GET /api/queue/item/:id` returns the full queue row. After a prompt is accepted by a runner, `src/queue.js` writes `metadata.launchRunner`. Supporting readback fields include `claimed_by`, `launch_state`, `started_at`, `completed_at`, `model`, and metadata fields such as `launchSessionId`, `resolvedProvider`, and `resolvedModel` when present.

Because `metadata.launchRunner` is the field that proves which runner actually executed the prompt, the Part A smoke script fails if a prompt completes or stops without that field. The Part B matrix also fails a runner when this field is present but does not match the requested runner.

## Cost and side effects

The executables print their expected cost and side effects before doing work. A normal Part A run may:

- Create or reuse the `test` Orbit project.
- Queue one low-complexity smoke prompt.
- Spend one low-cost agent run.
- Require the usual queue approval path.

A normal Part B run may:

- Create or reuse the `test` Orbit project.
- Initialize git in the Test project if needed.
- Queue three low-complexity smoke prompts.
- Spend up to three low-cost agent runs.
- Require the usual queue approval path.

The scripts do not bypass approvals and do not remove any artifacts they create.

The full harness is the exception: it bypasses manual approval only for its own tokened smoke rows inside the temp `ORBIT_CONFIG_DIR`, then removes the launched app and sandbox after verification.

## Useful environment variables

- `ORBIT_SMOKE_BASE_URL`: target an already-running instance.
- `ORBIT_SMOKE_APP_PATH`: launch a built app first.
- `ORBIT_SMOKE_PORT`: port to poll when launching a built app without a base URL.
- `ORBIT_SMOKE_WAIT_FOR_QUIET=1`: wait instead of failing when the queue is active.
- `ORBIT_SMOKE_MODEL`: optional model value passed to `POST /prompt/:project`.
- `ORBIT_SMOKE_CLAUDE_MODEL`: optional Claude model for Part B. Defaults to `claude-haiku-4-5`.
- `ORBIT_SMOKE_CODEX_MODEL`: optional OpenAI model for Part B. Defaults to `gpt-5.4-mini`.
- `ORBIT_SMOKE_AGY_MODEL`: optional Gemini model for Part B. Defaults to `gemini-3.5-flash-low`.
- `ORBIT_SMOKE_ALLOW_SKIP_AGY=1`: explicitly allow the Antigravity row to be skipped on machines where Antigravity is not expected to be configured.
- `ORBIT_SMOKE_TEST_PROJECT_PATH`: local path used if the `test` project must be created.
- `ORBIT_SMOKE_FULL_TIMEOUT_MS`: overall full-smoke timeout.
- `ORBIT_SMOKE_HEALTH_TIMEOUT_MS`: health polling timeout.
- `ORBIT_SMOKE_QUEUE_WAIT_TIMEOUT_MS`: timeout before a queued prompt is considered stuck before runner launch.
- `ORBIT_SMOKE_RUN_TIMEOUT_MS`: timeout after a prompt has started.
- `ORBIT_SMOKE_KEEP_APP=1`: keep a launched built app running after the script exits.
- `ORBIT_SMOKE_KEEP_TEMP=1`: keep the full-smoke sandbox directory for debugging.
