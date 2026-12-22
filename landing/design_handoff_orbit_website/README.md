# Handoff: Orbit Marketing Website (Mission Console)

## Overview

This is the marketing website for **Orbit by Sivants** — the desktop application for AI-native developers running Claude Code, Codex, and Gemini across multiple projects in parallel. The site supports three product phases:

- **Alpha** — invite-only, currently 47/100 seats (the cohort being marketed to today)
- **Beta** — open waitlist, Q3
- **Launch (1.0)** — GA, Q4

The site is designed to **look and feel like the actual Orbit application**: it lives inside a fake macOS-style window with the same titlebar, sidebar, breadcrumb, and right-rail conventions as the product itself. Visitors are essentially seeing what the app looks like before they install it.

The defining gesture: clicking any item in the in-window sidebar opens a **mocked panel** of that feature (Project Window, Apollo, Memtrace, Vault, Image Studio, Sandbox, Mobile Setup) so visitors can interact with realistic-looking surfaces without installing the app.

---

## About the design files

The HTML in `source/mission-console.html` is a **design reference**, not production code. It uses inline `<style>` and `<script>` blocks, no framework, no build step. The job here is to **re-implement this design inside the Orbit codebase** — almost certainly Electron + React, sharing primitives with the live product UI — using the same design tokens, component vocabulary, and styling conventions as the rest of the app.

If a separate marketing site repo exists, the same applies: re-implement in whatever framework the marketing repo uses (Next.js, Astro, etc.), not by shipping the HTML verbatim.

The HTML file is internally self-consistent and renders correctly in any modern browser; open it directly to verify behavior.

---

## Fidelity

**High-fidelity.** Final colors, typography, spacing, motion, copy, and interaction behavior are all specified. The one explicitly-deferred detail is the sheet-panel open animation (see *Interactions* below).

---

## Goal

Re-implement the design at `source/mission-console.html` as the canonical Orbit marketing site. The site evolves across launch phases — Alpha now, Beta in Q3, Launch in Q4 — but the structure stays. Phase-related copy (seat counts, waitlist numbers, "now/next/future" indicators) is the part that will change.

---

## Page structure (top to bottom)

The site is one tall page rendered inside a fake window. Reading order:

1. **Phase tracker strip** (above the window) — α ALPHA / β BETA / Ω LAUNCH stations connected by dotted lines, with build info on the right.
2. **Window titlebar** — traffic lights, project tabs (orbit.app, Pipeline, Apollo), search affordance, window controls.
3. **Window body** — three columns:
   - **Left sidebar** (192px wide, sticky) — Mission nav + Panels · try them + Live status mini-card.
   - **Main content** (scrolling) — breadcrumb at top, hero, features (top 4 spotlight + 6 secondary + 10 compact), from-the-field quotes, roadmap, final CTA with waitlist form + referral queue widget.
   - **Right rail** (268px wide, sticky) — mini Pipeline panel (header, awaiting approval, patterns lane, history, footer).
4. **Marketing footer** (below the window).

When a sidebar Panel item is clicked, a sheet slides in from the right edge of the sidebar, overlaying the body + rail (titlebar stays visible).

---

## Components

### Phase tracker (top strip)

Three "station" pills connected by dotted lines.

- Background: transparent (sits on page `--bg`)
- Pill dimensions: 5px 14px padding, 999px border-radius, 1px solid border
- Mono font (Geist Mono 11px), letter-spacing 0.4px, uppercase
- **Active station (Alpha)**: `--amber` background, `#fff8e8` text, `0 6px 16px rgba(123,79,30,0.22)` shadow
- **Beta**: `--blue-dim` background, `--blue` text, `rgba(46,93,168,0.30)` border
- **Launch**: `--purple-dim` background, `--purple` text, `rgba(124,74,142,0.30)` border
- **Glyph** (α / β / Ω): 13px, 700 weight, contrasting color
- **Meta** (47 / 100, Q3, Q4 · GA): smaller, dimmed
- **Connector line**: 1px tall, dashed repeating-linear-gradient between stations
- **Build info on the right**: "SYSTEMS NOMINAL · v0.4.2 · build 2812" — green pulsing dot + monospace

