# Handoff: Glossary v2

## Overview

A modal **glossary** for Orbit covering the AI-coding domain — agents, models, runtimes, concepts, infra. Designed as a learning + reference tool, not just an index. Lives behind a global shortcut (`⌘K → /gloss` or a help-menu item) and stays open over the main app.

Four sections, all inside a single 920×880 modal (with smaller variants for the contributor flow and mobile):

1. **Reading list** — the default view. Category-grouped term cards with one-line teasers, filter pills, alphabet rail, and a `List ↔ Map` view toggle. Click a card → detail view.
2. **Learning atlas** — alternate visualisation, reached via the Map toggle. Free-explore knowledge map by default; four curated "learning paths" walk users through related terms in sequence with a *"Why this matters here"* callout per step.
3. **Contributor flow** — a "Suggest a term" modal users open from the filter bar. Curator (you) reviews submissions weekly. Three states: empty form, filled, submitted.
4. **Mobile** — iOS-framed Index, Detail, and Atlas variants. FAB for Suggest; bottom-sheet for atlas node detail.

## About the Design Files

The files in this bundle are **design references created in HTML/React** — prototypes showing intended look and behaviour, **not production code to copy directly**.

The task is to **recreate these designs in Orbit's existing Electron + React codebase**, reusing existing primitives (Modal, Toggle, FilterPill, etc.) where they exist. Where this design introduces new primitives (TermCard, DigestRow-style PathStep, knowledge-atlas SVG), promote them into your shared components folder.

The full visual language lives at `orbit-design/_system/` (canonical tokens.js + the README at `orbit-design/README.md`). Read that first — it is the binding visual contract across **every** Orbit system.

## Fidelity

**High-fidelity.** Pixel-precise mockups with final colours, typography, spacing, and interactions. All four sections are specified; multiple states (hover, empty, submitted) are included.

---

## Files in This Bundle

| File | Purpose |
|---|---|
| `Glossary.html` | Top-level design-canvas — lays out all 4 sections in artboards |
| `Glossary (standalone).html` | Self-contained offline build for sharing |
| `glossary-data.js` | The data model — categories, terms, learning paths, difficulty lookup |
| `glossary-options.jsx` | Reading-list components (`GlossaryOptionA`, modal shell, filter bar, term cards, alphabet rail, view toggle, suggest button) |
| `glossary-extras.jsx` | Learning atlas, contributor flow, mobile components |
| `design-canvas.jsx` | Presentation-only scaffold. **Discard during implementation.** |
| `ios-frame.jsx` | Mobile device bezel. **Discard during implementation.** |
| `tokens.js` | Canonical Orbit color/type/spacing tokens (read-only reference) |

---

## Data Model

Three JS objects on `window` define everything:

### `GLOSSARY_CATEGORIES` (5 items)

```ts
{
  id:    "agents" | "models" | "runtime" | "concepts" | "infra",
  label: string,        // "AI Agents & Harnesses"
  short: string,        // "Agents"
  color: string,        // hex — used for the row stripe + atlas cluster halo
  soft:  string,        // rgba — 10% tinted background
  icon:  string,        // Material Symbol Rounded name
}
```

### `GLOSSARY_TERMS` (49 items)

```ts
{
  id:      string,        // slug — used as React key, used as edge endpoint
  name:    string,        // "Claude Code"
  cat:     CategoryId,
  teaser:  string,        // ≤140 chars — the 1-line preview
  body:    string,        // 1–3 sentences — "What it is"
  use:     string,        // 1 sentence — "When you'd use it"
  related: string[],      // array of term ids
  deeper?: string,        // optional reference URL
}
```

### `GLOSSARY_PATHS` (4 items)

```ts
{
  id:       string,
  title:    string,        // "Build an agent"
  subtitle: string,
  icon:     string,
  color:    string,
  duration: string,        // "5 min read"
  starter?: boolean,       // shown with a ★ START badge
  steps: [{
    term: string,          // term id
    why:  string,          // 1 sentence — DISTINCT from term.use
  }]
}
```

### `GLOSSARY_DIFFICULTY`

A lookup table; default is `"intermediate"` if not listed:

```ts
{
  foundational: string[],  // term ids
  advanced:     string[],
}
```

Plus `window.getDifficulty(termId): "foundational" | "intermediate" | "advanced"`.

---

## Modal Shell (shared)

