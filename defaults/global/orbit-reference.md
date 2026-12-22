# Orbit Reference Pointer

Orbit's current reconciled product registry is the highest-numbered
`context/core/orbit-reference-vN.md` file supplied by the installation.
Installation manifests may expose that snapshot through the canonical
`core/orbit-reference.md` context ID.

Read the current registry together with:

- `context/core/orbit-reference-delta.md` for durable behavior changes since
  the last reconciliation;
- `context/core/apollo-onboarding-planner.md` for the current guided-onboarding
  state contract when that context is installed;
- live source for implementation detail.

Do not pin instructions to an old registry version, edit a reconciled
`*-reference-vN.md` snapshot, or revive the legacy manually maintained
`context/<slug>-reference.md` rule. Reconciliation advances the versioned
registry and resets the delta.