Sticky? No — scrolls away with the page. Sidebar/breadcrumb/rail are the sticky elements.

### Window chrome

- `.window` — `border-radius: 14px`, light shadow + 1px inset border, `overflow: clip`, `position: relative` so child sheets anchor here.
- `.titlebar` — 42px tall, gradient bg, 3px amber bottom-border accent line.
- Traffic lights (red/yellow/green standard macOS palette, 11px circles).
- Project tabs (orbit.app active, Pipeline + Apollo siblings) with colored project swatches.
- "Search or jump to… ⌘K" affordance on the right; window controls at far right.

### Left sidebar

- 192px wide, sticky to top of viewport once user scrolls past it.
- Background: `--bg-raised`, 1px right border.
- Section headers ("Mission", "Panels · try them"): uppercase 700 mono-ish, 10px, letter-spacing 1.1px, `--muted` color.

Sections:

**Mission** (anchors that scroll within the page):
- About → `#about`
- Features (badge "20") → `#features`
- Roadmap → `#phases`
- From the field → `#field`

**Panels · try them** (each opens a sheet panel — see below):
- Project window
- Apollo *(marquee — green pulsing dot in place of the open-arrow)*
- Memtrace
- Vault
- Image Studio
- Sandbox
- Mobile Setup

**Live status mini-card** at the bottom (auto-pinned via flex spacer):
- Header: pulsing green dot + "Live" + relative timestamp
- One project swatch + name + prompt id
- One-line description of the latest ship

**Footer hint**: "Reading `orbit.app` · ⌘K to search"

### Breadcrumb

Sticky to top of the content column.

- `orbit.app / About · alpha · invite-only`
- Dynamically updates the active section as the user scrolls (About / Features / From the field / Roadmap / Waitlist).
- Light backdrop blur on the sticky header.

### Hero

- Eyebrow: `● ALPHA 0.4 · 47 / 100 SEATS · INVITE-ONLY` (amber dot, mono, amber)
- H1 (56px, 700, letter-spacing -1.6px, line-height 1.02): *"Orbit is the office your agents **go to work** at."* — `go to work` wrapped in `<em>` colored `--amber`, no background highlight.
- Lede (17px, 1.6 line-height, `--text`): *"Everyone else is building better workers. Nobody is building the **workplace**. Orbit gives Claude Code, Codex, and Gemini desks of their own, a job board to pull from, an approval gate on the way out, and a permanent record of what actually shipped — **verified against git**, not taken on the agent’s word."*
- Two CTAs in a row:
  - Primary: "Join the waitlist →" — amber bg, 44px tall, 8px shadow.
  - Ghost: "↓ See what it does" — transparent bg, 1px border, anchors to `#features`.
- Footer stat strip (mono 11.5px): "20 features in alpha · 143 on the waitlist · ● 47 / 100 alpha seats · macOS · Linux"

### Features section · top 4 spotlight

Four spotlight cards in a 2-col grid, each with:
- Color-coded icon tile (28px, rounded square): amber / blue / green / purple respectively
- "№ 01" small mono number
- Title (17px, 600)
- Description (13.5px, 1.5 line-height)
- A **mini visualization card** at the bottom — a faux UI of the feature in question, with its own little chrome (traffic-light strip + title + body).

Spotlights:
1. **Multi-project prompt queue** — mock shows 4 queue rows, 2 shipped, 1 in-progress with a progress bar, 1 queued.
2. **Multi-agent support** — mock shows Claude Code / Codex / Gemini badges with status dots.
3. **Apollo · embedded chat** — mock shows a tiny chat exchange with tool-call chips.
4. **Pipeline · unified feed** — mock shows 4 projects with build/test/deploy stages, one failing.

### Features section · 6 secondary

Three-column grid below the spotlight. Each card has icon, "№ 0N", title, one-sentence description, and a `feat-chip` showing a concrete metric/example.

5. Encrypted vault (yellow)
6. Completion log (orange)
7. Memtrace (red)
8. Mobile orchestration (blue)
9. Image Studio (purple)
10. Sandbox mode (green)

