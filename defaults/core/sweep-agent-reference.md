# Sweep — Agent Reference
_Updated: 2026-07-06 · Status: The Sweep harness itself is a standalone project (`C:/Sivants Projects/Sweep`). Orbit-side integration is landed and live for two pieces: the reviewer role (headless verdict ingestion) and the Convergence Gate (automated fix loop, shipped #4615a). Current subject targets: `imagestudio`, `sweep-viewer`. Canonical deep docs live in the sweep project's context (`sweep-reference.md`, `sweep-spec.md`, `verdict-schema.md`, `accept-schema.md`, `reachability-lane.md`) — fetch via `orbit_get_context_file` with `project="sweep"`. This file is the distilled agent-facing summary; when Sweep or its Orbit-side wiring advance, update from the canonical files and current code, don't hand-evolve this one._

## What Sweep is

Sweep is an automated visual + functional QA harness. It drives a running app surface-by-surface, captures screenshots and DOM, compares against static Design HTML references through layered gates (mask → deterministic pixel → structural diff → metered VLM judgment), runs functional smoke checks, and produces grounded, per-surface verdicts.

On the Orbit side, two pieces consume that verdict:
- **The reviewer role** (`src/sweep-reviewer.js`, #4516) — spawns Sweep's `harness/check.js --target <slug>` headlessly and parses the canonical verdict envelope.
- **The Convergence Gate** (`src/convergence-gate.js` + `src/sweep-convergence.js` + `src/routes/sweep-convergence.js`, #4615/#4615a) — takes that verdict and, depending on mode, either queues one human-approved fix or runs a fully automated fix-rebuild-reverify loop. This is live, not a future integration.

What Sweep is NOT: there is still no MCP tool surface for any of this (no `orbit_sweep_*` tools). Convergence is invoked via REST only, localhost-guarded — an agent on the same machine can call the endpoint directly; a remote MCP client cannot call it as a tool today.

## Core commands (run from the Sweep project root)

- `node harness/run.js` — full visual pipeline over all registered surfaces of the target: launch app once, drive + capture each surface with reset between (no cross-surface bleed), render → mask → pixel-gate → structural diff → VLM judge → build one grounded fix per surface. Includes sensitivity controls (gold-flattened CTA + gross geometry-shift) on the Video surface.
- `node harness/smoke.js` — functional smoke only: drives surfaces with no mockup/diff/VLM. Only uncaught page errors / unhandled rejections are `smoke-fail`; console errors and 4xx/5xx are low-severity context. `--positive-control` injects a sentinel throw and hard-fails unless it's detected (proves the harness can see failures).
- `node harness/dispatch.js <surface>` — human-gated dispatch of a surface's grounded fix to the subject project's Orbit queue. DRY-RUNS BY DEFAULT (previews the exact `orbit_queue_prompt` payload, fires nothing). See Dispatch rules below. This is the manual/harness-side path — distinct from the Convergence Gate's automated dispatch (see next section).

## Convergence Gate (Orbit-side, live)

Entry point: `POST /api/sweep-convergence/run` with `{ project, target? }` (localhost-guarded, returns 202 immediately, runs async). Result readback: `GET /api/sweep-convergence/result?project=&target=`.

Flow: resolve the reviewer target for the project → run the reviewer check to get an initial verdict → feed it into `runConvergenceGate()`. If the verdict is ungrounded or has zero actionable findings, it terminates immediately (`reviewer_error` or `clean`) with a persisted result — no fix is ever queued for a clean or broken verdict.

**Mode A (default unless configured otherwise):** queues exactly one fix prompt and stops, returning `pending_human_fix_approval`. The human approves it manually in the normal queue UI like any other prompt. No loop, no auto-rebuild.

**Mode B (opt-in per project/target via `convergenceSettingsForTarget()`):** fully automated loop — auto-approves the queued fix, waits for it to reach a terminal queue status, runs a rebuild in an isolated sandbox session, re-runs the reviewer check, and repeats against the new verdict's actionable-finding fingerprint set. Stops on: the fingerprint set going empty (resolved), hitting `maxIterations` (a configured bound, persisted as `bound_hit`/`max_iterations`), or — per the loop's fingerprint-history tracking — detecting no forward progress between iterations.

Every terminal state is persisted to a `convergence_results` table (project, target, mode, status, reason, iteration count, verdict details). Rows requiring human judgment are exposed directly from that table through the dedicated Sweep convergence alerts endpoint and `sweep-convergence-alert` event. Alert identity is deterministic from project, target, coordinator, and final-verdict reference; the UI upserts by identity and removes the alert when the row resolves or is superseded.

Settings live under a per-project/target config key (`sweepConvergence` family) controlling mode (A/B) and `maxIterations`. Do not assume defaults — read `convergenceSettingsForTarget()` in convergence-gate.js or the project's actual config before claiming a specific default value.

## Reference pipeline (#30–#33 layers, strictly bounded)

- `node harness/discover-references.js` — static-only scan of Design HTML in `references/<target>/` → `out/<target>/reference/manifest.{json,md}`. Reads HTML as text; never executes scripts or fetches remote assets.
- `node harness/map-references.js` — adds AUTHORED app-driver metadata (`harness/reference-mappings/<target>.js`) → `mapped-manifest`. Mapping statuses: `mapped`, `needs-fixture`, `reference-only`, `unmapped`, `unsupported`. No candidate becomes `mapped` by name inference — explicit record only.
- `node harness/capture-mapped-references.js --target <t>` — executes ONLY `mapped` records; captures Design-reference + app screenshot pairs → `capture-manifest` + `captures/`. Skipped statuses are reporting-only.
- `node harness/compare-reference-captures.js --target <t>` — deterministic pixel comparison of `captured` pairs only → `comparison-manifest`. No VLM, no fixes, no dispatch.
- `node harness/judge-reference-captures.js --target <t>` — VLM judgment of `compared` pairs using the main pipeline's mask rule. Pixel-clean pairs short-circuit (`verdict:"match"`, `vlmSkipped:true`, `cost:0`). Reference-only: never writes `diff/` records or touches the dispatch ledger.

Each layer's status vocabulary means exactly what it says and nothing more: `mapped` ≠ executed, `captured` ≠ compared, `compared` ≠ passed, a verdict ≠ dispatched. Never claim a later-stage state from an earlier-stage artifact.

## Surface registry

`config/surfaces.js` in the Sweep project pins each surface's exact driver, scope root, and design mockup — hand-authored, no runtime name-matching. Three driver shapes: mode-panel (`switchMode` → `#panel-X`), modal (open + section-switch, scoped to overlay), shell (persistent chrome by explicit selectors). Each surface resolves to exactly one honest status: `match`, `diff`, `needs-setup`, or `failed-capture`. A fabricated diff is never produced for a surface that can't be driven.

(Note: `.sweep/surfaces.js` scaffolded into Orbit projects is the future integration seam, distinct from the harness's `config/surfaces.js`. Do not conflate them.)

## Output store

Everything is target-scoped under `out/<target>/` in the Sweep project: `diff/<surface>.json` + `diff/_summary.{json,md}` (the navigator feed), `smoke/`, `reference/`, `dispatch/ledger.json`, plus `impl/` and `dom/` captures. `out/portfolio.json` is a derived view regenerated at run end — never hand-edit it.

## Reading verdicts

Per-surface diff records carry: status, findings (deterministic structural findings merged with deduped VLM findings), VLM tier/model/token/estimated-cost, and a claim→item mapping so every fix claim traces to a real finding. Full schemas: `verdict-schema.md` and `accept-schema.md` in the sweep project context. Grounded means grounded — if a fix claim has no persisted finding behind it, the grounding gate rejects it. The Convergence Gate's `isGroundedReviewerVerdict()` check enforces this at the Orbit-side entry point too — an ungrounded verdict never enters the fix loop.

## Dispatch rules (non-negotiable for agents)

1. Manual/harness dispatch (`harness/dispatch.js`) is a separate, human-gated action — NEVER part of a diff/judgment pass.
2. `dispatch.js` dry-runs by default and never embeds an MCP client. The runner agent makes the real `orbit_queue_prompt` call, then records the returned id with `--record --queued-id <id>`. Failures are recorded with `--fail` and never fall back to the live queue.
3. The grounding gate refuses: fixes not fully derived from persisted findings, fixes for `match` records, and fixes with no actionable items.
4. The dedup ledger blocks re-queuing an identical fix and blocks stacking a revision while a prior fix is in-flight. Never bypass or hand-edit the ledger.
5. Dispatched fixes are tagged `[Image Studio]` (or the subject project) with NO number — Orbit assigns it.
6. The Convergence Gate's own dispatch (Mode A/B) is separate machinery from `dispatch.js` — it queues through `queueConvergenceIteration()` directly rather than the harness dispatch script, but honors the same principle: Mode A requires a human approval click; Mode B auto-approves only within its own bounded loop, never touching unrelated queue rows.

## Design reference contract (when asking for references)

One static, self-contained HTML/CSS file per screen per meaningful state: opens with no build step, no CDN/remote assets, self-hosted fonts, fixed sample data, animations at rest, correct target viewport, filename matching screen id + state suffix. Runtime prototypes, CDN mocks, and Figma/image exports are NOT valid primary references — they create false diffs that look like Sweep bugs.

## Cost behavior

The pixel and structural layers are free. VLM judgment is metered (tier, provider, model, tokens, estimated cost recorded per call); pixel-clean pairs skip the VLM entirely. Prefer smoke or deterministic layers when a question doesn't need visual judgment. Convergence Gate Mode B multiplies VLM cost by iteration count — each rebuild triggers a fresh reviewer check, bounded by `maxIterations`.

## Current limitations

- No Orbit MCP tool surface for either the reviewer role or Convergence Gate — invocation is via harness commands (within the Sweep project) or the localhost REST endpoints (Orbit-side).
- Subjects are currently `imagestudio` and `sweep-viewer`; other projects require registry + mapping authoring first.
- Reference pipeline candidates beyond `mapped` (fixture-gated, reference-only, unmapped) do not execute until authored mappings exist.
- Convergence Gate Mode B's oscillation/no-progress detection and exact default settings should be verified against current convergence-gate.js rather than assumed — this file describes the mechanism, not frozen defaults.
- Broader public-facing docs (landing/orbit-docs) do not yet cover Convergence Gate for end users beyond the concept/how-to/troubleshooting pages added 2026-07-06 — see the latest Orbit feature registry's Convergence Gate entry for the canonical registry description.