All sections sit inside a common modal pattern:

```
┌──────────────────────────────────────────────────┐
│  [←][→]  Search…  ⌘K   [list|map]   ×           │ ← ModalHeader
├──────────────────────────────────────────────────┤
│  [All 47] [Recent 5] [Pinned 3] [▤▤▤] [💡 Suggest]│ ← FilterBar (Reading list)
├──────────────────────────────────────────────────┤
│                                                  │
│              SECTION BODY                        │
│                                                  │
├──────────────────────────────────────────────────┤
│  [↑↓] navigate  [↵] open  [⌘F] favorite          │ ← FooterHint
└──────────────────────────────────────────────────┘
```

**Modal**: 920×880 default, 1120×780 for the atlas (wider), 680×780 for the suggest form, full-screen on mobile. Border-radius 14px, shadow `0 20px 60px rgba(60,40,15,0.30)`, on a `rgba(40,28,12,0.32)` scrim.

**Header**: `bgRaised` background, 14px×18px padding, `1px solid border` divider below.

**Footer hint**: same chrome, list of `<KbdKey>` chips with labels + term/category counts on the right.

---

## Section 1 — Reading List

The default and recommended entry point. Closest to a polished version of your current glossary.

### Index view

1. **Filter bar** above the body:
   - 4 active-state pills: `All 47` (active, amber-tinted), `Recent 5`, `Pinned 3`, `Need review 2`. Each with optional icon.
   - Right side: `[list|map]` segmented control + `💡 Suggest a term` button (amber-tinted).
2. **Term grid**, 2-column, padded `0 32px 14px 18px` (extra right padding for the alphabet rail):
   - **Category header** rows: icon tile + uppercase label + count chip + horizontal rule.
   - **TermCard**: white card, `1px solid border`, radius 9px, 10px×16px padding (left-padded for the 3px-wide colored stripe on the left edge).
     - Stripe: top 8px / bottom 8px / 3px wide, color = `category.color`, radius 2px.
     - Name (13px, weight 600) + optional `★ bookmark` glyph if pinned.
     - One-line teaser (`textMuted`, 11.5px, line-height 1.45, `text-wrap: pretty`, single-line truncated).
     - `↗ north_east` glyph (10px, `textDim`) if the term has a `deeper` URL.
3. **Alphabet rail**: absolutely positioned right edge, vertical list of A–W glyphs. Active letter = `amberDim` bg + `amber` text, weight 700.

### Detail view

Click a card → slides into the detail.

1. **Hero**: 22px×28px padding, gradient bg `linear-gradient(180deg, ${cat.soft} 0%, transparent)`, bottom border.
   - 44×44 rounded white icon tile holding the category icon at 22px.
   - Top row: `CategoryChip` + meta (`term 02/24`) + bookmark + share icon-circle buttons.
   - `<h1>` 28px weight 700 letter-spacing -0.4.
   - Teaser as a lead paragraph (14.5px, line-height 1.5).
2. **Body**: 20px×28px padding, 22px vertical gap between sections.
   - **What it is** — paragraph.
   - **Common operations** — bulleted list with amber 4px dots.
   - **When you'd use it** — paragraph.
   - **Related terms** — clickable chips. Each chip is a `1px solid border` capsule with the related-term's category color as a 6px dot + the name + an `→` glyph. Click → switches to that term's detail.
   - **Going deeper** — full-width white card holding an external link with `open_in_new` glyph and mono URL.
3. **Footer hints**: `←→` prev/next, `↵` open related, `B` back to index.

### List ↔ Map toggle

The toggle in the filter bar is the entry point to **Section 2** (Learning atlas). Same modal — the body swaps, the toggle state flips. URL hash updates to `#map`.

### Suggest CTA

Button in the filter bar opens the **Section 3** modal (smaller, 680×780). Filter bar stays in place behind the scrim.

---

## Section 2 — Learning Atlas

Reached via the Map toggle. Two sub-modes.

### Mode A: Free explore

Default when the user first flips to Map.

1. **Path-picker strip** below the header. Amber-tinted gradient bg.
   - Left: an "eyebrow" — `route` icon + "LEARNING PATHS" label + subtitle "Curated tours through related terms".
   - Right: 4 path cards inline, scrollable if overflow. Each card: 24×24 icon tile + path title + steps/duration line. The first card carries a "★ START" badge in amber.
