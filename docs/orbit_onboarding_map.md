# Orbit Onboarding and Qubic Architecture Map

This document details the file locations, functions, and triggers implementing the onboarding activation, milestone parsing, Apollo context assembly, Qubic registration/visibility, and progress/card UI components.

---

## 1. Onboarding Activation Triggers
* **State Machine & Rules**:
  * [src/apollo/onboarding-state.js](file:///C:/Sivants%20Projects/Orbit/src/apollo/onboarding-state.js) maps the guided onboarding states (`GUIDED_ONBOARDING_STATE_ORDER`, `GUIDED_STATE_NEXT`) and manages state transitions through functions like `normalizeApolloGuidedOnboardingState` and `transitionGuidedOnboardingState`.
  * [src/apollo/onboarding-milestones.js](file:///C:/Sivants%20Projects/Orbit/src/apollo/onboarding-milestones.js) defines question contracts and target state names for the onboarding steps.
* **API Endpoints**:
  * [src/routes/onboarding.js](file:///C:/Sivants%20Projects/Orbit/src/routes/onboarding.js) exposes `GET /api/onboarding/state` to retrieve the current onboarding state and progress.
* **Auto-activation**:
  * [src/dashboard.html](file:///C:/Sivants%20Projects/Orbit/src/dashboard.html#L738) defines `_maybeAutoOpenApolloFirstLaunch()`, which polls during a fresh session. If it detects zero registered projects and a clean state, it automatically calls `window.orbit.firstLaunch.openOrbit()` to pop open the Apollo window and start onboarding.

---

## 2. Current Milestone Parsing Logic
* **Milestone Defs & Valid Keys**:
  * [src/apollo/onboarding-milestones.js](file:///C:/Sivants%20Projects/Orbit/src/apollo/onboarding-milestones.js#L144) lists all valid onboarding milestone keys in `VALID_ONBOARDING_MILESTONE_KEYS` (e.g., `qubicBuildQueued`, `qubicBuilt`, `firstApolloAction`, etc.) and handles value normalization via `parseOnboardingMilestone(key, value)`.
* **API Ingest & Transition**:
  * [src/routes/onboarding.js](file:///C:/Sivants%20Projects/Orbit/src/routes/onboarding.js#L410) registers `POST /api/onboarding/milestone` which updates `config.settings.onboardingMilestones[key]` on the disk configuration, transitions the onboarding state, and broadcasts events.

---

## 3. Apollo Context Assembly
* **Core Context Orchestration**:
  * [src/apollo/context-assembler.js](file:///C:/Sivants%20Projects/Orbit/src/apollo/context-assembler.js) contains `assembleContext(config, options)`.
  * It runs read bindings in parallel (`status`, `queueList`, `completions`, `serverStatus`, `sandboxStatus` from `src/apollo/bindings/read.js`) using `Promise.all` to aggregate active project metadata, queue items, recent completions, local servers, and active sandboxes into a single state payload for system prompt consumption.

---

## 4. Qubic Registration and Visibility Logic
* **Registration**:
  * [src/routes/onboarding.js](file:///C:/Sivants%20Projects/Orbit/src/routes/onboarding.js#L281) implements `_installQubicProject()`. This initializes a git repo at `~/Orbit Projects/Qubic`, registers `qubic` inside the config under `config.projects.qubic`, and sets the flag `hiddenUntilBuilt: true` by default.
* **Visibility Filtering**:
  * **Server**: [src/server.js](file:///C:/Sivants%20Projects/Orbit/src/server.js#L26912) reads `hiddenUntilBuilt = projectConfig.hiddenUntilBuilt === true` and propagates it via the `/status` payload.
  * **Sidebar**: [src/dashboard.html](file:///C:/Sivants%20Projects/Orbit/src/dashboard.html#L64121) defines `_updateQubicSidebarVisibility()`, which hides the Qubic button if `hiddenUntilBuilt === true` and the `qubicBuilt` milestone has not yet fired.
  * **Project Card**: [src/dashboard.html](file:///C:/Sivants%20Projects/Orbit/src/dashboard.html#L22856) uses `hiddenUntilBuilt !== true` to filter visible statuses.

---

## 5. UI Components for Progress and Cards
* **Setup Checklist Card**:
  * [src/modules/setup-checklist-ui.js](file:///C:/Sivants%20Projects/Orbit/src/modules/setup-checklist-ui.js) handles UI rendering and SSE event listening for the setup checklist card.
  * Key rendering functions include `_renderFullFoundationCard()` (shows checklist and progress bar), `_renderAgentSetupCard()` (install prompt for Claude Code/Codex/Antigravity), and `_renderCollapsedBar()` (reveals additional setup steps).
* **Onboarding Progress & Modal**:
  * [src/dashboard.html](file:///C:/Sivants%20Projects/Orbit/src/dashboard.html) renders the onboarding screen/rail based on the `progress` object returned by the `/api/onboarding/state` route.
  * **Exit Pill**: `updateExitPillVisibility()` inside `src/dashboard.html` displays the onboarding exit pill in the flex titlebar row for guided users.
