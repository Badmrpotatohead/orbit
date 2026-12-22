---
title: Sweep
description: Reference for the Sweep reviewer surface and its full-canvas workspace mode — grounded visual-review verdicts that feed the Convergence Gate.
---

## Sweep reviewer surface

Titlebar workspace switcher → **Sweep**. Orbit runs the Sweep reviewer surface as a full-canvas workspace: it starts the Sweep sidecar process, waits for its viewer to respond, and returns a grounded visual-review verdict for a prompt or a target surface. Sweep inspects and reports — it never modifies project code directly. The former left-sidebar Sweep drawer was removed; the full-canvas mode is now the only way to open it.

Sweep's output is what feeds the [Convergence Gate](/docs/concepts/convergence-gate/), which turns a Sweep verdict into a bounded fix-and-recheck loop instead of a one-off report.

## Full-canvas workspace mode

Titlebar workspace switcher → **Sweep**. Sweep opens as its own dedicated full-canvas workspace inside Orbit, alongside the other workspace-switcher modes (Sivants Studio included) — useful when you're working through a longer review session and want the extra room. Startup stays health-gated the same way it was in the old drawer.

## Next

- [Convergence Gate](/docs/concepts/convergence-gate/)
- [Use the Convergence Gate](/docs/how-to/convergence-gate-usage/)
