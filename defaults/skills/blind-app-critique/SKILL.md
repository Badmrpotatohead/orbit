---
name: blind-app-critique
version: "2.5"
description: >-
  Conduct a blind, user-experience-only critique of a non-game app (web, SaaS,
  mobile/PWA, or desktop) on its latest live production build or deployed URL
  and deliver a visual sidebar artifact with embedded headless screenshots,
  measured load metrics, commercial benchmarks, and a tiered action plan. Use
  when the user asks for an app critique, product review, UX audit, design
  critique, or best-in-class evaluation of any non-game app or website.
---

# Blind App Critique

Evaluate a non-game app strictly from what a real user sees, clicks, and experiences in a production build of the latest target commit (or an explicitly requested live URL) — never from PRDs, internal history, or raw implementation details. Present the complete critique as a visual markdown artifact modeled on an executive best-in-class product review.

## 1. Strict Blindness Rules (Non-Negotiable)

1. **Judge only the live user experience.** Every critique point must trace back to something visible, interactive, or measurable in the built or deployed app.
2. **Do not read internal history or planning artifacts.** Never open or rely on PRDs, design docs, specs, audit folders (`context/`, `docs/`, `audits/`, `plans/`, `critiques/`, `COMPLETION_LOG*`), git commit history, changelogs, prior critiques, or developer rationale comments.
3. **Never surface unshipped or flag-gated code.** Do not recommend shipping hidden feature flags, internal admin toggles, or shelved experiments found in source code.
4. **Never critique raw internal config or code choices.** Do not judge database schemas, internal thresholds, API internals, or component architecture from source code; evaluate speed, reliability, and workflow quality only by how the app behaves on screen.
5. **Limit source inspection to operational steps.** Only read `package.json`, build configs, or `.env.example` to discover how to pull, build, test, and serve the production bundle locally (or locate the live URL), or inspect runtime wiring after observing a concrete bug live.
6. **Honor `OWNER_VERIFIED.md` (sole owner sign-off ledger).** If an `OWNER_VERIFIED.md` file exists in the target repository root, you may read it strictly to record human-only checks the owner has already verified (such as real-device touch/mobile feel, screen-reader audit, live email/SMS/push delivery, audio/voice quality, or locked owner decisions) with their sign-off date or commit. Do not read any other internal docs.

## 2. Preparation & Live Capture (Headless Only)

1. **Target & sync to the latest commit (when local):** When critiquing a local repository, always critique the newest commit on the target branch built and served locally — never substitute a public production deployment URL unless the user explicitly asks to review that URL. Only critique a public URL when no local repo is provided or when the user explicitly requests it; if both exist, check whether the deployed commit matches the remote default branch and call out any mismatch up front instead of silently critiquing a stale deployment.
   - Run `git fetch` (never skip it; without it you cannot tell whether the checkout is behind).
   - Confirm the checkout is on the target branch: the branch the user named, otherwise the remote's default branch (`git symbolic-ref refs/remotes/origin/HEAD`). If it is on another branch or a detached HEAD, stop and ask before switching.
   - If tracked files have uncommitted changes (`git status --porcelain --untracked-files=no` is not empty), stop and ask; never build or critique uncommitted work silently, and never stash, reset, or discard it yourself.
   - If HEAD is behind its upstream, run `git pull --ff-only`. If the branch has diverged from upstream (local commits not on the remote), stop and ask instead of merging or rebasing.
   - After syncing, confirm HEAD equals the upstream commit (`git rev-parse HEAD` vs `git rev-parse @{u}`). Do not read commit messages, diffs, or logs to form product opinions; use git only to establish which commit you are critiquing.
   - Note the branch, short commit hash, and sync status (e.g., `up to date with origin/main`), or the live deployment URL and timestamp, for the artifact header only.
