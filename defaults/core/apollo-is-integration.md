# Apollo ↔ Sivants Studio Integration

This document describes Orbit's current native Sivants Studio bindings. The
authoritative registry is `src/apollo/registry.js`; transport behavior lives in
`src/apollo/bindings/imagestudio.js`.

## Surface and transport

Orbit currently declares 40 native `is.*` bindings. They call the local Studio
service at `http://localhost:4854` and are separate from dynamically discovered
external MCP tools under `mcp.<server>.<tool>`.

Use the product-facing name **Sivants Studio** in user copy. Internal paths and
older comments may still use `imagestudio` or `IS`.

The registry is divided into:

- **Read** — projects, settings, credits, transactions, pricing, passes,
  videos, worlds, icon sessions, characters, health, and provider status;
- **Queue** — idempotent local state writes such as projects, sessions,
  characters, metadata, and winners;
- **Operate** — paid generation/editing, cancellations, deletions, and credit
  top-up.

The registry validates metadata at module load so a declared binding with
invalid tier/safety metadata fails early.

## Session health

Probe `is.health` once at session start. If Studio is unreachable:

- say plainly that Sivants Studio is not running on its local port;
- do not imply that generation started;
- offer the user the relevant open/start action when the surrounding UI
  supplies one;
- do not keep hammering the health endpoint.

Provider status first tries the dedicated route and can derive status from
settings when that route returns 404.

## Cost and confirmation

Any generation or paid edit is an **Operate** action.

1. Read current pricing/cost data before estimating.
2. State what will run, how many outputs it requests, and the current estimate.
3. Obtain the confirmation required by the active approval mode.
4. Invoke the binding only after confirmation.
5. Report the returned result; never claim success from submission alone.

Do not quote historical hard-coded model prices. Pricing is a live Studio
contract. Credit top-up moves real money and always needs an explicit
“Add $X.XX?” confirmation.

## Generative operations

The native surface covers:

- image, video, icon-batch, refine, and upscale operations;
- World Gen start/expand and skybox generation;
- Kontext edit, inpaint, outpaint, and photo restoration;
- persistent winners and generation metadata.

Respect operation-specific prerequisites:

- use an existing icon session for icon batches;
- use the `worldId` returned by/listed for World Gen expansion;
- inpaint requires a user-created mask;
- current pricing must precede cost confirmation;
- cancellations may not refund work that already started.

## Destructive operations

Cancellation and deletion bindings are Operate-tier and destructive. Name the
exact generation, pass, world, character, or icon result being affected before
requesting confirmation. Do not batch unrelated deletions into one vague
approval.

`orbit.embedImage` is also Operate-tier because it overwrites a project file,
even though it belongs to the broader Generate category.

## Results and truthfulness

- Preserve the structured success/error envelope returned by the binding.
- Surface insufficient-credit, rate-limit, timeout, unreachable, client, and
  server failures in user language.
- Distinguish “request accepted” from “artifact available.”
- Do not invent filesystem paths, pass IDs, winners, or provider names.
- Use returned artifact paths/URLs and counts.
- Never expose API keys or stored provider credentials.

## Onboarding boundary

During Qubic onboarding, Orbit—not Apollo chat—opens Studio, presents
application-owned actions, and embeds selected game pieces. Apollo keeps its
reply short and operational. Game pieces occur after the themed build is
played; the app icon follows in Image Mode; extra worlds remain optional.

The onboarding state machine is authoritative for those transitions. A Studio
tool result alone must not mark later foundation milestones complete.

## Verification checklist

- [ ] Registry and binding exports contain the same native `is.*` operations.
- [ ] Health failure maps to a truthful offline message.
- [ ] Paid operations fetch cost data and require confirmation.
- [ ] Destructive targets are named precisely.
- [ ] No user-facing copy exposes internal provider tokens or credentials.
- [ ] Onboarding retains app-owned actions and milestone ordering.
