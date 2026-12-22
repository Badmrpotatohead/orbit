# Orbit Product Defaults

Orbit is a desktop mission-control app for AI-assisted software development.

- Projects are independent and have their own prompt numbering, completion
  history, context folder, queue, and runner configuration.
- The queue is the source of truth for prompt execution state.
- The task commit plus Orbit's finalized completion projection are the source
  of truth for shipped work. `COMPLETION_LOG.md` is a compact index and
  `COMPLETION_LOG.archive.md` is detailed history.
- Context defaults are starter material copied into the user profile only when missing.
- Core docs are bundled read-only references and should be loaded on demand through context lookup tools.
- Global editable context belongs under the user's Orbit profile and may override bundled defaults.
- Workflow prompts should receive operating rules and workflow conventions.
- UI or Apollo prompts should receive user-experience and design guidance.
- Routine durable reference changes belong in
  `context/core/<slug>-reference-delta.md`; versioned registries are reconciled
  snapshots, not manually edited living files.
