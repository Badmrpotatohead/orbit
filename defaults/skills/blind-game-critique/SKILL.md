---
name: blind-game-critique
version: "2.5"
description: >-
  Conduct a blind, player-experience-only critique of a game on its latest live
  production build and deliver a visual sidebar artifact with embedded headless
  screenshots, measured load metrics, commercial benchmarks, and a tiered action
  plan. Use when the user asks for a game critique, critic review, playtest
  evaluation, or AAA-bar review of any game.
---

# Blind Game Critique

Evaluate a game strictly from what a real player sees, clicks, and experiences in a production build of the latest target commit (or an explicitly requested URL) — never from design docs, internal history, or raw tuning constants. Present the complete critique as a visual markdown artifact modeled on an executive AAA-bar review.

## 1. Strict Blindness Rules (Non-Negotiable)

1. **Judge only the live player experience.** Every critique point must trace back to something visible, interactive, or measurable in the built game.
2. **Do not read internal history or planning artifacts.** Never open or rely on design docs, specs, PRDs, audit folders (`context/`, `docs/`, `audits/`, `plans/`, `critiques/`, `COMPLETION_LOG*`), git commit history, changelogs, prior critiques, or developer rationale comments.
3. **Never surface unshipped or flag-gated code.** Do not recommend shipping hidden developer modes, debug switches, or shelved experiments found in source code.
4. **Never critique raw internal constants.** Do not judge speed multipliers, damage coefficients, or internal formulas from source code; evaluate pacing, feel, and balance only by how the game plays on screen.
5. **Limit source inspection to operational steps.** Only read `package.json` or build configs to discover how to pull, build, test, and serve the production bundle locally, or inspect runtime wiring after observing a concrete bug live.
6. **Honor `OWNER_VERIFIED.md` (sole owner sign-off ledger).** If an `OWNER_VERIFIED.md` file exists in the target repository root, you may read it strictly to record human-only checks the owner has already verified (such as audio mix by human ear, physical touch/controller feel, real-device memory/playtesting, or locked owner decisions) with their sign-off date or commit. Do not read any other internal docs.

## 2. Preparation & Live Capture (Headless Only)

1. **Sync to the latest commit and build locally (always):** When critiquing a repository, always critique the newest commit on the target branch built and served locally — never substitute a public production deployment URL unless the user explicitly asks to review that URL. If a public URL is explicitly requested alongside a repo, check whether its deployed commit matches the remote default branch and call out any mismatch up front instead of silently critiquing a stale deployment.
   - Run `git fetch` (never skip it; without it you cannot tell whether the checkout is behind).
   - Confirm the checkout is on the target branch: the branch the user named, otherwise the remote's default branch (`git symbolic-ref refs/remotes/origin/HEAD`). If it is on another branch or a detached HEAD, stop and ask before switching.
   - If tracked files have uncommitted changes (`git status --porcelain --untracked-files=no` is not empty), stop and ask; never build or critique uncommitted work silently, and never stash, reset, or discard it yourself.
   - If HEAD is behind its upstream, run `git pull --ff-only`. If the branch has diverged from upstream (local commits not on the remote), stop and ask instead of merging or rebasing.
   - After syncing, confirm HEAD equals the upstream commit (`git rev-parse HEAD` vs `git rev-parse @{u}`). Do not read commit messages, diffs, or logs to form product opinions; use git only to establish which commit you are critiquing.
   - Note the branch, short commit hash, and sync status (e.g., `up to date with origin/main`) for the artifact header only.
2. **Build the production bundle:** Run the project's production build and automated test suite to record pass/fail status and bundle size.
3. **Determine target platform scope & capture headlessly:** Before testing viewports, determine whether the game targets **Desktop-only**, **Mobile-only**, or **Desktop + Mobile** (default for public browser games) from the user's request, `OWNER_VERIFIED.md`, or clear live cues (such as a desktop-only wrapper or explicit mobile gate). Serve the built production output locally and drive it with a headless browser (such as Playwright / headless Chromium) — never manipulate visible desktop windows.
   - **Desktop + Mobile:** Test and score desktop (`1280×720`), compact desktop (`1024×600`), and mobile portrait (`390×844`) — plus mobile landscape (`844×390`) if the game is landscape-first — at full weight.
   - **Desktop-only:** Test and score desktop (`1280×720`) and compact desktop (`1024×600`) at full weight. Do **not** dock scores or file Tier 0 blockers for mobile phone viewports — record mobile as out-of-scope in the Verification Boundary.
   - **Mobile-only:** Test and score mobile portrait (`390×844`) and landscape (`844×390`) at full weight; treat desktop as out-of-scope.
   - Walk the actual player path from a cold empty cache:
     1. Title / landing screen
     2. Onboarding / tutorial opening
     3. Early active gameplay (first 90 seconds)
     4. Mid-action gameplay (core loop under pressure)
     5. Menus, settings, drawers, and overlays
     6. Victory / defeat / results screen
   - Record real cold-load network metrics: total transfer bytes, decoded bytes, request count, largest blocking assets, and any browser console or page errors.
