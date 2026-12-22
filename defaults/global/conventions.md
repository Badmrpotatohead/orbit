# Cross-Project Conventions

These conventions apply when drafting and executing work through Orbit. The
active run's project boundary and worktree contract remain authoritative.

## Prompt routing header

Use this contiguous header shape when the optional fields are present:

```text
[ProjectName] Prompt #NNN — Concise outcome
complexity: low|medium|high|ludicrous|local
audit: true|false
depends_on: #NNN
model: provider/model
```

- Keep the project tag, prompt number, and complete title together on line 1.
- Keep `complexity:` on line 2. It is the required routing classification.
- `audit:` is optional. Include it only when useful; use `true` only for an
  audit explicitly requested by the operator and `false` otherwise. The queue
  does not require this line.
- `depends_on:` is optional and, when present, contains only the leading `#`
  and prompt number. Do not append annotations.
- `model:` is optional and is reserved for an intentional routing override.
- Omit unused optional lines without adding blank lines inside the header.
- The queue-assigned prompt number is authoritative. Reference prompts by their
  display number, never by a queue ID.

## Complexity and queueing

- **low** — routine documentation, bookkeeping, or minor fixes that do not
  change business logic or security protocols. Queue directly; the dashboard
  is the human approval gate.
- **medium** — significant logic changes, new features, or refactoring. Draft
  the complete prompt and wait for explicit approval in a separate message
  before queueing.
- **high** — structural, security-critical, or system-wide architecture
  changes. Draft the complete prompt and wait for explicit approval in a
  separate message before queueing.
- **ludicrous** — unusually large, intertwined, or novel work where a wrong
  answer is costly, or escalation after a lower tier failed. State the goal and
  definition of done without prescribing the implementation method; draft and
  wait for explicit approval before queueing.

## Project-specific conventions

Add project-specific conventions below this heading. Keep additions generic,
actionable, and free of credentials or personal information.