### Features section · 11–20 compact

A 2-column reference list. Each row: large amber number + name + one-sentence description. Items 11–20 are: Daily summary, Project window surfaces, QA system, Coordinator mode, Dev servers + deploys, AI Coding Glossary, Onboarding arc, Skill discovery, Activity panel, BSL open source.

Header for this section: "▎ + ten more" (blue eyebrow) — H2: *"And ten more things, **quietly doing work**."* — subhead: *"A supporting cast of things we built because we needed them."*

### From the field

- Green eyebrow.
- H2: *"What the cohort is saying."*
- Subhead notes the quotes are placeholders pulled from the private alpha cohort; the developer should swap in real quotes before launch.
- Two side-by-side quote cards. Each: 14px body copy, avatar circle, name + role, lock icon + "alpha cohort" source tag.

### Roadmap (#phases)

- Purple eyebrow: "▎ roadmap"
- H2: *"The road to **1.0**."*
- Subhead: *"Alpha runs today. Beta opens the waitlist. 1.0 ships when we'd hand it to a friend without caveats."*
- Three-row timeline. Each row: date label (left, mono), title + body (center), phase pill (right).
  - Now · α.4 — Alpha · invite-only · 47/100 — "YOU ARE HERE" amber pill
  - Q3 · β.0 — Beta · open waitlist — "Q3 2026" blue pill
  - Q4 · 1.0 — Launch · GA — "Q4 2026" muted pill

### Final CTA (dark section with referral queue widget)

Dark warm-ink background (`--ink` to `#3a2a14` gradient with amber glow).

Two columns:

**Left** — heading "Skip the **line**.", explainer copy about alpha being closed but waitlist being open. Email input + Join button in a styled form card. Meta line below in mono: "143 on the waitlist · weekly pulls into alpha · $0 for the alpha cohort, forever."

**Right** — "Your position" queue widget:
- Header: "▸ your position" + "of 143"
- Vertical ladder with 4 nodes connected by a gradient line:
  - `× 47 / 100 alpha seats` — top of queue, amber glow, "pulled in weekly"
  - `#114 after 3 invites` — amber, "+30 spots · invite three friends and you're in the running for alpha"
  - Green "+10 spots per friend who joins" jump indicator
  - `#144 you, today` — green, "Just joined · estimated beta arrival Q3"
- Below: "your referral link" label + `orbit.app/r/4f9a82` field + Copy / Share buttons.

### Right rail · mini Pipeline panel

Sticky at the top of the right rail. Mirrors the actual Orbit Pipeline panel design (see also `design_handoff_pipeline/` if it exists in the codebase).

- Header: project picker pill ("● All ▾"), live indicator ("● Live · 3→1"), refresh icon button.
- "Awaiting approval (3)" section with:
  - Orbit #2598 — `$$` cost pill, AWAIT pulse badge, two signal pills (queue ETA, touches, complexity), Review / Live runtime tag, A / E / C action triplet.
  - Tellsafe #142 — RISKY (red) variant: red left-border, vault warning signal, "Sandbox" runtime instead of Live.
- "Patterns noticed" purple-themed lane with one pattern row.
- "History" section with 5 colored rows (Orbit, DanceOS, HereForIt fail, Tellsafe, StudioAnchor).
- Footer: WHEN [Today | Week] / SHOW [All | Active | Errors] segmented controls.

### Marketing footer

Below the window. Single line: green pulsing dot + "orbit.app · alpha 0.4.2 · build 2812 · made by humans · oakland, ca · © 2026".

---

## Panel sheet system

Click any "Panels · try them" item to open a panel that slides in from the right edge of the sidebar (`left: 192px` of the window) and covers the body + right rail. The titlebar stays visible.

### Behavior

- Backdrop dims the body + rail with a soft blur (does not cover titlebar or sidebar).
- Click backdrop or press Escape to dismiss.
- Each panel has its own width via `data-size` attribute on `.sheet`:
  - `compact` (400px) — Memtrace, Mobile Setup
  - `medium` (460px) — Vault, Sandbox
  - `wide` (640px) — Image Studio
  - `apollo` (720px) — Apollo
  - `full` (calc(100% - 192px)) — Project Window