4. **Stage evidence for the report:** Save or copy every screenshot you cite into an `evidence/` folder alongside the critique report (in Antigravity, `<artifactDir>/evidence/`) so every embedded image renders cleanly.

## 3. Evaluation Rubric — Adversarial Commercial-Buyer Frame

Evaluate as a **skeptical paying player and rival studio critic** who just paid full price for this game on Steam or the App Store. Before scoring, anchor your 10-point ruler with **three named reference tiers** in this exact genre (do **not** use Metacritic scores, which compress into 70–85):
- **~9.0 Benchmark (Genre Leader / Overwhelmingly Positive):** Name 2–3 commercial leaders players happily pay full price for (e.g., *Thronefall*, *Factorio*, *Bad North*, *Brawl Stars*).
- **~7.0 Benchmark (Solid Shipped Indie / Mostly–Very Positive):** Name 1–2 real, feature-complete shipped indies with full menus, shipped art, and playable viewports, but visible polish or pacing flaws.
- **~4.5 Benchmark (Game-Jam / Early Prototype / Mixed):** A functional playable build with placeholder/procedural art, missing screens (no title or results screen), or broken secondary viewports.

On every dimension, ask: *if I paid full price for this right next to the 9.0 leaders, would I keep playing or hit Refund in fifteen minutes?*

Score each dimension out of 10 to **one decimal place** (e.g., `4.3 / 10`, `8.4 / 10` — never whole-integer scores) using **commercial parity**, never school grades (where 70% is a polite C). Start every dimension at **`5.0`** (working prototype baseline) — **never treat `5.0` as a floor**. Every point above `5.0` must be **earned** with visible, shipped commercial-grade evidence; deduct below `5.0` whenever core foundations are missing or broken:
- **`1.0`:** Completely missing or non-functional (absent feature, crash, or totally unusable).
- **`2.0–3.9`:** Stubbed or severely broken (barebones tech proof, major blockers, unplayable core flows).
- **`4.0–4.9`:** Rough prototype with missing foundations (placeholder/fallback art, missing title/settings/results screens, broken secondary viewports, thin feedback).
- **`5.0`:** Working prototype baseline — something real is there in prototype fashion and playable on the main path, but clearly unfinished.
- **`5.1–5.9`:** Strong prototype showing clear craft in parts, still missing shipped assets, shell screens, or multi-viewport readiness.
- **`6.0–6.9`:** Feature-complete early indie with real shipped art and full basic shell, but rough edges or clear launch risks.
- **`7.0–7.9`:** Solid commercial indie with real craft, held back from top-tier leaders by specific, fixable gaps.
- **`8.0–8.9`:** Top-tier commercial quality genuinely competitive with named genre leaders; ready to charge money with pride.
- **`9.0–9.9`:** Award-caliber standout rivaling the best games in its genre.
- **`10.0`:** Absolute AAA, top-of-the-genre, award-winning, genre-defining benchmark.
- **Anchor self-check:** Before finalizing scores, compare each dimension directly against your own `~4.5` prototype anchor and the `1–10` ladder above. If a dimension still exhibits defining prototype defects (fallback/missing assets, missing front-end or end screens, broken secondary viewports, or severe friction), it must score below `5.0` — do not float it into the `5s` or `6s` just because the build boots cleanly.
- **Anti-nitpick, platform-scope & owner-verified rules:** Never invent findings just to fill a template — if a dimension genuinely matches commercial leaders with no observed defects, write `None observed` in the gap column and award `8.5+`. Never dock scores for viewports outside the game's declared platform scope (e.g., mobile phone layout on a desktop-only game). Any human-only check signed off in `OWNER_VERIFIED.md` or the prompt counts as verified and must never dock a score. If no true launch blockers exist, write `None — launch-ready` under Tier 0.