2. **Map** (left, flex-1):
   - SVG view, 760×540 native viewBox.
   - 6 category clusters as dashed circles with `soft` fill + uppercase label above (or below for bottom clusters): `AGENTS · 23`, `MODELS · 26`, `SOFTWARE CULTURE & JARGON · 20`, etc.
   - Term nodes as 5.5px white circles with the category color outline, label centered below.
   - Selected term: 11px filled circle in the category color, with a halo ring (radius+7, opacity 0.4).
   - Faint generic edges (`rgba(74,63,48,0.08)`) between related terms.
   - Selected term's edges to its related terms drawn in amber (`#7B4F1E`, opacity 0.7, 1.5px).
   - Zoom controls bottom-left (3 stacked icon-buttons in a card).
   - "Random walk · R" hint pill top-right.
3. **Side panel** (right, 320px):
   - Selected term: `CategoryChip` + `DifficultyPill` + bookmark.
   - h2 19px, teaser.
   - **What it is** — paragraph.
   - **Connected · N** — list of related-term rows (color dot + name + arrow).
   - **Pinned at bottom**: a tinted callout — "In a path: Start here" with a "Take the path" amber button. This is the bridge into Mode B.

### Mode B: In a path

Triggered by clicking a path card (or "Take the path" from the side panel).

1. **Path header** replaces the path-picker strip:
   - Path icon tile + "LEARNING PATH" eyebrow + "step 3 of 6 · 5 min read" meta + path title.
   - Right: `[× Exit path]` button.
   - **Stepper** below: numbered circles connected by lines. States:
     - Done: filled amber circle with white checkmark.
     - Active: 22×22 amber-filled, 4px outer halo `rgba(123,79,30,0.12)`, number in white.
     - Upcoming: white-filled, `borderHi` outline, number in `textMuted`.
     - Tiny term-name label under each step (10px, truncated).
     - Connecting lines: amber for done segments, `borderHi` for upcoming.
2. **Map** highlights the path:
   - Non-path nodes dimmed (opacity 0.35).
   - Path nodes filled amber, numbered (white mono number), labels in `textHi` weight 600.
   - Selected node bigger (radius 11), with a halo.
   - Path edges drawn in bold amber (2.5px for active segment, 2px otherwise, opacity follows done state).
3. **Step panel** (right, 340px) replaces the free-explore side panel:
   - Same hero treatment: CategoryChip + DifficultyPill.
   - Big amber 32px **stepIdx + 1** numeral next to a 22px term name.
   - Teaser as a lead paragraph.
   - **Why this matters here** — tinted callout: `amberDim` bg, `amberLine` border, amber `bolt` icon + uppercase label + the `step.why` text in `textHi` weight 500. **This is the key educational element** — distinct from the standalone definition.
   - **Definition** — `term.body` paragraph.
   - **When you'd use it** — `term.use` paragraph.
   - Pinned bottom: a primary `Next: <next term name>` button. On the final step, this becomes `✓ Finish path`.
   - Secondary row: Previous · Full definition.

### Difficulty pills

Small inline pill showing 3 vertical bars + label. Used everywhere a term is featured.

| Level | Label | Color | Bars filled |
|---|---|---|---|
| Foundational | Foundational | `#3A8758` green | 1 |
| Intermediate | Intermediate | `#B58A2E` yellow | 2 |
| Advanced | Advanced | `#B23A3A` red | 3 |

Read via `getDifficulty(termId)`. Default is intermediate.

---

## Section 3 — Contributor Flow

Modal width 680, height 780. Triggered by the "💡 Suggest a term" button in the filter bar.

### Header

- 28×28 amber-tinted rounded square with a `lightbulb` (filled) glyph.
- Title "Suggest a term" + subtitle "Help expand the glossary — curated weekly".
- × close button.

### Layout

Two columns: form on the left (flex-1), reassurance/actions on the right (240px `bgRaised` rail).

### Form fields (left column)

| Field | Type | Required | Notes |
|---|---|---|---|
| Term name | text | yes | "As you'd write it in a heading" |
| Category | chip-select | yes | One of the 5 categories; color-tinted chips |
| One-line definition | textarea (2 rows) | yes | Char counter "84 / 140" |
| Why it matters | textarea (3 rows) | no | "The hook — what makes this worth knowing" |
| Related terms | chip-input | no | Multi-select with token-style chips (color dot + name + ×) |
| Reference URL | text (mono) | no | Validate as URL |

