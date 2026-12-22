---
title: Use the Convergence Gate
description: Run a Sweep visual review, let the Convergence Gate iterate fixes automatically, and land on a human-approved merge card.
---

The Convergence Gate takes a Sweep reviewer verdict and runs a bounded fix-and-recheck loop, stopping when the surface is clean or a human needs to decide. You never have to manually re-queue "fix the Sweep finding" prompts.

## Start a Sweep review

1. Switch to the **Sweep** workspace from the titlebar workspace switcher (a full-canvas mode, not a sidebar drawer).
2. Orbit starts the Sweep sidecar and waits for the viewer to respond.
3. Once the viewer returns verdicts, you'll see grounded visual-review findings for your target surface.

## Choose a convergence mode

Convergence Gate supports two modes.

**Mode A — human-in-the-loop per fix:**
Each Sweep finding becomes one sandboxed fix prompt staged for your approval. You review and approve each fix before it runs. Use Mode A when the surface is sensitive or the fixes are non-trivial.

**Mode B — auto-iterate to clean:**
Orbit auto-approves the fix prompt, waits for the agent to finish, enqueues a rebuild, reruns the Sweep reviewer, and checks the result. It keeps looping until one of these stopping conditions is met:
- The surface is **clean** — no more findings
- **No progress** — the last fix didn't reduce the finding count
- **Oscillation** — findings are bouncing between two states
- **Max iterations** reached

When the loop stops, Orbit persists the result and surfaces a **pending human-merge card** instead of merging automatically. You decide whether to merge.

## Start the gate from the Pipeline

1. In the **Pipeline** panel, find the prompt or Sweep result you want to converge.
2. Click **Convergence Gate** and select Mode A or Mode B.
3. For Mode B, set your max-iterations limit if you want a tighter bound than the default.
4. Orbit runs the loop. Each iteration appears as a new pipeline entry so you can follow progress.

## Reviewing and merging the result

When the gate stops, a **pending human-merge card** appears in the Pipeline. Open it to:
- See the final Sweep verdict (clean or stopped-with-findings)
- Review the cumulative diff across all fix iterations
- Approve the merge or discard the run

## Related

- [Run a Prompt in a Sandbox](/docs/how-to/sandbox-run/)
- [Decompose a Build (Coordinator)](/docs/how-to/coordinator-build/)
