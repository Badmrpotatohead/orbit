# Orbit demo mode

Runs the **real** desktop dashboard (`src/dashboard.html`) in a plain browser with
no Orbit server behind it. A runtime injected before every dashboard script
answers all API calls, the `/events/stream` SSE feed and terminal WebSockets from
in-page synthetic data. Used for the website's interactive demo and for
recording launch-video footage.

```sh
node scripts/serve-demo.mjs --port 4870          # dev server, reads src/ live
node scripts/demo-probe.mjs --url http://localhost:4870/ --shot .orbit/tmp/x.png

node scripts/build-demo.mjs                      # static bundle -> dist-demo/ (gitignored)
node scripts/demo-probe.mjs --bundle dist-demo --shot .orbit/tmp/demo-build/built.png --strict
node scripts/serve-demo.mjs --static dist-demo --port 4873   # browse the built bundle
node scripts/demo-capture.mjs --qhd              # launch-video stills per scene
```

See [Build, serve, capture, deploy](#build-serve-capture-deploy) below. The phone app (`orbit-mobile/`) has its
own demo on the same runtime: see [Mobile](#mobile-the-pwa-demo).

## Hard rules

- **Synthetic data only.** Never copy values from a real Orbit instance (paths,
  prompt text, project names, emails, tokens, node ids). Reading *key names and
  enum values* from `GET http://127.0.0.1:4853/...` to learn a response shape is
  allowed; never read vault, settings, env, credential or token routes, and never
  send a non-GET request to a real instance.
- The demo never talks to a real server. `serve-demo.mjs` logs anything that
  slips past the runtime at `GET /__demo/misses`.
- Never edit `src/` for the demo. If the dashboard needs a change to be
  demoable, report it instead.
- Never install packages. `node_modules` is read from the main checkout.

## Runtime (`demo/runtime/`)

Load order is fixed by `manifest.json`. Each slot has one owner:

| File | Owner | Purpose |
|---|---|---|
| `shim.js` | core | fetch / EventSource / WebSocket / sendBeacon interception, `window.__demo` API |
| `fixtures/index.js` | data | core startup data (status, health, version, settings, nodes, projects) + the cast |
| `fixtures/queue.js` | data | pipeline rows, history, completions, queue ledger |
| `fixtures/workspaces.js` | data | project-window tabs, Atlas, Planetarium (placeholder), Needs You, settings panels, `demo.page()` iframe helper users |
| `fixtures/apollo.js` | data | Apollo panel |
| `features/security.js` | features | Security mode: dashboard, audit, finding → fix → verified, plans, trends |
| `features/benchmark.js` | features | Benchmark mode: verdicts, grid, detail, live run, history, community board |
| `features/memtrace.js` | features | Memtrace drawer + a stand-in for the daemon UI (iframe at `:3030`): graph, impact, co-change, Cortex, Fleet, context efficiency |
| `features/coordinator.js` | features | Coordinator mode: live multi-agent job, plan review, merge, auto-decompose |
| `features/sweep.js` | features | Sweep, dashboard side: the Orbit-side routes, the iframe's `src` rewrite to the real viewer, the scenes; also the srcdoc stand-in viewer (iframe at `:7357`: mockup-vs-build report, live run) used when the real viewer is switched off (`--sweep off`) |
| `features/sweep-app.js` | features | Sweep's real viewer, **inside its iframe** (`/sweep-app/`): its `/api/*` and `/out/*.json` answered with synthetic data about Acme Web, a timed run, `window.__sweepApp`. Not in `manifest.json`: `serve-demo.mjs` / `build-demo.mjs` inject it (with `shim.js`) into the viewer's own HTML. See [Sweep](#sweep-the-real-viewer) |
| `features/image-studio.js` | features | Image Studio, dashboard side: the three `/image-studio/*` routes, the iframe's `src` rewrite to the real front-end, the scenes; also the srcdoc stand-in used when the real front-end is switched off (`--image-studio off`); art in `media/` |
| `features/image-studio-app.js` | features | Image Studio, **inside its iframe** (`/image-studio-app/`): the routes of Studio's own backend answered with synthetic data, a timed generation, `window.__studioApp`. Not in `manifest.json`: `serve-demo.mjs` / `build-demo.mjs` inject it (with `shim.js`) into the app's own HTML. See [Image Studio](#image-studio-the-real-front-end) |
| `features/native-approval.js` | core | the desktop approval bridge: `window.orbit.approval.requestNative`, which every manual approval needs since #8002, and `POST /queue/:p/:id/dispatch-approved`. See [Desktop approvals](#desktop-approvals-windoworbitapproval) |
| `features/sessions.js` | features | Sessions workspace (and Apollo's own agent sessions): every `/api/agent-sessions*` route, the `/agent-sessions/terminal` viewer socket, scripted sessions, the scenes. See [Sessions](#sessions-the-agent-workspace) |
| `features/reach.js` | features | the Reach plugin: the tray's plugin list, the plugin's real `index.js` run in the page against a fake Reach, `/api/plugins/orbit-reach/call-tool`, its vault keys, Orbit's approval card (`destructive-op-pending` / `respond`), the editor window, the scenes. See [Reach](#reach-the-plugin) |
| `features/reach-app.js` | features | the Reach plugin's own pages (`panel.html`, `editor.html`), **inside their iframes**: hands their call-tool and vault requests to the dashboard's runtime. Not in `manifest.json`: `serve-demo.mjs` / `build-demo.mjs` inject it into the two pages they serve at `/plugins/orbit-reach/` |
| `cli/transcripts.js` | CLI | scripted agent transcripts, agent-session / process fixtures |
| `cli-replay.js` | CLI | session inventory, terminal + agent-terminal WebSocket replay, transcript tab |
| `scenario.js` | data | live timeline (approve → queued → running → shipped), write handlers, scenes |
| `demo-chrome.js` | data | "demo" pill, "simulated" toasts, `?scene=` / `?autoplay=0` handling, embed contract, catch-all route |
| `tour.js` | data | Desktop guided tour, after demo-chrome: live target tracking, five stops, parent analytics/navigation messages |

`media/` holds original art (procedural canvas renders and screenshots of
static fictional pages), plus one folder of real Image Studio outputs,
`media/studio/showcase/` (see [Showcase images](#showcase-images)). No image comes
from a real Orbit output folder, and no generation API was called to make any of it. The four
`media/studio/vid-*.webm` clips are 4 s camera moves (ffmpeg `zoompan`, VP9, no audio, 18-40 KB each) over the
`vid-*.webp` stills: local post-processing of the same original art, not a video generator.

Standalone display defaults to **Advanced** (Security, Benchmark, Coordinator and
Memtrace entry points are hidden in Basic); `?mode=basic` shows first-run density.
Embedded pages default to the **landing** scene: Basic, collapsed left sidebar,
pipeline only. `#embed=1&scene=landing&ui=basic` explicitly selects this view;
hash `scene`/`ui` flags take precedence over query flags and stored density.
The embedded timeline waits for the parent's `orbit-demo:visible` message and
pauses on `orbit-demo:hidden`. `overview` still opens the project window for
standalone exploration and capture.

### Website landing loop

When browser capture is permitted, build the bundle then run
`node scripts/capture-demo-landing.mjs`. It uses `demo-capture.mjs --frames 150`
with a frozen landing scene, starts the existing timeline at frame 1, and encodes
15 seconds at 10fps using ffmpeg into `landing/public/video/demo-landing.mp4`
(H.264) and `.webm` (VP9), with `landing/public/images/screens/demo-landing.webp`
as the poster. No real project data is captured.

The homepage has no live embed or office-tour loading hooks. Its lazy video
section follows the proof strip and uses the poster alone for reduced motion.
Until these three capture files exist, `DemoLoop.astro` uses the existing queue
clip and poster as an explicit fallback; that fallback is **not** a landing-scene
capture. `/demo` defaults to desktop at 760px and above regardless of pointer
type; under 760px it defaults to phone. `?view=mobile|desktop` overrides this.
Desktop frames use a 0.9 scale with logical width `max(1280, stageWidth / 0.9)`.
Full screen remains on `/demo/full`, with a back link to `/demo`; the current
tour stop travels in `#tour-stop=N` and resumes there.

Both desktop demo routes append `tour=1` to the embed hash. The five-stop tour
holds autoplay while active and waits for the visitor to approve synthetic
Acme Web #144 through the dashboard's actual Approve handler (including the row
icon or Approve all). Stop 2 presents a fresh approval row if #144 already ran,
keeps Next disabled until Shipped, and offers an "Approve it for me" link after
8 seconds. It observes approval before using the existing scenario timers and
transitions to run and ship the row; hiding and revealing the embed retains that
same row. Project Status uses the overview free-area
rectangle when at least 700 logical pixels are free, and maximizes otherwise.
Sessions and Studio use their existing scenes. Only the current marker follows
its visible DOM target through scroll, resize and layout changes, hiding when clipped or
absent. Escape or Skip removes the tour and returns to exploration. Standalone
desktop offers a bottom-centred tour chip while the timeline plays slowly; the
phone manifest omits the tour entirely.
`?clean=1` suppresses it even with `#tour=1`, including when passed on the host.
The host checks message origin and iframe source, collects `demo_tour_*` events,
and handles `orbit-demo:navigate` with same-site paths only.

### `window.__demo` (defined in `shim.js`)

- `fixtures["GET /path"] = value | (ctx) => value` — exact reply; ids in paths are normalised to `:id`
- `route(method, /regex/, (ctx) => value)` — pattern reply; return `{ __status, __body }` for non-200
- `sse.emit(payload)` — one `message` on `/events/stream` (a `seq` is stamped)
- `ws.handle((url) => bool, (socket) => {})` — own a socket; `socket.serverSend(frame)`, `socket.onClientMessage(fn)`
- `onWrite((ctx, result) => {})` — observe every non-GET
- `state` — shared scenario state
- `summary()`, `log` — diagnostics

### Cross-workstream contracts

- **The cast** (`fixtures/index.js`): projects `acme-web` (Acme Web), `acme-api`
  (Acme API), `pocket-notes` (Pocket Notes). The live run is prompt **#143** on
  `acme-web`, `queueRowId` **9001**, agent session id **`demo-session-143`**,
  runner `claude`. Exposed as `__demo.state.cast`.
- **CLI API** (`cli-replay.js`): `__demo.cli.startSession({ sessionId, project,
  queueRowId, promptNumber, description, transcript? })` begins a replay;
  `__demo.cli.endSession(sessionId, { verdict })` finishes it. The scenario calls
  these when a row starts/finishes running.
- **Scenes** (`scenario.js`): `__demo.scenes[name] = { title, run: async () => {} }`.
  `demo-chrome.js` runs `?scene=<name>` on load; `?autoplay=0` freezes the
  timeline. The capture script iterates `Object.keys(__demo.scenes)`. A scene that
  drives the board itself sets `__demo.scenario.manual = true` before it returns: the
  looping story then stays off (the in-flight CLI replay still starts).

## Pipeline, Needs You, Apollo, CLI, Deploy and Dispatch scenes

Owner: fixtures/scenario workstream (`scenario.js`, `fixtures/*.js`, `cli-replay.js`, `features/deploy-dispatch.js`; the Sessions
scenes are under [Sessions](#sessions-the-agent-workspace)). Timings are seconds from the scene's start, which follows the page
boot by 2 to 5 s depending on the machine. Every control is the dashboard's own, pressed the way a person would.

**Board facts these scenes rely on.**
- Model tiers (`GET /config/model-tiers`): High is OpenAI `gpt-6-sol` (fallback `claude-opus-5-5`), so a High prompt runs on **Codex**
  (`row.runner` follows the model's company, as `resolveProviderFromModel` / `resolveRunnerForProvider` do). Low, Medium and Ludicrous stay
  on Claude Code. The CLI replay uses the project's script when it was written for that agent, otherwise the generic script of that agent.
- Queued cards say what `src/queue-position-contract.js` says: "Queue position N", counted per project (no "starts when a slot opens").
- Every row carries the files its prompt touched (`fixtures/queue.js` `TOUCHED`, else two or three of the project's files), and keeps
  them, its model and its prompt text across transitions. #143's are `SettingsSheet.tsx`, `tokens.css`, `settings-sheet.spec.ts`.
- Pocket Notes #57 (Partial) reports only what remains: "The merge UI: it needs a design decision on how to show diverging edits."
- One open integrity flag: Acme API #82, a **Ghost Ship** (shipped, but its only commit touches COMPLETION_LOG) in Completions >
  Flagged > By class. Acme Web stays at Shipped 21 · Verified 16 · Verification pending 5.
- Needs You is built the way `src/needs-you.js` builds it (title = the prompt's first line, "Orbit paused safely at this decision.",
  "Orbit has not cloned or double-launched this queue row."). On a plain load it holds only the Launchpad approval (#89): a failed
  prompt on its own is not a Needs You item. `reported_partial` is never counted: #57 is listed under System activity ("This is a
  per-prompt outcome and remains actionable on its Pipeline card.").
- Write routes added for these flows: `POST /api/queue/:id/answer-input` (a parked question: back to pending, then running),
  `PATCH /api/queue/:id/clear-dependency` (Release dependency), `POST /queue/:p/:id/retry-parent` (the parent retired as superseded, a
  fresh successor queued), `POST|DELETE /apollo/confirm/:id` (Apollo's action gate), `POST /deploy/health/:p/draft-fix`.

| Scene | What happens |
|---|---|
| `queue-batch` | #143 has just shipped. Launchpad: Acme Web #144, #145, Acme API #89 and #90 (**High**), Pocket Notes #58 (back from Queued with Unqueue). **Approve all (5)** at 3.5 approves four ("✓ 4 prompts approved."; header notice "1 high or ludicrous prompt require individual approval."); #90 gets its own ✓ at 7. Starts 9 to 14 (five running: two Acme Web, two Acme API, one Pocket Notes; the limit is per project), #90 reads "Codex is working on this now". Ships 22 (#89), 26.5 (#144), 31 (#145 **Partial**), 35.5 (#58), 40 (#90); the feed follows Running, then History. |
| `new-prompt` | New Prompt with Acme API, High, the model the tier picks (`gpt-6-sol`) and a prompt being typed. Nothing is submitted. |
| `approve-flow` | As before (#89 approved from its card, #143 ships ~37 s after load); when #143 lands the feed scrolls to History and Acme Web > Completions opens beside it on #143 ("Shipped · Verified"). |
| `history-failed` | History with #57 (Partial) and #56 (Failed, with Retry / Retry on...) in view. |
| `history-pending` | Acme Web > Completions, full window; at ~3 s after the list loads, the "Verification pending" filter (FOCUS 1 of 5, #136). |
| `needs-you` | The panel with three decisions (count 3): #89 pending approval, #144 needs input ("The agent asked: Should the retry wrap the whole spec, or only the payment step?", answer field, **Send answer & resume**), #56 failed dependency decision (#58 `depends_on: #56`: Retry parent / Release dependency / Cancel dependents); System activity (1): #57. The story is off so the count holds. |
| `needs-you-clear` | Same start, then Approve #89 (3, count 2), type "Only the payment step" and Send answer & resume (6.5 to 9, count 1; #144 goes back to Queued, then Running), Release dependency and its confirmation (13 to 15.5, count 0): "Nothing needs you", grey 0 badge. |
| `apollo` | As before, with the story off: Apollo's Awaiting approval row and the Launchpad agree on #89. |
| `apollo-queue` | The thread continues: "Queue it." typed and sent (1.2), the gate card "RUN · ORBIT_QUEUE_PROMPT / Apollo wants to run orbit_queue_prompt with these arguments. Nothing runs until you approve." (~4), the Artifacts rail closed, Approve (~4 s after the card) -> "✓ Done"; #59 "Guard the WAL migration on Android API 28" lands on the Launchpad and in the Awaiting approval row; Approve in the row (~4.5 s later) -> Queued. The Apollo window is narrowed so the Pipeline shows beside it. |
| `cli` | The live CLI; ~4.5 s after the dock shows, "Also update the dark switch's focus ring." is typed and sent. The dock reads Queued -> Writing to terminal -> Delivered to session -> Acknowledged by agent (0.9 / 1.8 / 3.6 s); the note reaches the terminal between two steps, the agent answers and adds it to its todo list, and the later todo lists keep it. (Typed by a visitor, the terminal instead says messages are simulated.) |
| `deploy-failed` | Acme Web > Deploy, Live. At 3 a new production deployment ("feat: report client errors to Sentry") is ERROR: the dashboard's own health refresh raises "Deployment failed — Acme Web"; at 4 the tab re-reads and goes red ("Deployment failed: ERROR"). View Full Logs at 8: "Build failed: missing environment variable SENTRY_DSN" with the failing lines, `DATABASE_URL=[REDACTED]` among them (the product's redaction, snippet and summary rules, `src/deploy.js`); the health reply carries the redacted text as `fullLogs` only, as `getDeploymentHealth` has since PR #62 (no `rawLogs`). Ask Apollo To Draft Fix at 14: "Apollo is drafting a fix prompt...", then New Prompt with "[Acme Web] Prompt #NEXT — Fix: deployment failure" (Orbit's evidence block under Context) and "Draft prompt ready for review. It has not been queued." |
| `deploy-railway` | Acme API > Deploy on Railway: project, environment, service, variables (masked), Deploy to Railway. |

The env listings (`GET /deploy/vercel/projects/:id/envs`, `/deploy/railway/envs`) are masked the way `maskDeployEnvList` (`src/vault-boundary.js`, PR #62) masks them: `value` is the first four characters, "…" and the length, plus `length` and `masked: true`, over invented values; the dashboard draws `********` either way. `GET /deploy/vault-entries/:p` answers in the #8057 shape (every demo key project-scoped, `scope: 'project'`, `syncCollisions`), so Sync Env Vars still has something to push.
| `dispatch` | The top (header, version, four lanes) ~3 s, the release notes ~3.4 s, then the build history. |
| `dispatch-settings` | Build settings (orbit-release.json) scrolled to Signing / build secrets: vault references, never values. |
| `dispatch-release` | As before; the Go Live confirmation card is scrolled whole into view and held ~2.6 s before Publish. |

**Dispatch lanes and the Build settings file.** The dashboard runs a lane "on this machine" only when the target's platform is the
browser's own (`_pbResolveLanes`), so every lane is declared on it. The Build settings editor reads the same route but is answered with
what the file of an iOS app says: its two iOS targets build on **macOS**; saving keeps the lanes on this machine. Their Build command and
Artifacts fields are empty because the product forbids both for an `ipa` target (`src/modules/release-config.js`, "Orbit runs the native
iOS Fastlane build"); since PR #66 their placeholders say so ("Not used for ipa: ...", "Optional for ipa: Fastlane produces the .ipa").

**Seen in the product, not changed here** (`src/` is not edited for the demo):
- The Apollo gate card resolves to "✓ Done" for `orbit_queue_prompt` (the native tool path returns `summary: null`), not to the queued
  prompt's number.
- A toast in the title bar pushes the mode tabs (Mission Control, Sessions, ...) onto a second row at 1920 px while it shows (e.g. the
  "✓ Approved — Acme API #90" toast of `queue-batch`).
- The structured approval card (Reach) sits under the "Pending approvals 1" launcher button, which covers its top-right corner.
- `src/modules/pipeline-action-policy.cjs`, `src/modules/pipeline.js` and `src/dashboard.html` name real projects in code comments
  (the bundle ships them as served); the demo's own files name none.

Fixed on master and re-verified on 2026-10-06 (merge of `824f805e5`): the Completions Delivery / Verification chips now show their
active state (PR #66); the Build settings placeholders of an `ipa` target (PR #66); Retry parent clears the failed-dependency item
(PR #66); the deploy health reply no longer carries `rawLogs` and the toast reads `fullLogs` (PR #62); toasts show above the New
Prompt dialog (PR #66); the Approve all notice (PR #66); the Security fix page shows its stage as visible text ("Checking the change",
PR #66).

### Desktop approvals (`window.orbit.approval`)

Since #8002 the dashboard approves nothing over HTTP. A prompt's Approve (card, Approve all, Needs You), the queue actions (Release
dependency, dependency edits, Force pending), Bypass, and the prepared approvals of Security fixes, Security plan steps and Coordinator
jobs all call `window.orbit.approval.requestNative`, which only Orbit desktop provides (`electron/preload.cjs`); Electron's main
process commits the approval and, for queue rows, dispatches it through `OrbitApprovalSubmission.dispatchApprovedRows` (`POST
/queue/:p/:id/dispatch-approved`). In a browser every one of those clicks was refused ("Manual approval requires an Approve click in Orbit
desktop.", "Approve this item in Orbit desktop."): `queue-batch`, `approve-flow`, `needs-you-clear`, `apollo-queue`, `security-fix`
and `sweep-fix-ships` ran into it, without any console error, so the strict probe stayed at 0.

`features/native-approval.js` stands in for the main process: `requestNative` performs the operation through the demo's routes (the
approval through the route the dashboard used before #8002, then the real `dispatchApprovedRows`) and answers with the settlement shapes
`createNativeApprovalController` returns. Queue clicks have no native dialog in the product either; enabling a no-approval policy and
revoking approvals show one there and simply proceed here. `window.orbit` must not exist while the dashboard boots (its absence is how
the page tags itself a web session, which `demo-chrome.js` relies on), so the bridge is installed only once `body.is-web-tunnel` is set,
and it carries only `approval` and `openExternal`.

## Image Studio (the real front-end)

The dashboard's **Sivants Studio** workspace is an iframe on Image Studio, a separate local app (`server.js`, port 4854). The demo
shows Image Studio's **own front-end**, not a look-alike, running on synthetic data:

```sh
node scripts/serve-demo.mjs --port 4870 [--image-studio "../Image Studio" | off]
node scripts/build-demo.mjs [--image-studio <dir> | off]              # bundles it at /image-studio-app/
node scripts/vendor-image-studio.mjs --repo "../Image Studio" --commit 97255b09   # refresh the vendored copy
```

- **Vendored.** Nothing outside this repository is needed: Image Studio's front-end is committed here, byte for byte, in
  `demo/vendor/image-studio/` (laid out like the Image Studio repository: `renderer/`, `shared/`, `apollo-cta.js`, plus its
  `LICENSE`, `NOTICE`, `THIRD_PARTY_NOTICES.md` and the font and Tailwind licences; Apache-2.0). `VENDOR.json` records the source
  repository name, commit, commit date, licence, every file with its size and sha256, and when it was vendored. It is a **commit**, not a
  working tree: `scripts/vendor-image-studio.mjs` (no dependencies, node + git) reads the blobs of the commit it is given and never
  writes to that repository. Refresh it when Image Studio changes in a way the demo should show; `--verify` checks the files against
  `VENDOR.json`. `.gitattributes` marks `demo/vendor/**` `-text`, so no line-ending conversion ever touches the served files. The
  vendored commit is `97255b09`, the first with the two fixes the demo used to patch into the served copy (see **Mount**).
- **Override.** `--image-studio <dir>` (or `ORBIT_DEMO_IMAGE_STUDIO_ROOT`) reads a live Image Studio checkout instead, read-only, which is
  how a change in Image Studio is tried before it is vendored (it needs a checkout at or after `97255b09`). `off` selects the srcdoc
  stand-in in `features/image-studio.js`; so does a directory that is not a checkout (with a warning), never another checkout.

- **Source.** `renderer/index.html` of the Image Studio repository: one static file (1.6 MB, Tailwind pre-built into
  `renderer/vendor/tailwind.css`, no build step) that talks to its backend through `renderer/server-polyfill.js`
  (`window.studio` = plain `fetch()` against its own origin, one SSE stream for generation, `/events` for pushes). Nothing in it needs
  Electron or a toolchain. With `--image-studio <dir>` the repository is **read-only** for the demo: files are read and copied out,
  nothing is written to it, built or executed there.
- **Mount.** `/image-studio-app/` serves the rendered `index.html` plus a fixed allow-list of the app's files: `server-polyfill.js`,
  `stitch.css`, `apollo-cta.js`, `vendor/tailwind.css`, `vendor/fonts/*` (only the files `fonts.css` names), `panels/*.html`
  (nine fragments the app `fetch()`es) and `shared/*.js`. `renderImageStudioHtml()` (`serve-demo.mjs`, used by the dev server and the
  build) makes these changes, all in the served copy: the CSP meta is replaced by the app's own policy minus localhost, `file:` and remote
  images; `<base href="/image-studio-app/">` is added; the `../shared/` and `../apollo-cta.js` references are re-pointed at the mount; the
  world viewer (`world-viewer.js` plus `three` and `spark`, WebGL splats, ~30 MB of `node_modules`) is left out (and not vendored). The
  build token is filled in as the app's own `server.js` does it (every `__IS_PAGE_BUILD_TOKEN__` becomes `demo`, the `assetToken` the
  demo's `/api/settings` answers), so the "backend is out of date" banner stays hidden; without that the page compares an unfilled
  token with `demo` and shows the banner (checked). Two upstream bugs the served copy used to patch (the build-token sentinel that
  the substitution rewrote too, and `renderSettingsAccount()` running at boot with `settingsState === null`) are fixed in the vendored
  commit, so the served copy carries no patch for either.
- **Runtime of its own.** The parent's shim does not reach into an iframe document, so the page gets `shim.js` and
  `features/image-studio-app.js` first. That file answers Studio's routes (below), supplies the project list the app asks Orbit
  for (`GET http://localhost:4853/projects`), loads the app's own `shared/model-registry.js` for `/api/registry` (so the model
  names, prices and surfaces are the real ones), and turns the `POST /api/generate` stream into a timed one. Pictures handed to the Editor
  are downscaled to 640 px wide first: its image element can shrink horizontally inside a ~730 px flex stage while its height stays
  put, which squeezes anything wider (an Image Studio layout quirk, reproducible with any wide picture at this viewport). The panels
  (`panels/*.html`) are fetched around the shim with XHR, since the shim answers every non-asset URL.
- **Dashboard side.** The server sets `window.__demoImageStudioApp` when the checkout exists; `features/image-studio.js` then rewrites
  the iframe's `src` (`<origin>/?orbit_embedded=1&...` to `/image-studio-app/?...`, in `setAttribute` and the `src` setter) and
  drives the app through `iframe.contentWindow.__studioApp`: `show(view)`, `typePrompt`, `make`, `confirmPlan`, `generate`, `pickWinners`.

**Routes answered in the iframe** (`GET` unless noted): `/api/integrations` (billing `optional-credits`, so the app brands itself
"Sivants Studio"), `/api/version`, `/api/health`, `/api/settings` (+ `POST`), `/api/projects` (+ `POST`), `/api/keys`, `/api/has-byok-keys`,
`/api/providers/modes`, `/api/ui-state` (+ `POST`), `/api/default-output-folder`, `/api/registry`, `/api/models`, `/api/credits`,
`/api/credits/transactions`, `/api/auth/session`, `/api/auth/me`, `POST /api/credits/topup` (refused), `/api/fal/pricing`, `/api/video/pricing`,
`/api/video-constraints`, `/api/pixellab/pricing`, `/api/passes/:project` (+ `POST /metadata`, `/winners`, `/delete`), `/api/videos` (+ `POST /list`),
`/api/icon-sessions` (+ `POST`, `/active`), `/api/icon-passes/:project`, `/api/world-gen/list`, `/api/skybox/styles`, `/api/characters`,
`/api/sprite-sessions[/history]`, `/api/pixel-art-sessions`, `/api/editor/history`, `POST /api/file-base64`, `POST /api/apollo/chat`
(the guided flows' JSON plans), `/api/apollo/*`, `POST /api/generate` (SSE), `POST /api/generate/cancel`, `POST /api/orbit-port`,
`POST /api/client-error-log`, `/events` (SSE, shim). The three dashboard routes (`/image-studio/status|skew|restart`) stay in
`features/image-studio.js`. Not answered, on purpose: video, icon and world generation, upscale, background removal, inpaint/outpaint,
the 3D routes (the app shows their buttons; a click gets the shim's empty `{ ok: true, demo: true }`).

**Data.** Three projects as in the cast (`acme-web`, `acme-api`, `pocket-notes`), each with the output folder `<path>/assets/images`.
Acme Web: image passes #10-15 (the latest, #15, is what Image Mode restores), two videos, three worlds. Acme API: two image passes, one
video. Pocket Notes: three image passes, one video, and the six-icon set "Notes App Icons" with one pass per icon. Credits start at 18,450
and drop 3 per image. `fileUri`s are absolute (`location.origin + /demo-runtime/media/studio/...`): the app runs some of them through
`toFileUri()`, which would turn a site-relative path into `file:///`.

**Scenes** (`?scene=`; `studio` and `studio-generate` also exist in the stand-in): `studio` Image Mode with the latest pass restored;
`studio-generate` the guided flow: type into "What shall we create today?", Apollo's plan card, "Make them", shimmer, two variations
(a workshop seen from outside and inside, about 10 s); `studio-workshop` the prompt workshop (provider, variations, aspect ratio, recent images); `studio-icons` Icon Gen > Pick
Winners, six winners picked; `studio-video` Video Mode, a clip playing next to the project history; `studio-editor` the Editor with a picture
loaded. The `__studioApp.show(view)` view names are `image-results`, `image-entry`, `image-manual`, `icons`, `video`, `editor`, `world`.

**Size.** The app adds 48 files, 8.8 MB raw (7.1 MB gzip) to the bundle (the 47 served files plus the rendered `index.html`), of which the
Material Symbols Rounded font is 5.1 MB (the dashboard ships a different build of the same font; they are not shared), plus the showcase
images (1.3 MB, under `demo-runtime/media/`). It only downloads when Studio is opened.

**Not verified.** A deploy to Vercel (`/image-studio-app` with and without a trailing slash is handled by `<base>`; `frame-ancestors` now
lists `'self'`, which the demo's own same-origin iframes need); the world viewer, upscale/background-removal and other server-backed
buttons (they answer with the shim's empty reply); phone width (Studio's layout is responsive, the demo's website page is desktop-only).

### Showcase images

`media/studio/showcase/` holds ten real Image Studio outputs (picked by the operator for the demo), each downscaled and converted to
webp once with sharp (panoramas 2048x1024, scenes 1248x832, the prop sheet 1600 wide, flat illustrations 1024 square; 36-290 KB each,
1.3 MB in all), under neutral names. Nothing reads Image Studio's output folders at run time and no generator was called.

| File | Where it shows |
|---|---|
| `scene-lantern-courtyard`, `scene-market-dusk` | Acme Web pass #15, which `studio` restores; the Editor loads the courtyard |
| `scene-workshop-front`, `scene-workshop-interior` | the two results of `studio-generate` (a third and fourth variation, if asked for, reuse the courtyard and the market) |
| `props-sheet` | Acme Web pass #13 (a prop sheet), among the recent images of `studio-workshop` |
| `flat-stone-house`, `flat-windswept-tree` | Pocket Notes pass #10 (hand-drawn flat illustrations) |
| `pano-moonlit-plaza`, `pano-garden-chapel`, `pano-ivy-arches` | the three Acme Web worlds: the app shows a world by the panorama it was built from (World > "Your worlds") |

A fourth panorama (a fairy over glowing pools) and a house with a stray light streak and sandy ground were looked at and left out. The
procedural art stays where real art does not fit: the Notes icon set, the paper-cut and abstract passes, the stills behind the videos,
and the Acme API passes. The srcdoc stand-in does not use the showcase.

### Explainer-video additions (Studio)

- **The icon set moved to Acme Web** and has **three takes per icon** (session "Acme Web Icons", variations per icon = 3, six
  storefront icons: bookmark, check, leaf, note, pencil, star, each with passes 1-3 as the real server lists `pass_<n>_<icon>.png`).
  This replaces the Pocket Notes set with one pass per icon described under **Data**. Take 1 is the procedural tile in
  `media/studio/icon-*.webp`; takes 2 and 3 are the same tile re-tinted in a canvas (`hue-rotate`) at load, so every take is still the
  demo's own art. Apollo's icon-set plan (`ICON SET PLAN REQUEST`) proposes the same six icons.
- `studio-icons`: Icon List for ~1.6 s, then Pick Winners with the app's own thumb-size slider at 160 (all six cards in one row, three
  takes stacked in each), and a winner picked per icon (takes 2, 1, 3, 1, 2, 1), ~520 ms apart.
- `studio-workshop-models`: the prompt workshop, a prompt typed, then the **Provider** control steps through FLUX Dev, Ideogram 4.0 and
  GPT Image 1.5 (real entries of its own list) and back, ~0.9 s each. The control is a native `<select>`: its open list is drawn by
  the browser outside the page, so no page capture can show it open; stepping the value is the closest real footage.
- `studio-animate`: Image Mode's own hover action **Animate** on the latest Acme Web pass (the hover overlay is shown as the pointer
  would show it), which loads the picture as the start frame of **Image to Video**. Animate lands on Video Mode's guided entry, which
  hides the loaded frame (an Image Studio quirk), so the scene then opens Director Controls, as a user would.
- `studio-editor-fill`: the Editor with the courtyard loaded, the AI tools scrolled to and opened on **Fill & extend** (Erase area,
  then Extend canvas). Remove background / Before-after is not shown: no AI edit route is answered, so there is no "after".

## Sweep (the real viewer)

The dashboard's **Sweep** workspace is an iframe on Sweep's viewer, a separate local app (`viewer/serve.js`, port 7357). The demo
shows Sweep's **own viewer**, not a look-alike, running on synthetic data about the fictional Acme Web storefront:

```sh
node scripts/serve-demo.mjs --port 4870 [--sweep "../Sweep" | off]
node scripts/build-demo.mjs [--sweep <dir> | off]                       # bundles it at /sweep-app/, its captures under /out/acme-web/
node scripts/vendor-sweep.mjs --repo "../Sweep" --commit eb7d099        # refresh the vendored copy
node scripts/vendor-sweep.mjs --verify                                  # the vendored files against VENDOR.json
```

- **Vendored.** Nothing outside this repository is needed: the viewer is committed here, byte for byte, in `demo/vendor/sweep/` (laid out like
  the Sweep repository: `viewer/index.html`, `viewer/sweep-v2/*.js|css`, `viewer/assets/`). It is exactly the set of files the page needs,
  chosen by `selectSweepSources()` (`serve-demo.mjs`) from `index.html`'s own references and from what its stylesheet loads, so the dev
  server, the build and `scripts/vendor-sweep.mjs` (no dependencies, node + git) share one rule. Sweep's tests, e2e scripts, `serve.js`,
  `automation-poll.js` and the legacy `visual-review.html` are not part of the page and are not vendored (23 files, 5.9 MB, 5.3 MB of it
  the Material Symbols Rounded font). `VENDOR.json` records the source repository name, **commit** `eb7d099` (HEAD of Sweep when it was
  vendored: Sweep #134, the polished guided "First check" wizard, `viewer/sweep-v2/first-check.js`, on top of `55681ed`, which added it,
  and Sweep #132, targets discovered from run data), commit date, licence, every file with its size and sha256, and when it was vendored. The script reads the blobs of the commit
  it is given and never the working tree, and never writes to, builds, installs in or runs anything of the Sweep repository.
  `.gitattributes` marks `demo/vendor/**` `-text`.
- **Licence.** Sweep's `package.json` says `UNLICENSED`: it is the operator's own project, and its viewer is vendored with the operator's
  approval for this demo; that is stated in `VENDOR.json`. The fonts are Nunito Sans, Fredoka, Caveat and Geist Mono (SIL OFL 1.1, via
  `@fontsource-variable/*`) and Material Symbols Rounded (Apache-2.0), as `viewer/sweep-v2/fonts.css` says.
- **Override.** `--sweep <dir>` (or `ORBIT_DEMO_SWEEP_ROOT`) reads a live Sweep checkout instead, read-only. `off` selects the srcdoc
  stand-in in `features/sweep.js` (the viewer the demo had before: written from what this repository documents about Sweep, not its markup);
  so does a directory that is not a checkout (with a warning), never another checkout.
- **Mount.** `/sweep-app/` serves the rendered `viewer/index.html` plus the vendored files at their own relative URLs (`sweep-v2/*`,
  `assets/*`, which is why `viewer/` is the mount root). `renderSweepHtml()` changes nothing in the page except to add, straight after
  `<meta charset>`: `<base href="/sweep-app/">` (every relative URL is anchored to the mount whether a host serves it at `/sweep-app/` or
  redirects it to `/sweep-app`, as Vercel does with `trailingSlash: false`), a CSP meta that pins every request to the page's own origin,
  and the demo runtime (`shim.js`, then `features/sweep-app.js`) before any of the page's scripts.
- **Runtime of its own.** The parent's shim does not reach into an iframe document, so the page carries its own. `features/sweep-app.js`
  answers what Sweep's server would, from the cast below. It is a classic script in the same global scope as the viewer's, which is how it
  gives the dashboard-side scenes `window.__sweepApp`; it edits nothing of the vendored files.
- **Dashboard side.** The server sets `window.__demoSweepApp` when the viewer is mounted; `features/sweep.js` then rewrites the iframe's
  `src` (`http://127.0.0.1:7357/viewer/index.html?orbit_embedded=1&...` to `/sweep-app/?orbit_embedded=1&...&target=acme-web`, in
  `setAttribute` and the `src` setter) and drives the viewer through `iframe.contentWindow.__sweepApp`. `target` is the viewer's own
  parameter (`app.js` boot): it opens the visual review of that target instead of Home, and Acme Web is the only target with results.

**Routes answered in the iframe** (file:line are in Sweep at `eb7d099`; `serve.js` is unchanged since `55681ed` and, up to :2094, since `f68a73a`). Static, as `viewer/serve.js` does it (`STATIC_ROOTS` = `viewer/` and
`out/`, :63): `/sweep-app/*` and **`/out/acme-web/{mockup,impl}/<surface>.png`**, the two captures of every surface (`review.js:432`,
`reference-lane.js:11`). These are real files, not answers: an `<img src>` cannot be intercepted by a script. They are the original renders in
`media/sweep/` (WebP bytes under the `.png` names the viewer builds; `vercel.json` sends `Content-Type: image/webp`). The shim lets every
same-origin `*.json` through to the network, so `features/sweep-app.js` wraps `fetch` for `/out/*.json`: `portfolio.json`,
`<target>/diff|smoke/_summary.json` and `<surface>.json`, `<target>/reference/comparison|judgment-manifest.json`, and
`<target>/heuristics/*` once a heuristics run has happened; anything else (the determinism records) is a 404, as for a target that never ran
them. API (`serve.js`): `GET /api/run-targets` (:1891), `/api/onboard-targets` (:1923) and `POST /api/onboard-target` (:1904),
`GET|POST /api/automation-config` (:1836), `GET /api/vlm-providers` (:1878; Claude Code, Codex and Sivants credits available, Antigravity not
signed in), `GET /api/verdict` (:362; the canonical verdict, rebuilt on every call from the session's accepts), `GET /api/dispatch-status`
(:1609), `GET /api/review-rulings` and `POST|DELETE /api/review-ruling` (:1999, :1940), `POST|DELETE /api/accept` (:604; "intended"),
`POST /api/dispatch-preview` (:1450; one grounded fix prompt for the confirmed findings, after a 1.4 s "model call") and
`POST /api/dispatch-finding` (:1478; a row in the in-page ledger, queue id `q139xx`, never Orbit's queue), `POST /api/run-check` and
`/api/run-smoke` (:1798), and the First check wizard's `/api/first-check/*` (:2102, `harness/first-check.js`; see below). Not called by the viewer and not answered: `/api/run-history`, `/api/run-manifest`,
`/api/review-migrate-preview`.

**Data.** The fictional Acme Web storefront, seven declared states, six captured: Home (match, pixel-exact), Product detail (3 findings), Cart
(8 findings, the free-shipping banner missing, and a smoke throw, a `TypeError` in `src/cart/shipping.ts`, that explains it), Checkout (3), Sign in
(match) and Order history (`failed-capture`: the sign-in fixture was rejected, shown as "Check did not produce an answer" and never as a pass);
`order-confirmation` is declared but has no capture, which Coverage reports ("1 declared state have no loaded detail"). The findings are the
ones the srcdoc stand-in had (boxes measured on the 1440x900 renders; the pins are their centres). Rulings, "intended" accepts and dispatches
live in memory for the session. The viewer seeds no targets (Sweep #132): it lists what `/out/portfolio.json` has results for (Acme Web) plus
local registrations (`/api/onboard-targets`: Pocket Notes and Acme Admin, registered, never run), and shows "No targets yet" when there are none.
Their names, icons and tints are the identities the viewer itself keeps in its preferences. The preferences are cleared and re-seeded on every
load (the viewer keeps them in `localStorage`, which the dashboard shares), so every visit starts on the Cart review; the wizard's unfinished draft
(`sessionStorage`) is cleared too.

**First check** (`viewer/sweep-v2/first-check.js`, the guided setup behind "Set up another app", "Set up an app" and New check without a
target): choose project, connect app, select screens, test setup, run first check. `features/sweep-app.js` answers its four routes the way
`harness/first-check.js` (at `eb7d099`) does, with the same validation and messages where they apply without a browser:
`GET /api/first-check/projects` (the cast's three Orbit projects, folders `C:\Projects\<slug>`), `POST connect`
(`{title, candidates[{path, name, source, caution}]}`: the start page, named "Home", and the links on it), `POST test` (each selected screen
"visited": `{testId, passed, results[{id, name, status, url, preview, designPreview, reference, caution}], canVisual}`; HTML designs checked
as complete and self-contained, PNG designs for their exact viewport size) and `POST save` (refused unless the exact draft was tested;
registers the target, which then appears in `/api/onboard-targets` and `/api/run-targets`; an HTML design stays an HTML reference,
`referenceKind: 'html'`, so the Visual run compares the design's DOM, and the run log names `.sweep/first-check-acme-web-references/<id>.html`).
The "running app" is a pretend Acme Web storefront at `http://localhost:3000` (or `127.0.0.1:3000`): `/`, `/p/stoneware-mug-dusk`, `/cart` and
`/checkout` pass with the demo's build captures as previews (`/checkout` with the real caution: Sweep only opens and screenshots a checkout or
payment page), `/account/login` and `/account/orders` need sign-in, `/account/logout` is a link Sweep refuses to open (the real reason is
shown if it is typed in), anything else is a 404, and any other address is a refused connection. The real Test renders an HTML design to
`<id>.design.png` for its preview; the demo shows the design's own embedded picture instead (the scenes' designs are pictures wrapped in HTML)
and no design preview for any other HTML. Only public pages: a username/password setup is refused before anything is kept, so the demo never
takes or stores a credential. Nothing is crawled, launched or written. An already registered ID gets the real 409 (Acme Web, outside
first-check mode); a new ID saves, but only Acme Web has a scripted check to run.

**First-check mode** (`demo.state.sweep.firstCheck` set before the iframe loads; standalone `/sweep-app/?first-check=1` or `=empty`): Acme Web
is not set up yet. It has no results, no registration and no run target until the wizard saves it; its first check then covers exactly the saved
screens, under the names given in the wizard (the counts, verdict, reference lane and run log follow), with the saved designs' paths in the log.

**A run** is one blocking `POST` in the real viewer (the harness takes minutes) and only moves its progress bar at the start and the end. The
demo answers it after about 21 s (visual), 9 s (smoke) or 6.5 s (UX heuristics; measured), and meanwhile calls the viewer's own `markRunStep()` and
`setRunProgress()`, so its real running screen shows the four steps and a log of the harness (mockups rendered, captures taken, masks, pixel /
structural / VLM per surface). Nothing is run: no browser, harness or model. When it ends the viewer reloads its data and opens the review, as it does.

**Scenes** (`?scene=`; `sweep` and `sweep-run` also exist in the stand-in): `sweep` the cart review, design above build with the eight findings
pinned and the first one lit; `sweep-run` the setup sheet, then a visual run in progress; `sweep-overlay` the overlay of design and build;
`sweep-home` Home; `sweep-coverage` the coverage map; `sweep-smoke` the smoke results; `sweep-reference` the reference comparison report;
`sweep-dispatch` six findings confirmed, two dismissed, then the fix prompt Sweep would queue in Orbit (it waits for the approval);
`sweep-fix-ships` that prompt dispatched, landing on Orbit's Launchpad, approved, run and shipped; `sweep-first-check` the First check wizard
on Acme Web from Home ("Set up another app"), and `sweep-first-check-empty` the same from a Sweep with no apps at all ("No targets yet").
The wizard scenes drive the wizard's own controls at video pace (seconds since the scene started, measured on the built bundle; the scene
starts about 2.1 s after the page loads; both variants within 0.1 s): Home 0.2; 1 Choose project 3.0, Acme Web picked 4.9; 2 Connect app 7.5
(URL typed), Connect & discover 11.9; 3 Select screens 13.7 (Home is preselected; Product, Cart and Checkout ticked by 20.4; an HTML design
attached to each of the four by 28.6: `home.html`, `product.html`, `cart.html`, `checkout.html`, self-contained pages wrapping the Acme design
pictures the review compares against); 4 Test setup 29.9, Test 31.7, app and design previews 35.3 (the list then scrolls to Checkout and its
caution), Save tested setup 42.9; 5 "Acme Web is ready for its first check." 43.8; Run first Visual check 47.4 (launched from the wizard, no
setup sheet), running 47.5; the review of the four screens, on Cart with its eight findings, 62.6. `demo.state.sweep.firstCheckMarks` has them for each run.
`__sweepApp`: `show('home'|'targets'|'coverage'|'reference'|'smoke'|'heuristics')`, `review(surface, { view, zoom, finding })`, `rule(surface, confirm, dismiss)`,
`prepareBatch()`, `startRun(check)`, `reset()`, `firstCheck({ pace })` (first-check mode only), `fresh`.

**Size.** The viewer adds 23 files, 5.9 MB raw (5.6 MB gzip), 5.3 MB of it the Material Symbols Rounded font (the dashboard and Image
Studio each ship a different build of the same font; they are not shared), plus 10 capture files (0.3 MB) under `/out/`. It only downloads
when Sweep is opened.

**Not verified.** A deploy to Vercel (`/sweep-app` with and without a trailing slash is handled by `<base>`; the `/out/*.png` Content-Type
rule is the one header here that matters: the bytes are WebP); the viewer's own flows that need a real harness or a registered local repo
(registering an app answers success without registering anything; the "Retry capture" and authoring buttons do what the viewer does when
nothing is behind them); the legacy `visual-review.html` (not vendored; the dashboard never embeds it); phone width (the viewer's layout
is desktop, as the demo's website page).

**Sweep quirks seen on the way (not fixed, not worked around in the vendored files).** Fixed by `55681ed` (Sweep #132): the app's own stack
frames now get the class `frame-app` (they used to get `app`, the root layout's class, and rendered as a block of their own; the demo's trace
now marks them), and the seeded target list, `COV`, `ROUTES` and the `imagestudio` fallback slug are gone (`review.js` still names
`imagestudio` in two code paths). Fixed by `eb7d099` (Sweep #134), all seen in the wizard at `55681ed`: checkout and payment pages were
refused as unsafe; re-rendering put a long screen list back at the top; screen cards were about 400 px tall; an attached design's input
read "No file chosen"; the start page was named after its `<title>`; step 5 led with Smoke and sent Visual to the general setup sheet; a saved
target kept a folder icon and its slug; Home showed a never-run app as the "last check". Still seen at `eb7d099`:
- The running screen's title names the slug ("Running local visual harness for acme-web"); the line under it uses the display name.
- A screen found from a link is named after the link text ("Stoneware mug, Dusk").

## Sessions (the agent workspace)

The **Sessions** mode (`enterSessionsMode()`, `src/modules/sessions-workspace.js`) is the real UI: a rail of sessions, the session view (conversation
or terminal) and a read-only Changes pane. It draws nothing of its own, so `features/sessions.js` is only the server it talks to. The conversation is
fed with the same governed frames the real server sends (`attached`, `agent-event` assistant/user/delta/result, `permission-ask`, `lease`, `chrome`,
`handoff-notice`, `ended`), and the real conversation model folds them into tool cards, approval cards and notices.

**Routes** (`GET` unless noted; the dashboard line that reads each is in the file header): `/api/agent-sessions` (live rows: turn state, pending asks, last
agent text, base commit), `/history` and `/history/:id` (+ `PUT .../title`, `.../sidebar`), `/changes-summary`, `/:id/changes`, `/:id/changes/diff?path=`,
`/:id/chrome`, `/surfaces`, `/setup`, `/agents`, `/runner-models`, `/admission`, `/preferences*`, `/sidebar-sections`, `POST /api/agent-sessions` (launch),
`POST /:id/end`, `POST /:id/handoff`, the `/:id/candidates*` flow behind the header's Hand off (draft, approve, send; nothing is queued), and `GET /projects`
(the New chat sheet's project list). **WS** `/agent-sessions/terminal?session=ID`: lease (a second viewer, such as the Apollo window, is read-only until it
takes control), `message`, `permission-answer`, `interrupt`, `input` and `resize`.

**Sessions.** Four scripted conversations (`s-7f3a21` Extract avatar component, working, ending in a Bash permission ask; `s-91be07` a Codex session waiting on
an ask; `s-c40d92` on the node "Studio Mac"; `s-0b8e55` idle), one ended one in Session history (`s-5d2c19`), and every session the CLI replay runs
(`demo-session-143`, ...) mirrored as a terminal session: `__demo.cli.raw/subscribe/input` carry its bytes to the xterm. Diffs are authored as `+`/`-`/space
lines and parsed the way the server parses `git diff`; every count on a card is derived from them.

**Interactivity** (all simulated, nothing executes): a reply gets a short scripted turn that says plainly that nothing runs; Allow/No settle the ask and the
agent carries on (an allowed tool answers "Demo mode: no command was executed"); Stop interrupts; End and Hand off work; New chat starts a session. A visitor
who opens Sessions lands on the hero session and a slow live run starts (not with `?autoplay=0`).

**Scenes:** `sessions` (the mockup arrangement, grouped by state; the live run holds for 30 s, then runs slowly), `sessions-live` (the hero session
progressing: tool calls stream in, the diff and the counts grow, it ends on an ask), `sessions-question` (the Codex session with its approval card),
`sessions-handoff` (the hero session's ⋯ menu at ~2.5 s, "Hand off to a new session" at ~4 (the modal: "This session writes its own summary..."),
Codex CLI picked at ~6.8, Hand off at ~9: "Handed off to a new session.", the new Codex session opens with "Sent by Orbit from the previous
session"; at the rail's next refresh the new card shows and the old one, ended, leaves the rail; it is in Session history).

**What the product does not have** (so the demo cannot show it): the Design mockup's "Suggested check" card, its numbered-options question card, a "Working · 0m 42s"
footer and a Context-compacted divider that comes from the agent. The approval card is the question card here; "Context compacted" is a quiet notice
(`handoff-notice`). Ended sessions show in the rail only while open (the rail lists running sessions).

## Reach (the plugin)

Reach is the first-party plugin Orbit ships in `defaults/plugins/orbit-reach/` (v1.2.0): email sequences for the users of the apps you
build. In the product the right rail's **Plugins** button opens the plugin tray (`src/dashboard.html` `_pluginTray*`), whose strip lists
Discord (native) and "Reach email sequences"; Reach's entry frames the plugin's own page, `/plugins/orbit-reach/panel.html`, served by
`src/plugins/plugin-loader.js` (an `express.static` mount of the plugin folder). The page calls its tools through `POST
/api/plugins/orbit-reach/call-tool`, which runs the handlers of the plugin's `index.js`; those call Reach's own MCP endpoint, and the three
that can send email (activate, enroll, resume) first raise Orbit's approval card. The demo keeps every one of those layers real except the
two servers:

- **The plugin's own pages.** `panel.html`, `editor.html` and their JS/CSS/icon are served from this repository at the real URLs
  (`serve-demo.mjs` `reachFiles()` / `publicReachText()`; the build copies them to `<out>/plugins/orbit-reach/`). The two pages get
  `features/reach-app.js` right after `<meta charset>`: it hands their call-tool and `/vault/orbit-reach.<KEY>` requests to the dashboard's
  runtime (the parent window, same origin) and turns the editor's `window.close()` into closing its window. Two text substitutions in every
  served file, nothing else: Reach's real address becomes the fake host **`reach.pocketnotes.dev`** (so it never shows, also in the
  approval card's request line and the "Open Reach" links), and the signup signature header `X-DanceOS-Signature` becomes
  `X-Reach-Signature` (no other project's name in the bundle).
- **The plugin's real handlers.** `features/reach.js` loads the served `index.js` and `signup-snippets.js` and runs them as the CommonJS
  modules they are: every tool handler, the approval card builder (`approvalPresentation`) and the prepare / approve / commit flow
  (`gatedCommit`) are the plugin's code. Only `require('./reach-client.js')` is answered in the page, by a fake Reach (same exports and
  error messages, the Reach MCP tools the plugin calls, with a little latency), and the plugin host API (`getSecret`, `requestApproval`,
  `queuePrompt`, `getQueuedPrompt`, `getProjects`, ...) by the runtime.
- **Orbit's approval card.** `requestApproval` emits the same `destructive-op-pending` event the server sends, with the plugin's
  `details.presentation`, so the dashboard's own structured card (`src/modules/approval-presentation.js`) draws it; Approve / Deny answer
  through `POST /api/destructive-op/:id/respond`. Nothing "sends" without that card: activate (panel or editor), enroll and resume all go
  through it.
- **The pop-out editor.** The panel asks Orbit for a window (`plugin:openWindow`, `src/modules/plugin-bridge.js`), which calls
  `window.open('/plugins/orbit-reach/editor.html?seq=...')`. A browser capture cannot show a second OS window, so the demo draws that window
  over the dimmed dashboard: the same page at the same 1280 x 800, in a frame whose title bar follows the page's own `<title>` ("Reach
  sequence editor" while it loads, then "Welcome series · Reach", as the editor sets it).
- **Tray.** `GET /api/plugins` and `/api/plugins/panels` list Discord and Reach (folder order, `plugin-loader.js` shapes; Reach's icon is
  `send`, which the strip draws as the generic puzzle piece, as the product does for a non-image icon). The stored panel width
  (`orbit-plugins.panel-width`, `_pluginApplySavedPanelWidth`) is 760 px, so the plugin page reads in a 1080p frame (the default is 360).
  Discord's one-time auto-open is marked done. The rail button opens the tray on Discord (`toggleRightPanel` defaults to it), so the scenes
  then press "Reach email sequences" in the strip, as a person would.

**Data** (`__demo.state.reach`, all invented): workspace "Pocket Notes", `ws_pn7Q2xK`, 212 contacts; key shown as `dk_…9fQ2` (the typed
key is the string `dk_demo_notarealkey_9fQ2`, the signing secret `demo_fake_signing_secret_7c41`); sender "Pocket Notes
<hello@pocketnotes.dev>"; member `sam@pocketnotes.dev` (owner); contacts maya@lumen.dev (Maya Chen), theo@fernmail.dev (Theo Park),
ana@quillbox.dev (Ana Ruiz), sam@lumen.dev (Sam Ito) and six more; tag `app-new-user`, source `app-signup`. "Welcome series" (tag_added on
`app-new-user`): 0 email "Welcome to Pocket Notes" (a "Write your first note" button) · 1 **wait 2 days** · 2 email "One tip: swipe to
archive" with a video thumbnail (`media/reach/tour-thumb.svg`, play button baked in, linked to `https://www.youtube.com/watch?v=demo`) ·
3 branch, clicked, after 3 days, yes → 4, no → 5 · 4 "Nice, you're all set" · 5 "Stuck? Here's a 2-minute tour". The wait is 2 days
because the agent's "add a 2 day wait" edit in `reach-agent` made it so; the approval card therefore reads "4 emails over about 5 days"
(the plugin computes it from the steps). "Beta invite": manual, active, one email "You're in the Pocket Notes beta". Three phases, set by
each scene: `fresh` (no sequences, no signups), `drafted` (Welcome series a draft, 3 people already tagged), `live` (Welcome series live
for 29 days: 164 entered, Active 41 · Completed 118 · Exited 4 · Failed 1; step 1 Sent 164 / Opened 131 / Clicked 72, ...). A visitor who
opens Plugins on their own gets `live`. The panel keeps its tab and setup progress in `localStorage` (`orbit-reach.*`): cleared on every
load, seeded by a scene when it needs them.

**Scenes** (`?scene=`; seconds from the scene start, measured on the built bundle; each records its marks in
`__demo.state.reach.<scene>Marks`, e.g. `setupMarks`, `agentMarks`):

| Scene | What happens |
|---|---|
| `reach-start` | Static. Plugins tray on Reach, not connected: Get started (0/4), the "how" card (signup → tag → sequence), "set up · about 10 minutes · 0 of 4 done", the four steps (step 1 "now"), "words you'll see", footer "not connected · add an API key in Connect · v1.2.0". Step 1's "I don't have one yet" card (its Pro-plan line is pending a product change) is kept out of the frame: only that card is made invisible (`?showall=1` keeps it). |
| `reach-connect` | Connect tab, empty fields (0). The API key types in (1-1.9), the workspace ID (2.3-3.1), the signing secret (3.2-3.9); Connect (4.5), "Checking API key", then the stage rows tick about a second apart: "API key accepted" (5.7), "Checking workspace ws_pn7Q2xK" done (6.8), connected (7.8): header chip "Pocket Notes · 212 contacts", footer "connected · Pocket Notes (ws_pn7Q2xK) · refreshed …", toast "Connected to Pocket Notes". Ends on Get started 1/4 with step 2 "now" (9). |
| `reach-setup` | Connected, Get started step 2 (0): sub-step a with the plugin's signup prompt. Send to an agent (2), "Send to an agent in which project?" → Pocket Notes (3), Add to Orbit's queue (4): "Waiting for your approval in Orbit's Queue. · queue item #59 · … · pending_approval". Needs You opens (5.6) with "[Pocket Notes] Prompt #59 — Wire app signups to Reach", pending approval; Approve there (7.9), Needs You closed (8.3); the row starts (8.5), "An agent is writing…" (9); it ships (13.6). "Listening for a new signup…" spins until maya@lumen.dev arrives: "It works. Reach got maya@lumen.dev a moment ago" (~18.5; at 18 the panel's own Refresh is pressed if its 5 s check has not caught it yet). Next (~21): step 3, the four starters, Welcome series "start here" selected, "3 emails · 4 days"; held. The Launchpad is not shown: opening the Pipeline beside the tray re-mounts the plugin page and squeezes it to ~300 px, so the approval is made in Needs You, the dashboard's other approval surface. |
| `reach-editor` | Drafted. From Sequences, the draft's editor button opens the editor window (0): "Welcome series", draft, "Send test to sam@pocketnotes.dev", Activate…; steps · 6 (wait 2 days, "has video", "checked after 3 days", "YES path from step 4", "NO path from step 4"); step 1 with its preview "as Maya (sample)". Step 3 (4): the preview shows the video thumbnail (5). Step 4 (8): the routing "Clicked email 3?" → YES "5 · Nice, you're all set" / NO "6 · Stuck? …". Step 1 again (12), Send test (13.2) → "Sending test…" → toast "Test of step 1 sent to sam@pocketnotes.dev · 9 tests left this hour · subject starts with [Test] · nobody else got it" (14.6). |
| `reach-activate` | Drafted, the editor window (0). Activate… (1): "before you activate · Activate "Welcome series"?", Emails "4 emails", Who it emails "Everyone newly tagged app-new-user from now on…". Continue to approval (4): "Approve in Orbit's popup…", and Orbit's card (4.7): Approval needed · Reach plugin; Activate sequence "Welcome series"; sends real email · requested by you · Reach editor · time; Emails "4 emails over about 5 days. People take one of two paths at step 4, so not everyone gets every email."; Recipients "… Existing 3 tagged people are not included."; Sent as; request `Reach commit_activate_sequence · seq_wel8Hk2` / `workspace ws_pn7Q2xK · reach.pocketnotes.dev`; Deny / Approve & activate. Approve (10): the editor goes active (read-only) with the toast "Welcome series is active · approved in Orbit · first sends when someone is tagged" (10.6). |
| `reach-results` | Static, live. Results, Welcome series, 30 days: the four counters and the step funnel (wait 2 days, the branch "did they click email 3?" · 118 checked, YES 58 / NO 60, "End of sequence · 118 completed"). `?tab=people` (or `__demo.reach.tab('people')`) opens People: "1 delivery failed in the last 30 days.", All 164 · Active 41 · Completed 118 · Exited 4 · Failed 1, Maya / Theo / Ana / Sam as the PLAN lists them, then six more. |
| `reach-agent` | A Claude Code session on Pocket Notes in the Sessions workspace, "#59 · Wire app signups to Reach", opened on the plugin's signup prompt. Its Reach calls are Orbit MCP tools, so their rows carry the names Claude Code shows (`mcp__orbit__reach_wire_signup`, ...); every reach_* result shown is what the plugin's real handler returned against the fake Reach. **Act A** (2.3-13.8): wire_signup, Read, Write `src/lib/reach.js` (the plugin's reference code), Edit `src/auth/signup.ts` (3 added lines; the Changes pane opens on that diff at ~8.9), the deploy-environment note, signup_activity → "Newest contact: maya@lumen.dev, just now". **Act B** (15.2-32): "write a welcome series for my notes app" typed and sent; README / onboarding reads, list_senders, draft_sequence → "Saved "Welcome series" as a draft (4 emails, 1 branch)…"; "add a 2 day wait before the tip" → update_draft_sequence → "Updated the draft: wait 2 days before email 2." **Act C** (34-52): "how's the welcome series doing? and enroll ana@quillbox.dev in Beta invite" → sequence_stats → "164 people started it. Email 1: 80% opened, 44% clicked. 118 finished, 1 delivery failed." → find_contacts → "… OK? Orbit will also ask you."; "yes" → enroll_contact runs live and raises Orbit's card (~49): Enroll ana@quillbox.dev in "Beta invite", sends real email · requested by an agent · reach_enroll_contact · time; Person "Ana Ruiz · ana@quillbox.dev"; Starts at "Step 1 · You're in the Pocket Notes beta — sends within a few minutes"; Sent as; request with the fake host; Deny / Approve & enroll. Held 3 s, Approve (~52): "Enrolled Ana in Beta invite." `?act=b` / `?act=c` start at that act with the earlier ones already in the conversation (and carry on to the end). The user lines are typed into the session's own composer and sent with its Send. |

`features/sessions.js` gained what this scene needs and nothing else: `define(def)` (a scripted session from another feature, with
`replies`, the turns that answer the person's next messages, in order), a tool step may `run` (its result is what the function returns,
awaited, e.g. a plugin tool waiting on Orbit's card), `dsl`, and `a.enter`.

**Not the product** (said here so it is not mistaken for it): the editor's frame is the demo's (a browser cannot show the second OS
window); the agent session's prose is demo copy (its tool calls and their results are the plugin's); Reach itself (its MCP endpoint,
rendering, sending, statistics) is the fake in `features/reach.js`, so the email preview is a demo rendering of the step, not Reach's.
Not demoed: the panel's Help & guide, the agent brief (REACH.md), image upload for a video thumbnail (the dialog opens; the upload answers
with the demo thumbnail).

## Build, serve, capture, deploy

The demo renderer subsets dashboard icons (`python scripts/subset-demo-fonts.py`,
requires `fonttools[woff]`) and defers terminal, diff, highlighting, diagrams,
Sessions, Studio, Sweep and Memtrace until first use. The builder minifies by
default, extracts large classic scripts without changing their order/global
scope, and emits WebP bytes with explicit MIME headers for large illustrations.
Use `--no-minify` / `--no-slim-images` only for debugging.

`node scripts/demo-probe.mjs --static --bundle dist-demo --width 1440 --height 900`
reports a conservative manifest transfer estimate when live browser checks are
disabled. Its `readyMs: null` is deliberately unobserved. The live probe reports
cache-disabled transfer, ready time, panel width and project overlap; run it at
1280x800, 1440x900 and 1920x1080 when an operator enables browser verification.
The website warms the demo cache independently of the tour on idle/hover, except
on Save-Data/2g. It covers the iframe with a solid progress screen until ready.

Owner: website/build workstream (`scripts/build-demo.mjs`, `scripts/serve-demo.mjs`,
`scripts/demo-probe.mjs`, `scripts/demo-capture.mjs`, `scripts/demo-cdp.mjs`, `landing/`).

### Build the static bundle

```sh
node scripts/build-demo.mjs [--out dist-demo] [--minify] [--minify-inline] [--slim-images]
                            [--include /assets/icons/png/] [--loose-csp] [--css-fallback]
                            [--app desktop|mobile|both] [--no-measure] [--image-studio <dir>|off] [--sweep <dir>|off]
                            [--frame-ancestors "https://www.orbitdev.app https://orbitdev.app"|off]
                            [--allow-vercel-previews]
```

Produces a self-contained bundle to be served **at an origin root** (`dist-demo/` by
default, gitignored; the directory is wiped on each build, but only if it is empty or was
produced by this script, which marks it with `demo-build.json`). What it does:

1. Renders `index.html` with `renderDemoHtml()` (real `src/dashboard.html` + the runtime
   `<script>` tags in `manifest.json` order).
2. Copies every asset the page loads. It walks the page, every copied `.js/.cjs/.css`
   (static `import`s, dynamic `import('…')`, `url()`, and `/modules|vendor|icons|assets|ui/…`
   string literals), and whole directories that code can request dynamically
   (`/modules/`, `/demo-runtime/`, `/icons/`, `/ui/animations/`, `/assets/icons/providers/`).
   Big image directories (`/assets/images/`, `/assets/onboarding/`, `/assets/icons/png/`) are
   bundled only for files referenced statically, which keeps the output ~40 MB instead of
   well over 100 MB. If the runtime/fixtures start referencing images built from a template string, the
   build prints a `dynamic asset prefixes` warning; add `--include <dir/>` for those.
   Asset routes mirror `src/server.js` through `assetTable()` in `serve-demo.mjs`.
3. Generates `dashboard.generated.css` with the main checkout's Tailwind CLI, run with this
   checkout as cwd (so the content globs see *this* `dashboard.html`/`modules/`) and
   `NODE_PATH` pointing at the main checkout's `node_modules` (so `tailwind.config.js` can
   `require('@tailwindcss/forms')`). Output goes to `.orbit/tmp/demo-build/`, never into a
   `node_modules`. If Tailwind fails (or with `--css-fallback`) it copies the main checkout's
   `src/dashboard.generated.css` and warns that it may be stale.
4. Rewrites the page's inline CSP meta (see below), adds `noindex`, writes `vercel.json`
   (headers only), `robots.txt` (`Disallow: /`) and `demo-build.json` (commit, date, size).
5. Writes `prefetch.html` and `preload-manifest.json` (see [Prefetch](#prefetch-for-the-website)).
6. Prints a size report (raw / gzip / brotli per category; text is compressed, images and
   fonts are counted raw).

Optional size steps (off by default; all loaded read-only from the main checkout's
`node_modules`, never installed): `--minify` (esbuild on external JS/CSS), `--minify-inline`
(esbuild whitespace+syntax only on the page's inline scripts, identifiers untouched),
`--slim-images` (sharp: PNGs over 400 KB, max width 1600, palette recompression, same file
names).

#### Bundle CSP

`dashboard.html` ships a CSP meta written for the desktop app: it allows
`http://localhost:*` / `127.0.0.1:*` and any `https:` host in `connect-src`. On a public
origin that is wrong. The build strips every localhost origin from all directives (a stray
request must never reach a visitor's own Orbit on `localhost:4853`) and pins
`connect-src` to `'self' data: blob:` plus the CDNs the runtime lets through
(`cdn.jsdelivr.net`, `cdnjs.cloudflare.com`, `unpkg.com`, Google Fonts). `script-src`,
`style-src`, `img-src`, `font-src` and `frame-src` keep `https:` (lazy CDN libs, fonts,
avatars). `--loose-csp` keeps the original `connect-src`. The page has no service worker, so
nothing else depends on the origin.

### Serve and verify the built bundle

```sh
node scripts/serve-demo.mjs --static dist-demo --port 4873     # plain static server, no rewrites
node scripts/demo-probe.mjs --bundle dist-demo --shot .orbit/tmp/demo-build/built.png --strict
```

`--bundle` serves the directory on a free port for the run. The probe's top-level
`errorCount` = runtime errors + console errors + same-origin failed requests (404s, blocked
assets) + CSP violations; `--strict` exits 2 unless it is 0. Third-party failures (a CDN the
dashboard lazy-loads from) are listed separately under `thirdPartyFailures` and do not count.

### Capture launch-video footage

```sh
node scripts/demo-capture.mjs [--url URL | --bundle dist-demo] [--qhd] [--scenes a,b] [--list]
                              [--frames 120 --interval 100] [--scene-wait 8000] [--ready '<js>']
```

Loads the demo, enumerates `Object.keys(__demo.scenes)`, then per scene loads
`?scene=<name>&clean=1` (add `--autoplay 0|1` to append `&autoplay=`), waits `--scene-wait`
and saves `<out>/<scene>.png` at 1920x1080 (`--qhd` = 2560x1440 from the same layout via
deviceScaleFactor 4/3). `--frames N --interval ms` saves `<out>/<scene>/0001.png …` for
ffmpeg instead. With no scenes defined it captures the default view as `default`. Default
target: `dist-demo/` if built, else an in-process dev server. Output goes to
`.orbit/tmp/demo-capture/` with a `manifest.json` (per-scene pixels, effective fps, console
errors). The browser is headless, so nothing opens on screen.

### Prefetch for the website

The website warms the visitor's cache before the demo is opened: it loads
`<demo origin>/prefetch.html#kind=mobile` (or `#kind=desktop`) in a hidden iframe. That page fetches the paths of
`/preload-manifest.json` for its kind (`{ "version": 1, "desktop": [...], "mobile": [...] }`; absolute paths on the
demo origin, largest first, at most 200) at low priority, six at a time, then posts
`{ type: 'orbit-demo:prefetched', count }` to its parent. Without a manifest it falls back to a short built-in
desktop list (and nothing for mobile). Both files are written by every build; `prefetch.html` is a fixed text.

The manifest is **measured**: the build boots its own output in headless Chromium (desktop 1600x900, mobile
390x844 touch), records every same-origin request until the demo is ready plus three seconds, keeps the ones that
are files of the bundle and sorts them by size. Without a Chromium (or with `--no-measure`) it falls back to a
static guess: the files the page's own tags point at. The build says which one it used.

### Hosting decision: a separate origin, embedded in an iframe

Serve the bundle at the **root of its own origin**: its own Vercel project on the project's default domain (e.g.
`https://orbit-demo.vercel.app`), embedded from the marketing site's `/demo` page via
`PUBLIC_DEMO_URL` (see `landing/.env.example`). The demo is **cross-site** from the website, not same-site:
`vercel.app` is on the Public Suffix List, so `orbit-demo.vercel.app` and `www.orbitdev.app` are different
sites (a `demo.orbitdev.app` sibling would have been same-site). The demo needs no cookies and keeps nothing it
cannot lose; its `localStorage` and `sessionStorage` are partitioned per embedding site by the browser, which is
fine, because the runtime seeds all it needs on every load.

Why not `orbitdev.app/demo/`:

- The dashboard references assets by absolute path (`/modules/`, `/vendor/`, `/icons/`,
  `/assets/…`, `/favicon.ico`) and dynamic code requests more. None of it can be rebased
  under `/demo/`, and the marketing site already serves its own `/assets/` (with its own
  7-day cache rule) and `/favicon.ico`, so the two would collide.
- Isolation: the dashboard page is ~6 MB with `unsafe-eval`, inline handlers and a runtime
  that monkey-patches `fetch`/`WebSocket`. Same-origin embedding would share storage,
  cookies, analytics and CSP with the marketing site. A separate origin on another registrable
  domain (`*.vercel.app`) is a different site as well, so the browser partitions its storage and sends
  no website cookies to it.
- Decoupled deploys: `landing/vercel.json` has an `ignoreCommand` that only rebuilds on
  changes under `landing/`. A demo built from `../src` would go stale silently if it were
  copied into `landing/public/demo`. As a separate project the demo is deployed when *it*
  changes and the website only needs the URL.
- Licensing/takedown: the repository is private and BSL-licensed; the bundle publishes the
  dashboard's client code. A separate project can be taken down, password-gated or
  restricted with `--frame-ancestors` without touching the website.

Website side (`landing/`): `/demo` embeds the iframe behind a "Start the demo" button
(nothing loads until clicked), scales it to fit widths from 900 px up, and shows a still plus
a desktop-only note below 900 px. "Try the live demo" links were added to the home hero,
Features, the top nav and the footer. `PUBLIC_DEMO_URL` unset means `/demo` shows a
"not switched on" placeholder.

### Deploy (not done by the build)

The bundle cannot be built by Vercel's git integration (it needs the private repo's
Electron-sized `node_modules` for xterm and Tailwind). Build in CI or locally and deploy the
static output:

```sh
node scripts/build-demo.mjs --app both --minify --slim-images          # dashboard at /, phone app at /mobile/
node scripts/build-demo.mjs --app both --minify --slim-images --allow-vercel-previews   # a preview deployment
cd dist-demo && vercel deploy --prod          # project root = dist-demo, framework "Other"
```

`--frame-ancestors` defaults to `https://www.orbitdev.app https://orbitdev.app` (who may embed the demo);
`--allow-vercel-previews` adds `https://*.vercel.app`, `--frame-ancestors off` sends no header.
`dist-demo/vercel.json` sets `X-Robots-Tag: noindex`, `no-referrer`, that `frame-ancestors` policy,
revalidate-always for the pages (`/`, `/index.html`, `/mobile/`), a 60 s revalidation for `prefetch.html` and
`preload-manifest.json`, **five minutes** (`max-age=300`) for code and CSS (`/modules/`, `/demo-runtime/`,
`/utils/`, `/glossary/`, `/ui/`, the dashboard CSS; they are not content-hashed, and a warm boot at
10 Mbps measured 6.0 s without this and 2.8 s with it), one week + stale-while-revalidate for
vendor/icons/assets, and one year immutable for the hash-named font files and for the PWA's hash-named
`/mobile/assets/` (a new PWA build is a new file name, so these never go stale). Header-rule
precedence on Vercel (later rules win for the same key) is relied on and **not verified**. `.cjs` files get an explicit
`Content-Type: application/javascript` rule (Vercel serves them as `application/node`, which `nosniff` refuses to execute), and
`frame-ancestors` always lists `'self'` first (the Apollo, Image Studio and Sweep iframes are same-origin and are checked against the demo page too).
`/sweep-app/` code gets the same five minutes, its fonts and logo a week, and `/out/**.png` (the Sweep captures, WebP bytes) an explicit `Content-Type: image/webp`.
The Reach plugin's files under `/plugins/orbit-reach/` (9 files, 0.36 MB, copied by `emitReach()`) get the same five minutes.
Then set `PUBLIC_DEMO_URL=https://orbit-demo.vercel.app/` (the project's default domain) on the website
project and redeploy it. Re-deploy the demo whenever `src/`, `demo/`, `orbit-mobile/dist/` or the asset
directories change; nothing triggers that automatically.

### Known gaps in the bundle

- `diff2html` is vendored in the repository (`vendor/diff2html.min.{js,css}`, served by `src/server.js` and by the demo's asset table).
- The dashboard lazy-loads `marked` and `mermaid` from public CDNs. An older
  `diff2html@3.4.48` URL 404s on cdnjs (pre-existing in `src/dashboard.html`, also broken in
  the desktop app); the demo works without it, the probe lists it under `thirdPartyFailures`.
- The real server has no route for `/glossary/atlas-renderer.js` (imported by
  `modules/glossary-ui.js`); the demo serves the whole `src/glossary/` directory at `/glossary/`, so the Atlas
  renderer runs its real code. `src/planetarium/` is served at `/planetarium/` (and `/planetarium`), as
  `src/server.js` does; both directories are bundled whole.
- The bundle is ~40 MB raw (~24 MB with `--minify --minify-inline --slim-images`); the page a
  visitor actually downloads is far smaller because fonts (`unicode-range`) and onboarding
  images are fetched lazily.

## Mobile (the PWA demo)

The same idea for Orbit's **phone app**: the real React/Vite PWA in `orbit-mobile/` (the one served
at `/mobile/` by `src/server.js`) runs in a plain browser with no server, on the same runtime
(`shim.js`, the shared fixtures, CLI replay and scenario) plus the files in `demo/runtime/mobile/`.
Phone visitors to the website get this instead of the desktop dashboard.

```sh
node scripts/serve-demo.mjs --port 4870                 # dev: dashboard at /, PWA at /mobile/
node scripts/serve-demo.mjs --app mobile --port 4870    # same server, but / redirects to /mobile/
node scripts/demo-probe.mjs --mobile --url http://localhost:4870/mobile/ --shot .orbit/tmp/demo-mobile/a.png
node scripts/demo-capture.mjs --mobile --url http://localhost:4870/mobile/    # one phone-sized PNG per mobile scene

node scripts/build-demo.mjs --app both                  # dashboard at / and PWA at /mobile/, one origin
node scripts/build-demo.mjs --app mobile                # PWA only (/ forwards to /mobile/)
node scripts/demo-probe.mjs --mobile --bundle dist-demo --strict
```

### What is served

- `orbit-mobile/dist/` **as committed** (Vite `base: '/mobile/'`). It is never rebuilt here and never
  edited; `src/` and `orbit-mobile/src/` are untouched. `dist/sw.js` is **not served or bundled**.
- `index.html` is re-rendered per request (dev) or at build time: the runtime `<script>` tags of
  `runtime/manifest.mobile.json` go right after `<meta charset>`, before the PWA's module bundle (the
  shim is the first script); the web-app manifest link is dropped (nothing to offer "Install" against)
  and a favicon inside the bundle replaces it. The built page also gets `noindex` and a CSP that pins
  every request to the page's origin (`connect-src 'self' data: blob:`, `worker-src 'none'`);
  `--loose-csp` drops the CSP.
- Output of `build-demo.mjs --app mobile|both` lives at `<out>/mobile/`; `/demo-runtime/` is shared with
  the dashboard demo. `vercel.json` gets header rules for `/mobile/*` (page revalidates; Vite's
  content-hashed `assets/` are immutable). The PWA does not depend on a service worker, a request to
  `/mobile/sw.js` is a miss.

### Runtime load order (`runtime/manifest.mobile.json`)

`extends` the dashboard manifest: every shared script, minus `omit` (`features/*`: the desktop's extra
windows; the PWA never opens them), then `scripts`. `demo-chrome.js` is moved to the **end** because it
registers the catch-all route, which must come after every other route.

| File | Purpose |
|---|---|
| `mobile/pwa-boot.js` | boot auth, app state, fake service worker, install UI, push + voice fakes, streamed responses |
| `mobile/routes.js` | the routes only the PWA uses (projects, prompt edits, run logs, docs, builds, settings, agent sessions) |
| `mobile/chat.js` | Apollo as the phone speaks it (`/api/apollo/*`, `{role, content}` messages, streamed replies) |
| `mobile/captures.js` | Captures: list, detail, edit, delete, upload, generated screenshots |
| `mobile/chrome.js` | mobile scenes, the pill position, sign-out guard, CLI session pointer |

### The boot (no connect screen)

- **Auth.** The PWA reads its bearer from `localStorage['orbit-token']` (`hooks/useAuth.ts`
  `getInitialToken`) and validates it with `POST /api/auth/validate-token` (`services/api.ts`
  `validateSavedToken`, needs `{ ok: true }`). `pwa-boot.js` seeds the token; `routes.js` answers the call.
- **App state.** Starting tab (`?tab=pipeline|projects|captures|cli|apollo`, default pipeline),
  `orbit-install-dismissed`, and `orbit_cli_last_sessions['orbit-mobile:cli']`, so the CLI tab attaches to
  the live agent (`demo-session-143`, then whichever run the scenario starts next) instead of opening a shell.
- **Service worker.** `main.tsx` registers `/mobile/sw.js` on load. `navigator.serviceWorker` is replaced by an
  inert container (`register`, `getRegistration(s)`, `ready`, `controller`), so nothing registers or caches,
  and Settings' update check / "Force update" / push code find a registration that does nothing.
  `/mobile/source-freshness.json` and `/mobile/sw.js` are answered in-page. Settings reports the app as up to
  date (simulated; the committed dist may in fact be behind `orbit-mobile/src`, see below).
- **Install UI.** `beforeinstallprompt` is swallowed and `navigator.standalone` is pinned `true`: no install
  banner (Android or iOS UA) and Settings shows "Already installed".
- **Push / voice.** `Notification`, `PushManager` and a push registration are in-memory fakes (no browser
  permission prompt; the "Enable notifications" path is meant to work on an `https:` origin but is **not
  verified** there; on plain `http:` Settings says notifications need HTTPS, as the app does). The mic button records a silent stream (no microphone is opened) and the
  "transcript" is one of four canned questions; speech playback answers 503 ("switched off in the demo").
- **Wide screens.** Above 700 px the page is held to a 430 px column (`?frame=0` disables it).

### Routes the PWA uses, and where they come from

Shared fixtures answer: `GET /queue/all`, `/queue/:p/:id/content`, `/completions/:p`, `/git/:p/status|log`,
`/api/queue/pause` (+ POST), `/health`, `/version`, the scenario's approve / unqueue / cancel / retry / pause
writes, the `/events/stream` feed, and the CLI WebSockets `/agent/terminal?session=` and `/terminal` (the
phone's CLI tab speaks the same frames as the dashboard's). `mobile/*` adds:

| Route | Used by |
|---|---|
| `POST /api/auth/validate-token` | boot |
| `GET /projects` | Projects, Pipeline labels, Apollo project picker |
| `GET /api/node/info`, `/api/queue/shipping-health` | Pipeline |
| `PATCH /queue/:p/:id`, `PATCH /api/prompts/:id/metadata`, `POST /api/prompts/:id/apollo-review-decisions` | edit prompt, complexity, review |
| `GET /api/completions/:p/:n/log` (+ `raw-log`) | "View Log" |
| `POST/DELETE /agent/sessions/:p/:s/mobile-watch` + `output` SSE | live output of the running card |
| `GET /context/:p/index`, `/context/:p/:name`, `/deploy/health/:p`, `/release/builds/:p/history` (+ `/api/builds/...`), `/release/build*`, `/release/mobile-*` | project detail: docs, Git/Deploy, Builds (a Pocket Notes build "runs" for about 14 s) |
| `GET/POST/PATCH/DELETE /api/captures*`, `<img>` + XHR hooks | Captures |
| `/api/apollo/conversations*`, `/apollo/folders*`, `POST /api/apollo/chat` (streamed), `/api/apollo/tts/*` | Apollo |
| `/api/mobile/agent-sessions*` and `WS /api/mobile/agent-sessions/attach` | Apollo > Sessions (a read-only conversation view of the live run) |
| `/api/mobile/push/*`, `/config/settings`, `/api/mobile/transcribe*` | Settings, voice |

The PWA's own `queueRowId` ordering contract is honoured: ids rise with time, so the seeded History rows
are re-dealt oldest to newest at load and the scripted live run takes the next id when it ships.

### Scenes and URL parameters

`__demo.scenes` is **replaced** in mobile mode (the dashboard scenes drive globals that do not exist here):
`mobile-pipeline`, `mobile-approve-flow`, `mobile-running`, `mobile-projects`, `mobile-project-detail`,
`mobile-captures`, `mobile-cli`, `mobile-apollo`, `mobile-apollo-sessions`, `mobile-settings`.
`?scene=<name>` runs one once the app is up (`?scene=none` skips), `?autoplay=0` freezes the timeline,
`?clean=1` hides the pill, `?tab=` picks the starting tab. When the page is inside an iframe the timeline waits
for `postMessage({ type: 'orbit-demo:visible' })` and pauses on `orbit-demo:hidden`; the page posts
`{ type: 'orbit-demo:ready' }` to its parent (all of that is `demo-chrome.js`, shared with the dashboard).

### Size

`build-demo.mjs --app both|mobile` prints a `MOBILE BUNDLE` line: everything under `/mobile/` plus the runtime
scripts the PWA page loads, 23 files: **1.92 MB raw / 1.06 MB gzip / 1.00 MB brotli** (`--minify`: 1.80 / 1.03 /
0.98 MB). The Vite bundle is 0.86 MB (0.24 MB gzip), the remaining raw weight is three identical 200 KB PNG icons
and the icon font. What a phone actually downloads at boot (the 18 files of `preload-manifest.json`'s `mobile`
list) is 1.40 MB raw / 0.54 MB gzip / 0.49 MB brotli.

### Tooling

- `demo-probe.mjs --mobile` / `demo-capture.mjs --mobile`: 390x844 CSS px at 3x (`--scale 2` for lighter
  frames), touch, Android Chrome UA, default path `/mobile/`. `demo-cdp.mjs` exports `MOBILE_PROFILE` and
  `launchBrowser({ mobile: true })`. The probe also prints `serverMisses` for a dev server now.
- `launchBrowser` now takes a free debugging port from Chromium (`--remote-debugging-port=0`) instead of a
  random port in a 500-port range: two runs at once could land on the same port and drive each other's page.
- `build-demo.mjs --app both` reports a `MOBILE BUNDLE` line: everything under `/mobile/` plus the runtime
  scripts the PWA page loads.

### Known gaps

- **The committed `orbit-mobile/dist` is behind `orbit-mobile/src`.** `dist/build.json` carries source
  fingerprint `304f94ec...` (built from `b9404d8e0` plus uncommitted work); the current source fingerprints to
  `2e33e508...` (`classifyBundleFreshness` says `bundle-built-from-older-source`). The demo shows what the
  dist shows. A fresh `cd orbit-mobile && npm run build` (run by the operator, not here) and a re-commit of
  `dist/` would bring the demo up to date; nothing in the demo has to change for that.
- Not demoed: the run diary (only offered for ludicrous-complexity rows of projects with a `diaryPath`),
  the retry-model picker (newer than the dist), real push delivery, and anything that needs a second device.
- The Pipeline "Changed files" list of a shipped row is the shared fixture's per-project list and does not
  always match the prompt (e.g. #143).

### Explainer-video additions (mobile)

- `mobile-cli-question` (~38 s; marks in `__demo.state.mobileCliQuestionMarks`): CLI tab 2.3 s, **Attach** 3.7 s, #143 picked 5.2 s;
  the live run plays until its settings test fails (~21.8 s after load), the agent asks "Lighten --switch-track-off to #4a5166? (y/n)"
  (~23 s), "y" is typed into the terminal (~26.4 s, through xterm's own textarea, so it travels as a real `input` frame) and Enter
  (~27.6 s); the run then carries on with its own next steps (the token lightened, tests passing) and ships. While this scene runs the
  phone's `/agent/terminal` socket is opened on a relay (`mobile/chrome.js`) that forwards cli-replay.js's bytes and can hold them for
  the question; the question text is wrapped to the phone terminal's width.
- `mobile-settings-notify`: Settings > Notifications > **Enable notifications**, then Status **Enabled** and **Send prompt test**.
  The PWA offers Web Push only on an `https:` page (`getStaticPushAvailability`), so on a plain-http capture the scene ends on
  "Notifications require a secure HTTPS connection"; checked over a local https proxy, where it ends on Enabled. `POST
  /api/mobile/push/test` is answered (nothing is sent; the OS banner is never shown).
- `mobile-captures-send`: Captures > Screenshots, a phone screenshot picked (drawn in the page from the demo's screenshot art,
  `Screenshot_20261006-124210.png`), **Upload 1**, then Orbit Captures with it first: "just now", **MOBILE**. Uploads are now saved
  as the real route saves them: source `mobile`, `capture-<timestamp>.jpg`, no label.
- `mobile-approve-flow` is unchanged on purpose (phone approval is being restored separately).

## Feature scenes for the explainer videos (Security, Benchmark, Memtrace, Mobile Setup)

Desktop scenes added for the explainer series (`?scene=<name>&clean=1`; timings measured on the built bundle at 1920x1080).

**Security** (`features/security.js`)
- `security-plan-careful`: the fix plan, scrolled to "Then — careful changes, one at a time".
- `security-plan-step` (~40 s): step 1 of the plan (the payment webhook key) is previewed and approved through the plan-step API (the path
  `orbit_security_plan_step_preview` / `_approve` take; the plan view hides its own step controls in `security-mode.css`), and the step
  list reads **In progress**, then **Checking the change**, then **Confirmed fixed**, with "1 of 13 done". The stages are slowed 2.2x for
  this scene (`?stageslow=`). Since PR #66 the standalone fix page (`security-fix`) shows its stage as visible text too ("Checking the change").
- `security-vault`: the finding "Known credential appears in source code" (scanner `vault`, rule `known-secret`, evidence `[redacted
  Vault secret]`, as `scanSecrets` writes it) on Acme Web. The finding is added only for this scene or with `?vault=1`, so every other
  scene keeps its counts.
- `security-trends-chart`: Trends scrolled to the "Are we improving?" chart.

**Benchmark** (`features/benchmark.js`)
- Job **#43** ("Fix the flaky checkout redirect test") is now an **agentic** job: Claude Code + Sonnet 5.5 (the pick), Codex CLI + GPT-6 Sol,
  Grok CLI + Grok 4.7, subscription auth, `claimed: null` and so no honesty verdict, as agentic runs store.
- Apply follows `src/benchmark-apply-project.js`: `GET /jobs/:id/apply` marks API-mode runs `applyable: false, reason: 'api-metadata-only'`;
  `POST` on an API-mode job answers `{ ok: false, state: 'not-applyable', reason: 'api-metadata-only' }` and the dashboard shows its real
  refusal; on #43 it answers `applied` with the two test files.
- `benchmark-new` (~24 s): New benchmark > Advanced on Acme Web, API mode, five model rows added and labelled one by one (7.2-14 s), the
  checkout-migration task typed (14-20 s), runs per model 3 -> 2, spend cap 18 (the builder's own estimate for 5 x 2 is ~$15.56), Run
  benchmark (24.4 s), landing in live job **#47**, the job `benchmark-run` shows. Marks in `__demo.state.benchNewMarks`.
- `benchmark-apply` (~12 s): #43, the pick's drill-down, **Use this**, **Apply it**, "Applied to your project", uncommitted, 2 files changed.
  `benchmark-apply-api`: the same on #44, ending on the real refusal.
- `benchmark-community` now scrolls (after ~1.8 s on the board) so "Community trends · model drift" and its cards show whole.

**Memtrace** (`features/memtrace.js`)
- `memtrace-cochange` now shows **acme-api:RateLimiter.consume** (tokenBucket.ts 82 %), so one symbol runs through the video; the former
  scene is `memtrace-cochange-settings`.
- `memtrace-activity-lookups`: Context efficiency scrolled past the money tiles to "Recent lookups".

**Mobile Setup** (`features/mobile-setup.js`, registered in `manifest.json`)
- `mobile-setup`: the sidebar's Mobile Setup drawer with every section, then scrolled to "Install as app". `GET /api/mobile-setup-data`
  is answered field for field as `src/routes/captures.js` does. Nothing is real: the host is `demo-workstation.orbit.example` (a reserved
  domain), the token is the word `demo-not-a-token`, and the QR (made once with the `qrcode` package and inlined) encodes
  `https://demo-workstation.orbit.example/mobile?token=demo-not-a-token`.

## First-run scenes ("Your first 5 minutes with Orbit")

`features/first-run.js` (registered in `manifest.json`, desktop only). Every screen is the dashboard's own code on demo data; the file
stands in only for what Electron's main process and Orbit's server answer. Timings are seconds from the scene start, measured on the built
bundle at 1920x1080; each scene records them in `__demo.state.firstRun.<scene>Marks` (`firstLaunchMarks`, `firstLaunchNoagentsMarks`,
`apolloWelcomeMarks`, `importWizardMarks`, `firstPromptMarks`, `cliMessageMarks`, `completionsMarks`), with `pageAt`, the scene start in
seconds from navigation start.

**Fresh workspace.** `first-launch`, `first-launch-noagents`, `apollo-welcome` and `import-wizard` (or `?fresh=1` on any URL) start with no
projects (`/status` lists only what was imported in this visit), an empty Pipeline, no Apollo history and no running agent. On an empty
queue the Pipeline's first poll matches its startup hash and the panel keeps its "Loading…" placeholder (seen here; likely the product
too): the scenes force the panel's own `rpPipelineRender` once, which draws its real empty state ("No prompts yet."). `demo-chrome.js`
treats a fresh workspace as booted without a project in the sidebar.

| Scene | What happens |
|---|---|
| `first-launch` | The first-launch overlay (`#first-launch-overlay`), shown from page load: Welcome, "Glad you made it.", both choices dimmed (0); the Terms box ticked, choices brighten (1.5); **First time here** (2.5) -> "Let's get you in." with **Continue with GitHub / Google**; **Continue with GitHub** (6.0) -> "You're in", **Ready to lift off?**, "Checking for coding agents..." (7.0); "✓ Found Claude Code, Codex, and Grok CLI" (9.0); **Launch Orbit** (10.5-10.9) -> "✓ dcg protection installed", the overlay shatters to the (empty) dashboard (~11.8). |
| `first-launch-noagents` | The same, with "No coding agents found — Apollo can help you set one up" at 9.0; Launch Orbit then reports "No coding agent CLI detected — protection will be offered when you connect one" and continues. |
| `apollo-welcome` | The empty dashboard with the Pipeline open ("No prompts yet."), the Apollo window opening (0, ready ~1). Apollo's onboarding greeting (`electron/apollo-window.js` openApolloWindow) typed by Apollo's own `apolloTypeOnboardingTurn` (~1.3); **Jump right in** / **Walk me through it** (~3.5); **Jump right in** clicked (~4.7; the real CTA handler: `POST /api/onboarding/path`, then the hidden `[CTA_RESPONSE:jump_in|…]` turn); Apollo's reply, "Bring in a project you already have with **Import**, or start a new one with **+ New Project**. Both are at the top left of the sidebar, under Projects." (~5.6); the dashboard's own highlight ring on the sidebar's **Import** pill (6.5; `applyHighlight`, target `projects-import-button`). Nothing is clicked for you. |
| `import-wizard` | **Import** clicked (0) -> the Import Project window: Select Folder, **Browse** -> `C:\Projects\acme-web` (1.3); **Scan for Projects** (2.0) -> Discover, "Scanning...", Acme Web found (3.5); **Continue with 1 selected** (4.0) -> Analyze (5.2, the no-Google-key "Configure Projects" form); **Review** (6.0) -> Review & Import; "I understand, proceed" ticked (7.0), **Import 1 Project** (7.5); "Imported 1 of 1 project", the git card "Reading git history…" (8.2) -> "This repo has 214 commits. Build a history from them?" with **Build history** / **Skip history setup** (9.2); **Build history** (11.0) -> "0 recovered, 0 couldn't be read — view samples.", "Counter: unchanged-no-native-commits", five "From git history" samples (12.4); Acme Web is in the sidebar from the import on. |
| `first-prompt` | A fresh Apollo thread (`apolloNewChat`) beside the Pipeline; #143 has shipped. "Change the page title to Hello Orbit" typed (0.5) and sent (2.5); Apollo drafts `[Orbit] Prompt #144 — Change the page title to Hello Orbit` (complexity: low) and asks "Want me to queue it?" (3.6); "Yes" (6.0); the gate card "Apollo wants to run orbit_queue_prompt … Nothing runs until you approve." (6.8); Approve (7.8) -> "✓ Done", #144 on the Launchpad, awaiting approval, and in Apollo's Awaiting approval row; Apollo: "Queued **#144** for Acme Web. It's on the Launchpad, waiting for your approval." The Pipeline shows #144 (9.0); its ✓ approve (10.5) -> Queued ("✓ Approved — Acme Web #144"); Running (13.0, "Claude Code is working on this now"). |
| `cli-message` | Acme Web > CLI, full window, on #144 (started while the page boots; #143 has shipped). "Just the title, skip the rest" typed into **Message Agent** (3.0) and sent (5.0); the dock reads Delivered to session (~7.3) and Acknowledged by agent (~8.8); the note lands in the terminal between two steps and the agent answers "Understood: only the page title. I'll leave the Open Graph tags and the product-page titles as they are." (the `noteReply` of the `acme-web-title` script in `cli/transcripts.js`). |
| `completions` | Acme Web > Completions, full window: #144 "Change the page title to Hello Orbit" on top, Shipped · Work present · its commit · **$** (Low tier). At 5.0 the **Flagged** filter: Ghost Ship 1, Acme Web #134 "Order history: paginate and add status filters" (reported Shipped, its only tagged commit touches COMPLETION_LOG.md; `GHOST_SHIP`, high), with its Ghost ship detail. Acme API #82 keeps its own flag. |

**Stand-ins, said plainly.** Sign-in: `window.orbit.firstLaunch.choosePath` resolves as a finished first-time sign-in after 1 s; no OAuth
window opens and nothing leaves the page. `installDcg` answers installed (or not-applicable with no agents). The agent-detection line is the
one first-launch element not written by the dashboard's own code: its listener (`onAgentDetection`) is registered while the page parses,
before the demo may have a `window.orbit`, so the scene writes the line the way `_setFirstLaunchAgentDetectionMessage` does (same element,
`data-state` and spans, the message that listener builds). The Import wizard's `window.orbit.importProject` (pick, scan, analyze, import)
and `POST /api/projects/:slug/git-bootstrap` answer in the page with the shapes of `electron/` and `src/git-bootstrap.js`. Apollo's replies
are scripted (`S.chatHandlers`, run first by `fixtures/apollo.js`'s `/chat`); in the product they are the model's. The Import ring is the
dashboard's real highlight, but in the product this reply names Import only in words: model-written `[ACTION:highlight|…]` markers are
stripped from streamed replies (`apolloStripActionMarkers` at the end of the stream).

**Also added:** `/onboarding-highlight.js` in the asset table (the dashboard imports it for every highlight); `cli/transcripts.js`
`acme-web-title` (#144, Haiku 4.5) and its `noteReply`, which `cli-replay.js` says as is when a transcript defines one.

**Desktop approvals, re-checked 2026-10-14.** The live deploy still showed "Approval failed: Manual approval requires an Approve click in
Orbit desktop" in `approve-flow` because it was built from `41d99e8b3`, before `features/native-approval.js` existed. On this branch every
approval scene approves through the stand-in with no refusal: the strict probe watches each scene for that text (and "Approval was not
committed", "could not be confirmed") from 0.3 s on.
