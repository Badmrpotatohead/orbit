# Apollo Onboarding Planner — Current State Contract

This document tracks the shipped guided-onboarding controller. It replaces the
older four-question/customization plan.

## Source authority

When this document and code disagree, reconcile against:

- `src/apollo/onboarding-milestones.js` for milestone order, guards, labels,
  and action ownership;
- `src/dashboard.html` for the first-launch overlay, account presentation, and
  dashboard integration;
- `src/routes/onboarding.js` for onboarding URLs;
- the project scaffold and rule-file generators for imported-project setup.

Do not infer the current flow from historical prompt text or a versioned
reference snapshot alone.

## Ownership model

Apollo owns conversation and explanation. Orbit owns deterministic operations:

- project creation and registration;
- opening Qubic and Sivants Studio;
- app-owned prompt approval cards;
- queue and Pipeline state transitions;
- tool/provider setup actions;
- milestone completion and recovery affordances.

Apollo must not claim that a deterministic action completed until Orbit's state
confirms it.

## First-launch overlay

Before guided onboarding, the Electron first-launch controller presents:

1. loading and welcome;
2. **First time here** or **I've used Orbit before**;
3. required Terms/Privacy acceptance and optional crash reporting;
4. conditional invite/alpha access when the gate requires it;
5. GitHub or Google sign-in;
6. liftoff/account state;
7. coding-agent detection;
8. the optional destructive-command guard;
9. dashboard entry.

The presence of a cached JWT alone does not determine first-launch completion.
The controller uses its persisted completion/settings markers.

> **[UNVERIFIED]** Invite validation, OAuth provisioning, and trial creation are
> remote-service behaviors. This repository verifies the client screens and
> consumes their returned state but does not implement those services.

## Guided milestone order

The milestone state machine progresses through:

```text
opening
path_choice
qubic_create
qubic_play_vanilla
q1_vibe
q1_vibe_confirm
q3_theme
build_prompt_prepare
build_prompt_approval
build_prompt_queued
qubic_play_themed
icons_intro
app_icon_intro
icons_embed
foundation_agent
foundation_mcp
foundation_import
foundation_orbit_doc
complete
```

`q3_theme` is a retained internal state name. Its current user-visible job is
the **Q2 moving object** choice; it is not a light/dark-theme question.

The progress rail presents:

1. Qubic created
2. First play
3. Q1 vibe
4. Q2 moving object
5. Build prompt
6. Qubic built
7. Game pieces
8. App icon
9. Extra worlds
10. Agent setup
11. MCP setup
12. First real project
13. Orbit basics

## Guided sequence and gates

### Opening and path choice

The opening establishes that onboarding will create a small real project and
then connect the development foundation. Project creation is gated by the
guided path and an affirmative readiness action.

### Plain Qubic first

Orbit scaffolds/registers Qubic and opens the plain Arcade build. The user
plays this version before any customization question. This ordering is a
product invariant: do not combine project creation with the first vibe prompt.

### Two customization inputs

The current prompt inputs are:

1. a world vibe;
2. one moving object.

The older sequence that separately asked light/dark, player mark, and an app
icon is obsolete. Game pieces and the app icon are created later in Studio.

### App-owned build approval

Orbit converts the captured choices into a build prompt and shows the
application-owned approval card. The user can review/edit before queueing. Once
queued, Pipeline owns approval and execution state.

Apollo may explain the card but must not imitate its buttons in chat or report
the build as started before Pipeline confirms it.

### Themed play

After the build completes, Orbit returns the user to the themed Qubic result.
This happens before the Studio asset milestones.

### Sivants Studio assets

The asset sequence is:

1. game pieces in Sivants Studio;
2. app icon in Studio Image Mode;
3. optional extra worlds.

The prompt/result UI for these actions is application-owned. “Extra worlds” is
optional and must have a clear skip/no path.

### Foundation

The final foundation steps are:

1. coding-agent setup/confirmation;
2. MCP provider setup using the exact URL Orbit supplies;
3. import or creation of the first real project;
4. Orbit-basics/project-document explanation;
5. completion.

The MCP URL shown by the running app is authoritative and ends in `/mcp-v2`.
Do not synthesize a tunnel hostname.

## Prompt construction

The generated build prompt should:

- target the registered Qubic project;
- preserve the plain playable baseline;
- carry the chosen vibe and moving object faithfully;
- identify concrete files/surface boundaries;
- include verification and failure conditions;
- use Orbit's standard queued prompt metadata;
- avoid promising an asset or code result that has not executed.

The application owns the final approval payload and Queue/Pipeline transition.
Apollo supplies structured intent, not a second hidden queue implementation.

## Recovery and resumption

Every milestone must be resumable from persisted state.

- If an app action is pending, present the relevant application-owned action.
- If a tool result is missing, do not advance.
- If a prompt is queued, derive progress from Queue/Pipeline rather than
  submitting a duplicate.
- If an optional milestone is declined, record the explicit skip and continue.
- If setup is already complete, acknowledge the persisted state and advance.
- On restart, completed first launch and completed onboarding must not replay.

Recovery copy must name the blocked action. Repeated free-form chat messages
are not a substitute for a recovery control.

## Trial and tunnel boundary

The client can display active, expired, and days-remaining trial fields. It
also distinguishes managed tunnel/relay access from the free local-only state
and supports bring-your-own tunnel guidance.

> **[UNVERIFIED]** The account service's trial start timestamp, entitlement
> calculation, billing transition, and hostname lifecycle are outside this
> repository. Do not encode those claims as Apollo facts without a verified
> service contract.

## Regression checklist

- [ ] First launch follows welcome → terms → auth → liftoff → agent → guard.
- [ ] Invite access is conditional, not assumed permanent.
- [ ] Qubic is created only after an explicit guided-path readiness action.
- [ ] Plain Qubic is played before the vibe question.
- [ ] Only vibe and moving object are collected before the build prompt.
- [ ] The application owns prompt approval and Pipeline owns execution state.
- [ ] The themed build is played before Studio asset work.
- [ ] Game pieces precede the Image Mode app icon.
- [ ] Extra worlds can be skipped cleanly.
- [ ] Agent, MCP, real-project, and Orbit-basics milestones finish in order.
- [ ] Restart/resume does not duplicate project creation or queue submission.
- [ ] Remote-service claims that cannot be proved remain marked
      **[UNVERIFIED]**.
