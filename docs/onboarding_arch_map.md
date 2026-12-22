# Onboarding Architecture Map

This map documents the current ownership points for Apollo guided onboarding. The runtime is still JavaScript-first; `src/apollo/onboarding/types.ts` defines the TypeScript contract for the new state machine surface without changing runtime behavior.

## State Machine Ownership

- `src/apollo/onboarding-state.js` owns the current guided onboarding state object, normalization, migration from legacy milestone answers, legal transitions, answer recording, and progress payload generation.
- `src/apollo/onboarding-milestones.js` owns the canonical step order, answer steps, step teaching/action contracts, valid milestone keys, and build-prompt instruction block.
- `src/apollo/onboarding/types.ts` owns the TypeScript shape for the next state machine: current step, allowed transitions, collected answers, Qubic registration status, and build-prompt state.

## API and Persistence Ownership

- `src/routes/onboarding.js` owns `/api/onboarding/state`, `/api/onboarding/milestone`, Qubic project installation, config persistence, and onboarding broadcasts.
- `config.settings.apolloGuidedOnboarding` is the persisted guided state. It currently stores `currentStep`, `allowedNextSteps`, `answers`, progress flags, Qubic visibility flags, build prompt booleans, completion status, and timestamps.
- `config.settings.onboardingMilestones` remains the compatibility bridge for runtime milestones such as `qubicBuildQueued`, `qubicBuilt`, `iconsEmbedded`, `mcpSetupComplete`, `agentSetupComplete`, and `firstProjectImported`.

## Apollo Prompt Ownership

- `src/apollo/context-assembler.js` assembles Apollo's broader runtime context from status, queue, completion, server, and sandbox bindings.
- `src/apollo/onboarding-milestones.js` contributes onboarding-specific prompt blocks, including the guided Q1-Q4 rail and the Qubic build prompt approval instructions.
- Apollo should treat the state machine as app-owned. Free text may explain the step, but app actions and routes own registration, queueing, milestone persistence, and legal transitions.

## Qubic Ownership

- `src/routes/onboarding.js` owns Qubic registration and creates the `qubic` project with `hiddenUntilBuilt: true`.
- `src/server.js` exposes project visibility state in the status payload.
- `src/dashboard.html` owns current Qubic sidebar/card visibility filtering based on `hiddenUntilBuilt` and the build milestones.
- The state machine contract separates registration status from visibility:
  - `unregistered`: no internal `qubic` project is registered.
  - `registered_hidden`: Qubic exists but should stay hidden until built.
  - `registered_visible`: Qubic exists and can appear in navigation.
  - `build_queued`: the Qubic build prompt has been queued.
  - `built`: Qubic has passed the build/play milestone.

## Build Prompt Ownership

- `src/apollo/onboarding-state.js` currently tracks `buildPromptPrepared` and `buildPromptQueued`.
- `src/apollo/onboarding-milestones.js` owns the prompt text and required tool/action order for approval.
- `src/apollo/onboarding/types.ts` expands the contract with `ApolloBuildPromptState`, covering idle, preparing, ready-for-approval, queued, and failed states plus optional queue metadata.

## UI Ownership

- `src/dashboard.html` owns the current first-launch auto-open path and onboarding display wiring.
- `src/modules/setup-checklist-ui.js` owns the setup checklist/foundation card rendering and SSE-driven updates.
- UI code should render from the normalized state/progress payload instead of inferring state from raw milestone markers.

## Transition Contract

The current legal transitions are:

```text
opening -> path_choice
path_choice -> guided_intro_q1 | complete
guided_intro_q1 -> q1_vibe | q1_vibe_confirm | q2_marks
q1_vibe -> q1_vibe_confirm | q2_marks
q1_vibe_confirm -> q2_marks
q2_marks -> q3_theme
q3_theme -> q4_icon
q4_icon -> build_prompt_prepare
build_prompt_prepare -> build_prompt_approval
build_prompt_approval -> build_prompt_queued
build_prompt_queued -> qubic_play
qubic_play -> icons_intro
icons_intro -> icons_embed
icons_embed -> foundation_agent
foundation_agent -> foundation_mcp
foundation_mcp -> foundation_import
foundation_import -> complete
complete -> none
```

The TypeScript transition table in `src/apollo/onboarding/types.ts` should remain aligned with `GUIDED_STATE_NEXT` until the runtime state machine is migrated.