1. **Originality & Design Identity** — Hook clarity, mechanical distinctiveness, and differentiation from genre peers.
2. **Core Gameplay, Balance & Pacing** — Feel of the core loop, cognitive load, difficulty curve, and first-90-seconds impression.
3. **Visual Polish — Game World** — Cohesion, readability, materials/art direction, animation, and specific visual blemishes seen in captures.
4. **Visual Polish — UI, HUD & Typography** — Menu-vs-gameplay consistency, layout collisions across viewports, text legibility, and cheap tells.
5. **Special FX, Tactile Feel & Audio** — Feedback on key verbs, visual payoff, and audio presence (mark human-ear mix quality as unverified unless signed off in `OWNER_VERIFIED.md` or the prompt).
6. **Replayability & Retention** — Session arc, progression cadence, variety, and "one more run" pull.
7. **Ease of Use & Onboarding** — How cleanly a cold player grasps the controls and rules without stalling.
8. **Loading & Platform Readiness** — Measured cold-load weight, request count, asset bottlenecks, and target-device fit.
9. **Market Value, Pricing & Platform Placement** — Realistic price band, best launch channels, competitive positioning, and funnel fit.

## 4. Report / Artifact Format

Write the full report as a markdown document (`<game-slug>_critique.md`) — in Antigravity, save it as a user-facing sidebar artifact in the conversation's artifact directory; in Claude Code or Codex, save it (and its `evidence/` screenshots) in a clean non-tracked report folder (or wherever the user specifies) so the repo stays clean — with the following structure:

1. **Title & Build Header:** Build commit/branch, sync status against the remote (e.g., `up to date with origin/main`, or why it could not be synced), **Platform Scope** (`Desktop-only`, `Mobile-only`, or `Desktop + Mobile`), **Skill Version** (always print `Skill: blind-game-critique v2.5` matching this file's `version` field so test runs are traceable), automated check summary, and live browser console error count.
2. **Executive Scorecard Table:** Benchmarks named up front, followed by a 5-column 10-point scorecard table across all criteria plus an overall readiness bottom row:
   - Exact columns: `| Dimension | Score | Verdict | Biggest Strength | Biggest Gap to AAA |`
   - Always format `Score` to **one decimal place** (e.g., `7.4 / 10`, `8.2 / 10` — never whole numbers) for every dimension and the overall row.
   - Keep `Verdict` short and punchy (2–5 words, e.g., `Flagship differentiator`, `Strong, close`, `Biggest launch risk`).
   - Make `Biggest Strength` specific and concrete (what genuinely hits commercial quality today).
   - Make `Biggest Gap to AAA` pinpoint the single highest-leverage blocker holding that dimension back from an AAA score.
   - Include a bold final row for `Overall AAA Readiness` summarizing the composite score, overall verdict, top standout strength, and top priority gaps.
3. **Verification Boundary (`> [!IMPORTANT]`):** Explicitly separate (a) **Observed Live** (viewports, cold-load capture, test runs), (b) **Owner-Verified** (any human-only checks signed off in `OWNER_VERIFIED.md` or the user's prompt, with date/commit — do not flag these as unverified gaps or launch blockers unless a concrete defect is observed live or the user asks for a re-check), and (c) **Unverified** (remaining human-only checks not yet signed off, such as audio mix by human ear, physical touch/controller feel, real mobile device memory, or outside human playtesting).
4. **Locked Owner Decisions (if any):** Record non-negotiable choices specified in the user's request or in `OWNER_VERIFIED.md`, and do not recommend reversing them.
5. **Deep-Dive Sections:** One section per rubric dimension with embedded screenshots (`![Caption](/absolute/path/to/evidence/file.png)`), what hits commercial quality, and concrete defects tied to specific captures.
6. **Cold-Load Asset Table:** Measured top assets with size and concrete optimization targets.
7. **Prioritized Action Plan:**
   - **Tier 0 — Must-Fix Before Launch** (blocking visual defects, onboarding collisions, critical load/funnel issues; write `None — launch-ready` if no true blockers exist)
   - **Tier 1 — High-Impact Polish** (raises perceived quality a full grade)
   - **Tier 2 — Post-Launch / V1.1 Multipliers** (retention hooks, expansion levers, marketing kits)

After writing the artifact, also save a **text-only** archive copy (all embedded screenshot image links stripped, keeping the full text, scorecard, asset table, and action plan) to `critiques/YYYY-MM-DD_<model-slug>_<short-hash>.md` in the target repository root so the repo keeps a lightweight, searchable history of critiques without bloating git with images. **Always commit and push that archive file to the target repository's main branch** — even if you ran the review inside an isolated scratch workspace or detached worktree, write the text-only archive into the target repo's `critiques/` folder, stage **only** that single `critiques/...md` file (never touch or commit unrelated working-tree changes), commit (`docs(critiques): archive blind critique (<short-hash>)`), and push to the remote so every review from every agent is preserved in the shared timeline. If pushing is blocked (offline, no remote, or branch protection), keep the file in `critiques/` and tell the user it could not be pushed. Never read `critiques/` before conducting a review.

After saving both, point the user directly to the visual artifact in chat without re-summarizing the full report.
