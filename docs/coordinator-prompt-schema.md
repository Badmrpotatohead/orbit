# Coordinator prompt schema

Orbit treats a prompt as a coordinator job only when its header explicitly contains `coordinator: true` and its body contains parseable numbered phases and subtasks.

Use this structure:

```markdown
[ProjectName] Prompt #NEXT — Feature name
coordinator: true
complexity: high

## Phase 1:
**Subtask 1 — Build the API**
Implement the API and its tests.

**Subtask 2 — Build the UI [after: Subtask 1]**
Implement the UI and its tests.

## Phase 2:
**Subtask 1 — Integrate and verify**
Connect the Phase 1 work and run end-to-end verification.
```

The required syntax is:

- `coordinator: true` appears as a standalone header field near the top of the prompt.
- Each phase heading is `## Phase N:` where `N` is a number and the colon is present.
- Each subtask heading is `**Subtask N — Title**` where `N` is a number. Put its instructions immediately below the heading.
- To serialize work within the same phase, add `[after: Subtask N]` to the dependent heading. Multiple dependencies may be listed: `[after: Subtask 1, Subtask 2]`.
- A phase may contain multiple subtasks. Later phases wait for all earlier phases.

> Composition rule: two subtasks share a phase only if neither consumes the other's output. Put dependent work in a later phase, or use an explicit `[after:]` dependency when it must remain in the same phase.

If Orbit detects coordinator wording but cannot parse this structure, it creates one `pending_confirmation` queue row. Resolve that same row with `confirm-as-standard`, `confirm-as-coordinator`, or `cancel` in the Queue tab or through `orbit_queue_prompt` using `confirm_id` and `confirmation_action`. Do not resubmit the prompt; resubmission is treated as a duplicate of the pending row.