### Right rail

- **What happens next** — 3 numbered rows: `edit` "We review weekly", `how_to_reg` "You'll be credited", `bolt` "Goes live in v2.20×x". Each: 22×22 amber-tinted icon tile + heading + 1-line description.
- **Pinned bottom**: primary `Submit suggestion` button + secondary `Save as draft`.
- Fine print: "Or email glossary@orbit.dev"

### Submitted state

Form replaced with a centered confirmation:
- 72×72 amber-tinted rounded square holding a 36px filled checkmark.
- h2 "Suggestion received — thanks!"
- Subtitle paragraph mentioning the term and review cadence.
- A **receipt card** below: bordered white card 380px wide with a `receipt_long` "RECEIPT" header + submission ID (mono, `#gs-2026-0114`), term, category chip, "Submitted" timestamp.
- Two buttons: `Suggest another` (secondary) + `Back to glossary` (primary).

---

## Section 4 — Mobile

All mobile screens live inside the iOS device frame at 390-ish width. The screens themselves should adapt fluidly; iOS frame is for review only — drop it in implementation.

### Mobile Index

- **Top bar**: × close · `<h1>Glossary` · `hub` icon button (jumps to atlas).
- **Search bar**: full-width white card with magnifier + "Search 47 terms…" placeholder + ⌘K kbd.
- **Filter pills**: horizontal scroll. `All 47` (active amber-tinted), `Pinned`, `Recent`, `Foundational`.
- **Term list**: single-column white cards with the category color stripe on the left edge. 11px×14px padding. Name (14px weight 600) + 1-line teaser + chevron-right glyph.
- **Floating Action Button**: 52×52 amber circle, bottom-right, 100px from bottom (above home indicator). Lightbulb icon. Opens the Suggest modal as a full-screen sheet.

### Mobile Detail

- **Sticky top bar**: `← Glossary` text-button (amber) + bookmark + share icon-buttons.
- **Hero**: 18px padding, `cat.soft` → transparent gradient bg, CategoryChip + DifficultyPill row, h1 28px, teaser.
- **Body sections** — same as desktop (What / Common ops / When / Related / Going deeper).
- **Inline Suggest CTA**: amber-tinted card near the bottom — "Improve this entry · Suggest a fix or a missing related term".
- **Sticky bottom prev/next bar**: blurred translucent `rgba(245,240,232,0.92)` with backdrop-filter, two equal buttons showing prev/next term names.

### Mobile Atlas

- **Top bar**: × close · centered "Atlas · agents · 23 terms" · `view_list` toggle back to index.
- **Cluster pager**: dot pagination with arrow chevrons (left dim, right amber-active). Shows current category and "next" cue.
- **Map area**: single-cluster view, full screen. Selected node gets ring + filled amber treatment.
- **Bottom sheet** (peek state): white sheet with drag handle. Shows CategoryChip + DifficultyPill, term name (h2 22px), teaser, a "Connected to · N" tinted card with related-term chips, and a "Read full definition →" primary button. Drag up to expand to full detail.

---

## Interactions & Behavior

| Action | Behaviour |
|---|---|
| Click TermCard | Detail view fades in (180ms swift). Push to history. |
| Hover TermCard (desktop) | Bg `surface` → `surfaceHi`, border → `borderHi`. 120ms. |
| Click `↗ north_east` in TermCard | Opens `deeper` URL in new tab. Don't navigate to detail. |
| Toggle List ↔ Map | Body content swaps. Hash updates (`#map`). 180ms cross-fade. |
| Click learning path card | Enter path mode at step 0. Hash → `#path:start-here:0`. |
| Click `Exit path` | Exit to free-explore. Restore hash. |
| Stepper: click number | Jump to that step. Map re-highlights. |
| Click related-term chip | Navigate to that term's detail (within same modal). |
| Click `★ START` path | Same as click on card — enter at step 0. |
| Click `Suggest a term` | Open contributor modal (smaller, on top of glossary scrim). |
| Submit form | Validate. Optimistic transition to "submitted" state in <1s. Real submission async. |
| Click category icon in filter bar | (Not yet wired — could filter to that category. Decide.) |
| Letter in alphabet rail | Scroll term grid so that letter section's first card is at the top. |
| ⌘K / `/` | Focus search input. |
| `?` | Open shortcut sheet (small modal). |
| `R` (atlas free-explore only) | Pick a random term, animate the selection to it. |
| ←/→ (in path mode) | Previous / next step. |
| Esc | Close current modal. Path mode → free-explore first. |