2. **Build & automated checks (when local):** Run the project's production build and automated test/typecheck suite to record pass/fail status and bundle size.
3. **Determine target platform scope & capture headlessly:** Before testing viewports, determine whether the product targets **Desktop-only**, **Mobile-only**, or **Desktop + Mobile** (default for public web apps) from the user's request, `OWNER_VERIFIED.md`, or clear live cues (such as an Electron desktop shell, explicit desktop-only notice, or separate mobile companion app). Open the deployed URL or serve the built production output locally and drive it with a headless browser (such as Playwright / headless Chromium) — never manipulate visible desktop windows.
   - **Desktop + Mobile:** Test and score desktop (`1440×900` or `1280×800`), compact laptop (`1024×640`), and mobile portrait (`390×844`) at full weight.
   - **Desktop-only:** Test and score desktop (`1440×900` or `1280×800`) and compact laptop (`1024×640`) at full weight. Do **not** dock scores or file Tier 0 blockers for mobile phone viewports — record mobile as out-of-scope in the Verification Boundary.
   - **Mobile-only:** Test and score mobile portrait (`390×844`) and landscape (`844×390`) at full weight; treat desktop as out-of-scope.
   - Walk the actual cold-user path from an empty cache:
     1. Landing / entry screen (first-5-seconds value proposition and CTA)
     2. Sign-up, onboarding, or first-run empty state (if an auth wall blocks live sign-in without credentials, evaluate everything up to and including the gate, and note the auth boundary honestly)
     3. Primary core workflow / main workspace (completing the app's #1 job end-to-end)
     4. Secondary views, navigation, search/filtering, and detail screens
     5. Forms, validation, loading/skeleton states, and error/edge-case handling
     6. Settings, account/billing/upgrade prompts, modals, drawers, and mobile navigation
   - Record real cold-load network metrics: total transfer bytes, decoded bytes, request count, largest blocking assets, time to first meaningful paint / interactive readiness, failed network requests (4xx/5xx), and any browser console or uncaught page errors.
4. **Stage evidence for the report:** Save or copy every screenshot you cite into an `evidence/` folder alongside the critique report (in Antigravity, `<artifactDir>/evidence/`) so every embedded image renders cleanly.

## 3. Evaluation Rubric — Adversarial Commercial-Buyer Frame

Evaluate as a **skeptical paying customer and rival product lead**. Before scoring, anchor your 10-point ruler with **three named reference tiers** in this exact problem space:
- **~9.0 Benchmark (Category Leader):** Name 2–3 best-in-class commercial products customers happily pay full price for (e.g., Linear, Notion, Stripe, Duolingo).
- **~7.0 Benchmark (Solid Shipped Product):** Name 1–2 real, feature-complete shipped tools with working responsive layouts and real polish, but visible UX or speed flaws.
- **~4.5 Benchmark (Functional MVP / Prototype):** A working early build with generic/template styling, missing states, or broken mobile/compact layouts.

On every dimension, ask: *if I were paying full subscription or purchase price for this right next to the 9.0 leaders, would I adopt it or cancel in five minutes?*

Score each dimension out of 10 to **one decimal place** (e.g., `4.3 / 10`, `8.4 / 10` — never whole-integer scores) using **commercial parity**, never school grades (where 70% is a polite C). Start every dimension at **`5.0`** (working prototype / MVP baseline) — **never treat `5.0` as a floor**. Every point above `5.0` must be **earned** with visible, shipped commercial-grade evidence; deduct below `5.0` whenever core foundations are missing or broken:
- **`1.0`:** Completely missing or non-functional (absent capability, crash, or totally unusable).
- **`2.0–3.9`:** Stubbed or severely broken (barebones proof-of-concept, major blockers, broken core workflows).
- **`4.0–4.9`:** Rough prototype / early MVP with missing foundations (generic/template styling, missing states, broken mobile/compact viewports, dead ends).
- **`5.0`:** Working prototype baseline — something real is there in prototype fashion on the main path, but clearly unfinished.
- **`5.1–5.9`:** Strong MVP showing real craft in parts, still missing shipped polish, edge states, or multi-viewport readiness.
- **`6.0–6.9`:** Feature-complete early product with real design and full basic flows, but rough edges or clear conversion risks.
- **`7.0–7.9`:** Solid commercial product with real craft, held back from category leaders by specific, fixable gaps.
- **`8.0–8.9`:** Top-tier commercial quality genuinely competitive with named category leaders; ready to charge money with pride.
- **`9.0–9.9`:** Award-caliber standout rivaling the best products in its category.
- **`10.0`:** Absolute top-of-the-category, award-winning, category-defining benchmark.
- **Anchor self-check:** Before finalizing scores, compare each dimension directly against your own `~4.5` prototype anchor and the `1–10` ladder above. If a dimension still exhibits defining prototype defects (template/placeholder UI, missing core states, broken mobile/compact viewports, or severe trust friction), it must score below `5.0` — do not float it into the `5s` or `6s` just because the app loads cleanly.
- **Anti-nitpick, platform-scope & owner-verified rules:** Never invent findings just to fill a template — if a dimension genuinely matches category leaders with no observed defects, write `None observed` in the gap column and award `8.5+`. Never dock scores for viewports outside the product's declared platform scope (e.g., mobile phone layout on a desktop-only Electron app). Any human-only check signed off in `OWNER_VERIFIED.md` or the prompt counts as verified and must never dock a score. If no true launch blockers exist, write `None — launch-ready` under Tier 0.

1. **Value Proposition & Product Identity** — First-5-seconds clarity, positioning, distinctiveness from category peers, and whether a cold visitor immediately grasps what the product does and why to care.
2. **Core Workflow & Task Efficiency** — Friction on the #1 job-to-be-done, information architecture, navigation clarity, step count, and whether the main loop feels effortless or clunky.
3. **Visual Design, Brand & Hierarchy** — Aesthetic cohesion, spacing, typography, scannability, contrast, and specific visual blemishes or generic/template tells seen in captures.
4. **UI Polish, States & Responsive Craft** — Layout integrity across desktop, laptop, and mobile viewports, alignment, overflow/clipping, empty states, loading states, error states, and modal/drawer craft.
5. **Interaction Feel, Feedback & Accessibility** — Perceived snappiness, micro-interactions, form and button feedback, keyboard/focus handling, text legibility, and touch-target ergonomics.
6. **Onboarding, Activation & Time-to-Value** — How cleanly a cold user reaches their first real outcome without stalling, guessing, or hitting premature friction.
7. **Trust, Reliability & Edge-Case Handling** — Live console/network errors, broken states, validation clarity, copy credibility, and whether the product feels dependable enough to rely on.
8. **Performance, Loading & Platform Readiness** — Measured cold-load weight, request count, asset bottlenecks, rendering responsiveness, and target-device fit.
9. **Market Positioning, Monetization & Conversion** — Realistic pricing/plan clarity (if present), funnel friction, willingness-to-pay cues, retention hooks, and competitive readiness.

## 4. Report / Artifact Format

Write the full report as a markdown document (`<app-slug>_critique.md`) — in Antigravity, save it as a user-facing sidebar artifact in the conversation's artifact directory; in Claude Code or Codex, save it (and its `evidence/` screenshots) in a clean non-tracked report folder (or wherever the user specifies) so the repo stays clean — with the following structure:

1. **Title & Build Header:** Target URL or build commit/branch, sync status against the remote (if local, e.g., `up to date with origin/main`, or why it could not be synced), **Platform Scope** (`Desktop-only`, `Mobile-only`, or `Desktop + Mobile`), **Skill Version** (always print `Skill: blind-app-critique v2.5` matching this file's `version` field so test runs are traceable), automated check summary (if local), and live browser console / failed-network error count.
2. **Executive Scorecard Table:** Benchmarks named up front, followed by a 5-column 10-point scorecard table across all criteria plus an overall readiness bottom row:
   - Exact columns: `| Dimension | Score | Verdict | Biggest Strength | Biggest Gap to Best-in-Class |`
   - Always format `Score` to **one decimal place** (e.g., `7.4 / 10`, `8.2 / 10` — never whole numbers) for every dimension and the overall row.
   - Keep `Verdict` short and punchy (2–5 words, e.g., `Category standout`, `Strong, close`, `Biggest conversion risk`).
   - Make `Biggest Strength` specific and concrete (what genuinely hits commercial quality today).
   - Make `Biggest Gap to Best-in-Class` pinpoint the single highest-leverage blocker holding that dimension back from top-tier commercial quality.
   - Include a bold final row for `Overall Commercial Readiness` summarizing the composite score, overall verdict, top standout strength, and top priority gaps.
3. **Verification Boundary (`> [!IMPORTANT]`):** Explicitly separate (a) **Observed Live** (viewports, cold-load capture, flows completed, test runs), (b) **Owner-Verified** (any human-only checks signed off in `OWNER_VERIFIED.md` or the user's prompt, with date/commit — do not flag these as unverified gaps or launch blockers unless a concrete defect is observed live or the user asks for a re-check), and (c) **Unverified** (remaining checks not yet signed off, such as auth-gated flows without test credentials, real-device touch/mobile feel, screen-reader audit, live email/SMS/push delivery, or outside user testing).
4. **Locked Owner Decisions (if any):** Record non-negotiable choices specified in the user's request or in `OWNER_VERIFIED.md`, and do not recommend reversing them.
5. **Deep-Dive Sections:** One section per rubric dimension with embedded screenshots (`![Caption](/absolute/path/to/evidence/file.png)`), what hits commercial quality, and concrete defects tied to specific captures.
6. **Cold-Load Asset & Network Table:** Measured top assets with size, request/error notes, and concrete optimization targets.
7. **Prioritized Action Plan:**
   - **Tier 0 — Must-Fix Before Launch** (blocking bugs, broken flows, severe layout/mobile collisions, trust or conversion killers; write `None — launch-ready` if no true blockers exist)
   - **Tier 1 — High-Impact Polish** (raises perceived quality and conversion a full grade)
   - **Tier 2 — Post-Launch / V1.1 Multipliers** (retention loops, growth/sharing levers, power-user workflows, expansion hooks)

After writing the artifact, also save a **text-only** archive copy (all embedded screenshot image links stripped, keeping the full text, scorecard, asset table, and action plan) to `critiques/YYYY-MM-DD_<model-slug>_<short-hash>.md` in the target repository root (when critiquing a local repo) so the repo keeps a lightweight, searchable history of critiques without bloating git with images. **Always commit and push that archive file to the target repository's main branch** — even if you ran the review inside an isolated scratch workspace or detached worktree, write the text-only archive into the target repo's `critiques/` folder, stage **only** that single `critiques/...md` file (never touch or commit unrelated working-tree changes), commit (`docs(critiques): archive blind critique (<short-hash>)`), and push to the remote so every review from every agent is preserved in the shared timeline. If pushing is blocked (offline, no remote, or branch protection), keep the file in `critiques/` and tell the user it could not be pushed. Never read `critiques/` before conducting a review.

After saving both, point the user directly to the visual artifact in chat without re-summarizing the full report.