### Sheet animation — HANDOFF NOTE

The slide-in animation in the prototype is a **placeholder**. The intended production behavior:

> The panel should appear to **grow OUT of the sidebar button** that opened it, using the button's bounding rect (`getBoundingClientRect()`) as the transform origin.

Recommended implementation:
- **View Transitions API** (`document.startViewTransition`) with a shared `view-transition-name` between the sidebar button and the opening panel, OR
- **Framer Motion** `layoutId` on the panel container, with the source-button position captured as the initial layout.

The current `transform: translateX(...)` slide is fine as a fallback if the dev environment can't reasonably support layout animations.

---

## Panel content (mocked)

All seven panels are visually high-fi mockups of the real Orbit surfaces. They should be re-implemented in the codebase using the existing Orbit components — these mockups are not the source of truth for production behavior; they're a faithful visual reference. The actual interactive components already exist (or will) in the Orbit app proper; the marketing site just needs to render snapshots of them.

### 1. Project window (`data-size="full"`)

Full Orbit app shell. Internal layout:
- 34px titlebar with traffic lights + three project tabs (orbit.app active, Pipeline, Apollo)
- 156px inner left nav listing all surfaces: Status (active default), Completions, Queue, Servers, Apollo, Roadmap, CLI, Files, Git, Preview, Docs, Code Graph, Mobile Builds
- Content area renders the active surface

**Status pane (default active)**: progress ring (62%) + project state pills (Active/Shipped/Paused) + Adjust slider + Run/Pause buttons on the left; 6-tile stat grid on the right (Shipped · week, Queued, Servers up, Branch, Last Ship, Auto-execute); Recent Ships + Live Servers as a 2-col below; Accent color picker + Claude URL row at the bottom.

**Completions pane**: 6-tile stat strip + recent ship rows.

**Queue pane**: 2 awaiting-approval cards (one risky with Sandbox routing).

**Servers pane**: active server list + recent deploys.

Inner tab clicks should swap content via JS (`data-pw-tab` attribute on tab buttons targeting `data-pw-pane` content blocks).

### 2. Apollo (`data-size="apollo"`)

Apollo chat interface as in the real product.
- Chrome bar: rocket icon + "Apollo orbit" + Export / Hand off buttons.
- Status row: idle pill (muted), 9 projects pill (green), last active · 3m ago (green).
- Context indicator: "✦ Orbit Apollo AI — context loaded (global)"
- 3-col layout:
  - Conv rail (180px): New chat / search / Conversations list with one active item.
  - Thread (1fr): one user message (cream bubble, right-aligned) + one Apollo response (green-bordered bubble, left-aligned) with structured headings, code spans, and an "ARTIFACT" tag. Quick-reply pill at bottom ("yes proceed").
  - Setup Checklist rail (220px): "4 of 6" header + 6 checks. Done items: green filled circle + strikethrough. Pending items: empty circle + amber "Ask Apollo →" button.
- Composer: "Ask Apollo…" input + mic button + CONTINUOUS pill + amber send button.
- Footer: gemini-3.1-flash-lite model badge + Memory / Preferences links on the right.

### 3. Memtrace (`data-size="compact"`)

- Status card: red offline dot, "tellsafe · master" pill, 2×2 stat grid (nodes, edges, last indexed, memory), "Saved this session $110.04 · 1,613 queries" footer.
- Controls card: Start button, Enable Memtrace checkbox (checked, with green-filled circle), Workspace dropdown.
- Quick actions card: Reindex / Clean episodes / Clean stale buttons + Restart daemon (filled amber).
- Diagnostics card: 6 rows of key/value (PID, Version, Endpoint, Index size, Last poll, Last result) — last two in red ("error: timeout").
- Daemon output card: dark `<pre>` with colored log lines (ts dim, ok green, info amber, err red).

### 4. Vault (`data-size="medium"`)

