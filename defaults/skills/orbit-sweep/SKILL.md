---
name: orbit-sweep
description: Interpret Sweep visual and functional QA verdicts and trace actionable findings to captured evidence.
---

# Orbit Sweep

Sweep drives registered app surfaces, captures screenshots and DOM evidence, compares them with static design references, and runs functional smoke checks. Orbit uses its verdicts for review and can run Convergence separately.

## Read the verdict

1. Confirm the target, surface, and run the user means. Fetch the reference with `orbit_get_context_file` using `project: sweep` and `name: sweep-reference`. Use `verdict-schema` for the envelope and `accept-schema` or `reachability-lane` when the corresponding gate matters.
2. Check capture and smoke status before interpreting visual differences. A failed capture, an unmet fixture, or an unsupported driver leaves coverage incomplete. A clean verdict covers the surfaces and gates that actually ran.
3. For a reported difference, point to the surface, the persisted finding, and its screenshot, DOM, or smoke evidence. Separate deterministic observations from model judgment and describe what a user would see. Carry only grounded findings into proposed fixes. Report untested surfaces and the next acceptance check.

## Execution boundary

MCP can read Sweep's context files. Sweep has no MCP run, verdict, or Convergence tools. The harness runs in the Sweep project. Orbit-side Convergence is available through localhost-guarded REST only and can queue fixes. For a chat-based review, use a verdict the user provides or one already available as an artifact. Any requested local run or dispatch needs the user's scope and the documented local workflow.