### Animations

- Modal enter: scale 0.96 → 1, opacity 0 → 1, 200ms swift, scrim fades.
- Tab/section swap: cross-fade 180ms.
- Toggle thumb: 140ms cubic-bezier(.4,.0,.2,1) — already specified in tokens.
- Stepper step transition: amber ring expands from active to next over 220ms.
- Map node selection: stroke pulse 2× (300ms) then settle.

---

## State Management

Suggested shape (adapt to Orbit's existing store):

```ts
interface GlossaryUIState {
  open: boolean;
  view: 'list' | 'map';
  mode: 'browse' | 'path';            // 'path' only when view === 'map'
  activePathId: string | null;
  pathStepIdx: number;                // 0-indexed
  selectedTermId: string;             // current detail or selected node
  filter: {
    text: string;                     // search query
    bucket: 'all' | 'recent' | 'pinned' | 'review';
    category: CategoryId | null;
  };
  detailOpen: boolean;                // index vs detail (list mode)
  recentTermIds: string[];            // last 5 opened
  pinnedTermIds: string[];
  contributor: {
    open: boolean;
    state: 'empty' | 'editing' | 'submitting' | 'submitted';
    form: { ... };                    // shape mirrors form fields
    submissionId: string | null;      // set after submit
  };
}
```

URL ↔ state: encode `view`, `mode`, `activePathId`, `pathStepIdx`, `selectedTermId`, and `detailOpen` in the URL hash so deep-links work. Format:

- `#term:claude-code` — list mode, detail open
- `#map` — map mode, free explore
- `#map:tool-use` — map mode, free explore, "Tool use" selected
- `#path:build-agent:2` — path mode, "Build an agent" step 3
- `#suggest` — contributor modal open over current state

### Data persistence

- **Pinned terms** — local storage (or user-account synced).
- **Recent terms** — local storage, FIFO max 10.
- **Search history** — local storage, FIFO max 20.
- **Contributor submissions** — POST to your backend; server returns a submission ID. The "Goes live in v2.20×x" copy is hand-curated per release window.

---

## Accessibility

- All buttons have `aria-label` when icon-only.
- Active tab / pill: `aria-current="true"`.
- Toggle: `role="switch"`, `aria-checked`.
- Atlas: nodes get `<title>` SVG children for screen readers. Tab cycles to nodes; Enter selects.
- Stepper: `role="navigation" aria-label="Learning path steps"`.
- All hover states have a keyboard-focus equivalent (`:focus-visible` ring in amber).
- Color is never the only signal — every category-coded item carries a label too.
- Min touch target on mobile: 44×44. (FAB is 52; pills are 30-tall.)

---

## Out of Scope

Decisions left for the developer or a follow-up design pass:

- **Authentication** — who can suggest? Anonymous OK? (Currently the form asks for nothing identifying.)
- **Server format** — submission storage / moderation tooling on your side.
- **Search ranking** — fuzzy vs exact, weighting by `name` > `teaser` > `body`.
- **Atlas force-layout** — current positions are hand-tuned for the 5 categories. If you add a 6th, decide whether to keep hand-tuning or move to a force-directed graph.
- **Multi-author paths** — currently the 4 paths are curated by you. If you want users to author paths, that's a separate design.
- **Dark mode** — Orbit is light. Tokens are structured for a dark variant, but no dark mockups exist here.
- **i18n** — copy is English. Term names + body live in `glossary-data.js`; a translation system would key off `id`.

---

## Open Questions for the Implementer

1. **Suggest backend** — confirm endpoint, format, and the contract for the "live in v2.20×x" copy on the receipt.
2. **Path persistence** — should completing a path be tracked (so users can re-take + see a "completed" badge)? Currently no.
3. **Difficulty curation** — `GLOSSARY_DIFFICULTY` is currently hand-curated by category. If you scale beyond 100 terms, decide whether to crowdsource or keep editorial.
4. **Modal stacking** — when the Suggest modal opens over the Glossary, do we stack scrims, or replace? Current design assumes stacked scrims.
5. **Bookmark sync** — local-only or synced to user account?