- Big "Vault" heading + sub copy with "How does my vault stay safe?" link.
- Secrets / Backups tab row.
- Search input + Add button.
- Scope filter pills: All scopes 61 (active), Global 53, BLC 3, DanceOS 1, Orbit 3, Tellsafe 1.
- "● Global · 53 KEYS" section header.
- Secret cards: name (mono), scope tag, masked dots, "ADDED · USED" foot row, visibility / copy / edit / delete icon buttons.

### 5. Image Studio (`data-size="wide"`)

- Mode tabs: Image Mode (active), Video Mode, Icon Gen, World.
- Prompt input block: "Describe your creative vision…" + tool row.
- Provider chip: "✦ Balanced — FLUX Dev (~$0.03/img) ★ Recommended"
- Variations 1/2/3/**4** + Style dropdown.
- Aspect ratio segmented control: Square 1:1 / **Landscape 16:9** / Portrait 9:16.
- Preview / Generate buttons.
- Latest generation card with 16:9 placeholder + mono metadata.

### 6. Sandbox (`data-size="medium"`)

- Server Sandbox card (green-bordered): pulsing green dot + "Server Sandbox" + "healthy" pill, port + PID meta, branch chip, Promote to Live / Discard / Stop buttons.
- Sandbox Pipeline card (blue left-border): "Loading sandbox pipeline…" placeholder + Refresh / Queue / View log buttons.
- Active Sessions: empty state ("No active sandbox sessions for this project.")

### 7. Mobile Setup (`data-size="compact"`)

- Upload Token section: green "Token active" indicator + token chip with Copy / Regenerate buttons.
- Scan to Connect: faux-QR code (CSS-only, gradient + position-eye corners) + URL caption + Copy URL button.
- Install as App: iOS / Android two-row table.
- Upload Photos: iOS / Android two-row table.
- iOS Shortcut section: explainer + Download Shortcut button + 1/2 step list.

---

## Interactions & behavior

- **Smooth-scroll** on sidebar Mission anchors (#about, #features, etc.) with -60px offset to clear the breadcrumb.
- **Active state** on Mission nav follows scroll position; breadcrumb page label + mono meta updates in lockstep.
- **Sheet open**: click any `[data-sheet]` button. Cloned template content from `<template id="panel-<key>">` injected into `.sheet-body`. `.sheet.open` and `.sheet-overlay.open` classes toggled.
- **Sheet close**: backdrop click, Escape key, or × button. 320ms transition.
- **Inside Project Window panel**: clicking `[data-pw-tab]` buttons toggles `.active` on both the tab and the corresponding `.pw-tabpane`.
- **Live pulses**: any element with a green dot uses `@keyframes pulse` (1.6s ease-in-out infinite, opacity 1↔0.4).

---

## Design tokens

Lifted from the Orbit design system at `orbit-design/_system/tokens.js`. The marketing site uses **exactly** the same palette and type scale as the app, with a slightly bolder primary amber treatment.

### Colors

| Token | Hex | Use |
|---|---|---|
| `--bg` | `#F5F0E8` | Page bg, panel bg (matches app) |
| `--bg-deep` | `#EFE6CF` | Title-tab gradient base |
| `--bg-raised` | `#EDE5D2` | Chrome (titlebar, sidebar, breadcrumb backdrop) |
| `--surface` | `#FFFFFF` | Cards, inputs |
| `--surface-hi` | `#FBF6EA` | Hover |
| `--surface-lo` | `#F0E9D8` | Pressed |
| `--border` | `#E2D7BD` | Hairlines |
| `--border-hi` | `#C9BB9D` | Emphasized borders |
| `--text-hi` | `#2A2117` | Titles |
| `--text` | `#4A3F30` | Body |
| `--muted` | `#8A7E66` | Labels |
| `--dim` | `#B5A788` | Captions |
| **`--amber`** | **`#7B4F1E`** | Primary accent — CTAs, active sidebar, AWAIT pulse |
| `--amber-hi` | `#9C6428` | Hover |
| `--amber-dim` | `rgba(123,79,30,0.10)` | Tinted CTAs |
| `--amber-soft` | `rgba(123,79,30,0.05)` | Softer tint |
| `--amber-line` | `rgba(123,79,30,0.25)` | Tinted borders |
| `--amber-deep` | `#5A3914` | Darker hover |
| `--green` | `#3A8758` | Success, shipped, runtime |
| `--green-dim` | `rgba(58,135,88,0.12)` | Tinted |
| `--blue` | `#2E5DA8` | Info, models, Orbit project color |
| `--blue-dim` | `rgba(46,93,168,0.10)` | Tinted |
| `--red` | `#B23A3A` | Danger, errors |
| `--red-dim` | `rgba(178,58,58,0.10)` | Tinted |
| `--yellow` | `#B58A2E` | Warnings, mid-priority |
| `--yellow-dim` | `rgba(181,138,46,0.12)` | Tinted |
| `--purple` | `#7C4A8E` | **AI-derived signal (always purple)** |
| `--purple-dim` | `rgba(124,74,142,0.10)` | Tinted |
| `--orange` | `#A65A2C` | Infra category, supporting projects |
| `--orange-dim` | `rgba(166,90,44,0.10)` | Tinted |
| `--discord` | `#5865F2` | Discord brand mark — reserved |
| `--ink` | `#1A1611` | Dark accent (final CTA, code term blocks) |

### Type

- **Sans**: `'Geist', ui-sans-serif, system-ui, sans-serif` — 400/500/600/700
- **Mono**: `'Geist Mono', ui-monospace, 'JetBrains Mono', monospace` — 400/500/600

Type rhythm in the marketing page:
- Hero h1: 56px / 700 / -1.6px / 1.02 line-height
- Section h2: 32px / 700 / -0.6px / 1.1 line-height
- Spotlight h3: 17px / 700 / -0.3px
- Card title: 14.5px / 600
- Body: 14.5px–15px / 1.55–1.6 line-height
- Eyebrow: 11px / 700 / 1.4px tracked / uppercase
- Mono caption: 10.5–11px / 0.3–0.4px tracked

### Shape & shadow

- Radii: 4 (chips) · 6–8 (inputs/buttons) · 8–10 (cards) · 12–14 (modals, window) · 999 (pills)
- Card shadow: `0 1px 0 rgba(255,255,255,0.6), 0 4–12px rgba(60,40,15,0.06–0.10), 0 0 0 1px rgba(60,40,15,0.04)`
- Window shadow: `0 1px 0 rgba(255,255,255,0.6), 0 24px 60px rgba(40,25,8,0.18), 0 0 0 1px rgba(40,25,8,0.08)`
- Primary button glow: `0 8px 24px rgba(123,79,30,0.28), inset 0 1px 0 rgba(255,255,255,0.12)`

### Motion

All transitions on `cubic-bezier(.4,0,.2,1)` or `cubic-bezier(.2,.7,.3,1)`:
- 120ms snap (button hover)
- 140ms quick (color)
- 180ms swift (state)
- 280ms slow (sheet slide)
- 1.6s ease-in-out infinite (pulse)

### Iconography

[Material Symbols Rounded](https://fonts.google.com/icons?selected=Material+Symbols+Rounded). Variable axes: weight 450, optical-size 24, fill 0 default. **Never** use emoji or inline SVG for icons except for the Discord brand mark, which is reserved for Discord-only UI.

---

## Copy

All copy used in the design (in display order):

- **H1**: "Orbit is the office your agents **go to work** at."
- **Lede**: "Everyone else is building better workers. Nobody is building the **workplace**. Orbit gives Claude Code, Codex, and Gemini desks of their own, a job board to pull from, an approval gate on the way out, and a permanent record of what actually shipped — **verified against git**, not taken on the agent’s word."
- **Hero stats**: "20 features in alpha · 143 on the waitlist · 47 / 100 alpha seats · macOS · Linux"
- **The shop floor intro** (section `#office`, between hero and features): "A good office doesn't do the **employees' work**." / "The harnesses own the intelligence, and they're getting better every month — parallel agents, subagent swarms, longer context. Let them. What none of them owns is the thing that sits above any one session and any one vendor: the durable queue, the gate, the receipts. Orbit isn't trying to be a smarter agent. It's the building they clock into." Followed by a six-row `more-grid`: The employees / The desks / The job board / The work order / The inspection / The record. Closing line: "Which means every improvement in agent capability makes Orbit *more* useful, not less. Better employees are good news for the workplace."
- **Features intro**: "Everything the office **runs on**." / "Not the intelligence — the infrastructure around it. Prompts, desks, deploys, secrets, sandboxes, mobile, design assets, and the ledger that keeps every one of them honest. Here are the ten doing the heavy lifting."
- **+ 10 more intro**: "And ten more things, **quietly doing work**." / "A supporting cast of things we built because we needed them."
- **From the field intro**: "What the cohort is saying." (subhead noting these are placeholder quotes)
- **Roadmap H2**: "The road to **1.0**."
- **Roadmap subhead**: "Alpha runs today. Beta opens the waitlist. 1.0 ships when we'd hand it to a friend without caveats."
- **Final CTA H2**: "Skip the **line**."
- **Final CTA copy**: "Alpha is closed — 47 of 100 operators handpicked from the waitlist. Drop your email to join. Invite friends to jump 10 spots per referral. Top of queue gets pulled into alpha as seats open."

All feature names, footer language, sidebar nav labels, panel titles, and inner-panel copy can be lifted verbatim from `source/mission-console.html`.

---

## Assets

- `source/assets/orbit-icon-512.png` — full rocket lockup with amber ring. Used in the sidebar identity row + page top-bar brand.
- `source/assets/orbit-rocket-white.png` — white rocket on transparent. Use on dark backgrounds (alternate hero treatments, social cards). Not currently used in the page; included for completeness.

The full brand pack — including the green-rocket-on-transparent PNG and the icon SVG when needed — lives in the Orbit design system repo at `_system/brand/`.

---

## Phase evolution

The site is structured so the same page can serve all three phases by toggling state. When moving phases:

**Alpha → Beta transition** (Q3):
- Phase tracker: amber-active now on β; α becomes muted; Ω stays purple.
- Hero eyebrow: change "47 / 100 SEATS · INVITE-ONLY" to "BETA · WAITLIST OPEN"
- CTA copy: swap waitlist mechanics for "Download for macOS / Linux"
- Roadmap timeline: "YOU ARE HERE" pill moves to the Beta row
- Right rail / sidebar quotes: refresh with real beta-user content

**Beta → 1.0** (Q4):
- Phase tracker: amber-active on Ω
- Hero: switch to "Download for macOS / Linux / Windows"
- Add Pricing section (which is intentionally absent in alpha)
- Roadmap section can become a Changelog feed

---

## Files in this bundle

```
design_handoff_orbit_website/
├── README.md                              ← you are here
└── source/
    ├── mission-console.html               ← the canonical design (open in any browser)
    └── assets/
        ├── orbit-icon-512.png             ← rocket app icon
        └── orbit-rocket-white.png         ← white rocket alt
```

To preview the design as-is: open `source/mission-console.html` in a browser. Everything is self-contained.

---

## Open questions for product

These are worth confirming before/during implementation:

1. **Real Discord/cohort quotes** — the two quote cards are placeholders. Need real quotes pulled from the alpha Discord (or wherever feedback lives) before going live.
2. **Form backend** — the waitlist email form, queue position lookup, and referral link generation aren't wired. Decide on the backend (ConvertKit? own service? Resend?) and the referral mechanic's actual math (+10 spots per invite is illustrative).
3. **Phase-state toggle** — should phase be controlled by ENV / build flag / CMS field? Recommend a single source of truth so the phase tracker, hero copy, and roadmap pill all update together.
4. **Sheet animation** — see HANDOFF NOTE above. Decide on View Transitions vs Framer Motion before implementing.
5. **Real screenshots inside panels** — the Memtrace, Vault, Image Studio, Sandbox, and Mobile Setup panels are styled mocks based on the Orbit app screenshots. Could optionally swap to real PNG screenshots, but the styled-component versions stay zoom-clean and theme-aware. Recommend keeping them as components.
6. **SEO & meta** — OG image, structured data, social cards. Not designed; needs a separate pass once copy is locked.
7. **Pricing page** — intentionally absent from alpha. Will need to land at beta launch.
