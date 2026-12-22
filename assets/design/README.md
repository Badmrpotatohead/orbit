# Handoff: Orbit Sidebar

## Overview
Left navigation panel for **Orbit**, an AI development orchestration desktop app (Electron). The sidebar is the user's permanent home for switching between projects, monitoring per-project status (git / agent / deploy), accessing global tools, and controlling the local server. It is the visual anchor of "Mission Control" — every workflow in the app starts here.

## About the Design Files
The files in this bundle are **design references created in HTML** — a prototype showing the intended look, layout, and behavior. They are **not** production code to lift directly. Your job is to recreate this design inside the target codebase (Electron + whichever framework you're already using — React / Vue / Svelte / Solid). Match the design pixel-for-pixel, but build it with the components, theming system, and state management already in place in the app. If the app has no UI primitives yet, React + CSS Modules (or Tailwind) is a reasonable default.

The prototype uses vanilla HTML/CSS/JS with mock data injected by a single inline script. Treat the mock arrays at the bottom of `sidebar.html` as the data contract — your real implementation should accept the same shape from the main process / store.

## Fidelity
**High-fidelity.** Final colors, typography, spacing, border-radii, animations, and interactive states are locked. Recreate pixel-perfectly. The only thing intentionally generic is the iconography — the prototype uses simple inline SVG icons that you should swap for whatever icon library the app already uses (Lucide is the closest match in style and stroke weight).

---

## Layout

### Sidebar shell
- **Width**: `280px` (fixed), collapses to `64px` icon-only mode
- **Height**: `100vh` (the sidebar must lock to viewport height — the inner list scrolls, the footer stays pinned)
- **Background**: `#F5F0E8` (cream)
- **Right border**: `1px solid rgba(60, 40, 20, 0.08)`
- **Shadow**: `0 1px 0 rgba(60,40,20,0.04), 0 12px 32px -16px rgba(60,40,20,0.18)`
- **Transition** (collapse): `width .24s cubic-bezier(.2,.7,.2,1)`

### Vertical structure (top → bottom)
```
┌──────────────────────────────────────┐
│ Header (logo + brand + collapse btn) │  flex: 0 0 auto, padding 14px 14px 10px
├──────────────────────────────────────┤
│ Scroll region                        │  flex: 1 1 auto, overflow-y: auto
│  • PROJECTS label                    │
│  • New Project + Import + pulse dot  │
│  • Active 7 (expanded)               │
│  • Paused 6 (collapsed)              │
│  • Shipped 0 (collapsed)             │
│  • TOOLS label                       │
│  • Tool rows × 8                     │
│  • divider                           │
│  • Global Context + Discord          │
├──────────────────────────────────────┤
│ Footer (server status + controls)    │  flex: 0 0 auto, border-top
├──────────────────────────────────────┤
│ Collapse bar (small chevron)         │  height 22px
└──────────────────────────────────────┘
```

---

## Components

### 1. Header
- **Container**: `display: flex; gap: 10px; padding: 14px 14px 10px;`
- **Logo**: `34×34px` circle
  - Background: `radial-gradient(120% 120% at 30% 25%, #3a5a36 0%, #2a4128 55%, #1f3220 100%)`
  - Inner shadow: `inset 0 0 0 1px rgba(255,255,255,0.06), inset 0 -6px 10px rgba(0,0,0,0.18)`
  - Icon: rocket glyph in cream `#E9D9B6` + gold `#D9B16B`, 20×20 SVG
- **Brand title**: `Orbit` — `17px / 700 / -0.01em / color #2A1F12 / line-height 1.05`
- **Brand subtitle**: `MISSION CONTROL` — `9px / 600 / letter-spacing 0.16em / color #8A7861 / margin-top 3px`
- **Collapse button**: `28×28px`, border-radius `7px`, hover background `#EFE7DA`
  - Icon: panel-left glyph, 16×16 SVG with 1.3 stroke

### 2. "PROJECTS" / "TOOLS" labels (small caps)
- `font-size: 10px; font-weight: 600; letter-spacing: 0.16em; text-transform: uppercase; color: #8A7861; padding: 14px 4px 8px;`

### 3. Action buttons row
- **Container**: `display: flex; gap: 6px; align-items: center;`
- **New Project (primary)**:
  - `height: 30px; padding: 0 12px; border-radius: 999px;`
  - Background: `linear-gradient(180deg, #8a5b25 0%, #6e4318 100%)`
  - Color: `#FBEFD9`
  - Box-shadow: `inset 0 1px 0 rgba(255,255,255,0.18), 0 1px 0 rgba(255,255,255,0.4), 0 2px 6px -2px rgba(123, 79, 30, 0.55)`
  - Font: `12.5px / 600`
  - Flex: `1 1 auto` (grows)
  - Hover: `filter: brightness(1.04)`
- **Import (ghost)**:
  - Same height/radius
  - Border: `1px solid rgba(60,40,20,0.18)`
  - Color: `#4A3826`
  - Flex: `0 0 auto` (shrinks)
  - Hover background: `#EFE7DA`
- **Global activity dot**: `10×10px` circle, blue `#3D7BD3` with `box-shadow: 0 0 0 3px rgba(61,123,211,0.18)` and a continuous radial pulse animation (`1.6s ease-out infinite`)
  - States: blue pulse = agent running globally, grey = idle, red = failed, amber = paused

### 4. Section headers (Active / Paused / Shipped)
- `display: flex; gap: 6px; padding: 10px 4px 6px; cursor: pointer;`
- Font: `12px / 600 / color #4A3826`
- Count: `color: #8A7861; font-weight: 500;`
- Chevron: 12×12 SVG, rotates 90° when section is open (`transition: transform .18s ease`)
- Active is open by default; Paused and Shipped are collapsed by default

### 5. Project row
- **Grid**: `grid-template-columns: 16px 1fr auto; column-gap: 8px;`
- **Padding**: `6px 8px 6px 6px`
- **Border-radius**: `8px`
- **Min-height**: `44px`
- **Row gap**: `4px` between rows
- **Hover background**: `rgba(60,40,20,0.035)`
- **Selected**: background `rgba(123, 79, 30, 0.10)` + `box-shadow: inset 0 0 0 1px rgba(123, 79, 30, 0.18)`
- **Paused state**: `opacity: 0.5` on the row

**Within the row**:
- **Project color dot**: `8×8px` circle, centered in 16px column, `box-shadow: 0 0 0 2px rgba(60,40,20,0.05)`
- **Name**: `13px / 600 / color #2A1F12`, truncates with ellipsis at ~10 chars (`max-width: 96px`)
- **Date** (sub-row): `Started Mar 26, 2026` — `9px / 500 / color #2A1F12 / opacity 0.35`
- **Branch badge**: `master` / `main` — `font-mono / 9px / 600 / color #4A3826 / background rgba(60,40,20,0.07) / height 16px / padding 0 6px / radius 999px`
  - **Spec note**: spec says "only show if non-default branch". The prototype shows it on every row to match the reference screenshot. Pick whichever your team wants; the recommended rule is **show always** since branch is a useful at-a-glance signal.
- **Window-count badge** `+1`: only shown when `windows >= 1` — `color #7B4F1E / background rgba(123,79,30,0.10) / height 16px / padding 0 5px / radius 999px / font-weight 700 / 9px sans-serif`
- **Status dots** (right side, 3 fixed positions): each is a `14×14px` ring with an `8px` inner dot. Ring: `background: rgba(60,40,20,0.06)`. Gap between dots: `4px`.

### Status dot states

| Slot | State | Inner color | Animation |
|---|---|---|---|
| **Git** | `dirty` (uncommitted) | `#E08A2A` amber | — |
| | `clean` | `#c6bba7` grey | — |
| **Agent** | `run` | `#3D7BD3` blue | `agentpulse 1.4s ease-out infinite` (box-shadow scale) |
| | `idle` | `#c6bba7` grey | — |
| **Deploy** | `ok` | `#5BA15A` green | — |
| | `fail` | `#C4523C` red | `agentpulse 1.2s ease-out infinite` |
| | `none` (no deploy) | `#c6bba7` grey | — |

```css
@keyframes agentpulse {
  0%   { box-shadow: 0 0 0 0 currentColor; }
  100% { box-shadow: 0 0 0 5px transparent; }
}
```

### 6. Tools list
- **Row grid**: `grid-template-columns: 22px 1fr auto; column-gap: 10px;`
- **Padding**: `8px 8px`, border-radius `8px`
- **Font**: `13px / 500 / color #4A3826`
- **Hover**: background `rgba(60,40,20,0.04)`, color → `#2A1F12`
- **Icon**: 16×16 SVG, currentColor, 1.3 stroke (Lucide-style)

**Rows in order**:
1. Settings (gear)
2. Audits — with blue count pill `5`: `background #3D7BD3; color white; font-size 10px / 700; height 18px; min-width 22px; padding 0 6px; radius 999px`
3. Sandbox Sessions (hexagon)
4. Image Studio (image)
5. Vault (key)
6. Memtrace (waveform/triangle) — with red dot: `8×8px / background #C4523C / box-shadow 0 0 0 3px rgba(196,82,60,0.18)`
7. Mobile Setup (phone)
8. Credits (coin) — with "Sign In" right-aligned link: `color #7B4F1E / opacity 0.8 / 12px / 600`

### 7. Group divider
- `height: 1px; background: rgba(60,40,20,0.08); margin: 10px 4px 8px;`

### 8. Global Context header
- Same styling as section heads but with a small bar-graph icon (4 vertical lines of varied heights, opacity 0.65)

### 9. Discord row
- `display: grid; grid-template-columns: 22px 1fr; column-gap: 10px; padding: 9px 8px; border-radius: 8px;`
- Background: `rgba(88, 101, 242, 0.10)`
- Color: `#3c4bd0`
- Font: `13px / 600`
- Inset 1px border: `inset 0 0 0 1px rgba(88,101,242,0.10)`
- Icon: Discord glyph (14×18 SVG, currentColor)

### 10. Footer
- **Border-top**: `1px solid rgba(60,40,20,0.08)`
- **Padding**: `8px 12px 10px`
- **Server status row**:
  - 3 indicator dots, `6×6px`, gap `3px`. Green-on (`#5BA15A` + `box-shadow: 0 0 0 2px rgba(91,161,90,0.18)`) for healthy services, grey `#c6bba7` for offline
  - "Server online" label: `12px / 500 / color #4A3826`
  - Version: right-aligned, `font-mono / 10.5px / color #8A7861 / letter-spacing 0.02em` — e.g. `v2.2039.0`
- **Controls row** (Start / Stop / Restart):
  - 3 equal buttons (`flex: 1 1 0`), `height 26px / radius 7px`
  - Border `1px solid rgba(60,40,20,0.18)`, transparent background
  - Font `11.5px / 600 / color #4A3826`
  - Hover background `#EFE7DA`

### 11. Collapse bar (very bottom)
- `height: 22px; border-top: 1px solid rgba(60,40,20,0.08);`
- Centered chevron, color `#8A7861`
- Hover: color → `#4A3826`, background → `#EFE7DA`
- Clicking toggles the same `.collapsed` state as the header collapse button

---

## Interactions & Behavior

| Action | Behavior |
|---|---|
| Click section header (Active / Paused / Shipped) | Toggle `.open` class — body height collapses with `display: none`, chevron rotates 90° |
| Click project row (anywhere except status dots) | Set this row as selected, clear other selections, emit `openProject(id)` to host |
| Right-click project row | Show context menu (rename / pause / ship / archive / delete) — not implemented in prototype |
| Click git dot | Open Apollo chat with `git status` pre-seeded — `event.stopPropagation()` so the row doesn't open |
| Click agent / deploy dot | Open the corresponding panel for that project |
| Click "New Project" | Open new-project wizard |
| Click "Import" | Open file picker for existing repo |
| Click header collapse button | Toggle `.collapsed` on sidebar (width 280 ↔ 64) |
| Click bottom collapse bar | Same as above |
| Click "Sign In" | Open auth flow |
| Click Discord | Open Discord deep-link |
| Click Start / Stop / Restart | Send IPC to main process to control local server |

### Animations
- **Sidebar collapse**: `width .24s cubic-bezier(.2, .7, .2, 1)`
- **Chevron rotation**: `transform .18s ease`
- **Row hover**: `background .12s`
- **Tool hover**: `background .12s, color .12s`
- **Global pulse dot**: 1.6s radial expand loop
- **Agent-running dot**: 1.4s box-shadow ring expand loop
- **Deploy-failed dot**: 1.2s box-shadow ring expand loop

---

## State Management

```ts
type Project = {
  id: string;
  name: string;
  color: string;        // hex
  branch: string;       // 'master' | 'main' | feature branch
  windows: number;      // open window count; show "+N" badge when >= 1
  startedAt: string;    // ISO; format as "MMM D, YYYY"
  status: 'active' | 'paused' | 'shipped';
  git: 'dirty' | 'clean';
  agent: 'run' | 'idle';
  deploy: 'ok' | 'fail' | 'none';
  selected?: boolean;
};

type SidebarState = {
  projects: Project[];
  collapsed: boolean;
  expanded: { active: boolean; paused: boolean; shipped: boolean };
  selectedProjectId: string | null;
  globalAgentActivity: 'idle' | 'running' | 'failed' | 'paused';
  server: { online: boolean; version: string; services: boolean[] };
  audits: { unread: number };       // drives blue "5" badge
  memtraceAlert: boolean;           // drives red dot
  signedIn: boolean;                // hides "Sign In" link when true
};
```

Defaults: `expanded = { active: true, paused: false, shipped: false }`, `collapsed = false`.

---

## Design Tokens

### Colors
```css
--bg:            #F5F0E8;     /* cream sidebar background */
--bg-2:          #EFE7DA;     /* hover / collapsed-row tint */
--line:          rgba(60, 40, 20, 0.08);
--line-2:        rgba(60, 40, 20, 0.05);

--ink:           #2A1F12;     /* primary text */
--ink-2:         #4A3826;     /* secondary text */
--muted:         #8A7861;     /* tertiary / labels */
--muted-2:       #B6A892;     /* very muted (empty-state copy) */

--amber:         #7B4F1E;     /* primary brand amber */
--amber-soft:    rgba(123, 79, 30, 0.10);   /* selected row bg */
--amber-ring:    rgba(123, 79, 30, 0.18);   /* selected row inset border */
--amber-hi:      #C57A2A;

--green-deep:    #2F4A2C;     /* logo green */
--ok:            #5BA15A;     /* healthy / deploy ok */
--warn:          #E08A2A;     /* uncommitted changes */
--bad:           #C4523C;     /* deploy fail / memtrace alert */
--info:          #3D7BD3;     /* agent running / audit badge / Discord-ish */
```

### Typography
- **Font**: `ui-sans-serif, -apple-system, "SF Pro Text", "Segoe UI", Helvetica, Arial, sans-serif`
- **Mono**: `ui-monospace, "SF Mono", "JetBrains Mono", Menlo, monospace` (branch badges, version string)

| Use | Size | Weight | LH | Tracking |
|---|---|---|---|---|
| Brand title (`Orbit`) | 17px | 700 | 1.05 | -0.01em |
| Brand subtitle (`MISSION CONTROL`) | 9px | 600 | — | 0.16em |
| Section label (`PROJECTS`, `TOOLS`) | 10px | 600 | — | 0.16em |
| Section head (`Active 7`) | 12px | 600 | — | — |
| Project name | 13px | 600 | — | -0.005em |
| Date (`Started …`) | 9px | 500 | — | 0.01em |
| Branch / window pill | 9px | 600/700 | — | 0.02em |
| Tool row | 13px | 500 | — | — |
| Footer "Server online" | 12px | 500 | — | — |
| Version | 10.5px | — | — | 0.02em |
| Footer mini-button | 11.5px | 600 | — | — |

### Spacing scale (informal)
`4 / 6 / 8 / 10 / 12 / 14 / 22` — there's no formal scale, the design uses tight pixel values throughout. Container padding is `14px` outer, `8–12px` inner.

### Border radii
- Pill: `999px` (primary/ghost buttons, badges)
- Row: `8px` (project rows, tool rows, Discord row)
- Mini button: `7px` (footer Start/Stop/Restart, collapse icon button)
- Circle: `50%` (logo, dots)

### Shadows
- **Sidebar**: `0 1px 0 rgba(60,40,20,0.04), 0 12px 32px -16px rgba(60,40,20,0.18)`
- **Primary button**: `inset 0 1px 0 rgba(255,255,255,0.18), 0 1px 0 rgba(255,255,255,0.4), 0 2px 6px -2px rgba(123, 79, 30, 0.55)`
- **Logo**: `inset 0 0 0 1px rgba(255,255,255,0.06), inset 0 -6px 10px rgba(0,0,0,0.18), 0 1px 0 rgba(0,0,0,0.04)`
- **Project color dot**: `0 0 0 2px rgba(60,40,20,0.05)` (subtle background ring)
- **Status dot active state**: `box-shadow: 0 0 0 5px transparent` animated from `0px currentColor`

---

## Assets

- All icons in the prototype are inline SVG, drawn to match Lucide's stroke style (`stroke-width: 1.3`, rounded line-caps). **Replace with your app's existing icon set.** The closest Lucide names:
  - Collapse toggle → `panel-left`
  - Plus → `plus`
  - Download → `download`
  - Chevron → `chevron-right`
  - Settings → `settings`
  - Audits → `clipboard-check` or `check-square`
  - Sandbox Sessions → `hexagon`
  - Image Studio → `image`
  - Vault → `key-round`
  - Memtrace → `activity` / custom waveform
  - Mobile Setup → `smartphone`
  - Credits → `circle-dot`
  - Global Context → `audio-waveform` or custom
  - Discord → official Discord glyph (keep brand mark)
- The rocket logo glyph in the prototype is a placeholder. Use the real Orbit brand mark — same dimensions (`20×20` inside a `34×34` green circle).

---

## Files

- `sidebar.html` — full self-contained prototype (HTML + CSS + JS + mock data). Open it in a browser to interact with all states: selection, section toggles, sidebar collapse, status-dot pings.

The mock data structure at the bottom of `sidebar.html` (`active[]` and `paused[]`) is the recommended shape for the props your component should accept.

---

## Implementation notes / gotchas

- **Lock the sidebar to `100vh`** so `.scroll` overflows internally and the footer stays pinned. `min-height` alone is not enough — use `height` on `body` / `.app` / `.sidebar`.
- **Don't trigger row click on status-dot click**: status-dot handlers must call `event.stopPropagation()`.
- **Branch pill rule** is product-team's call: spec says "only if non-default" but the reference screenshot shows it everywhere. Default to showing it always; it's a useful at-a-glance signal.
- **Date format**: `Started MMM D, YYYY` (e.g. `Started Mar 26, 2026`). Use `Intl.DateTimeFormat` to localize if needed.
- **Name truncation** is `text-overflow: ellipsis` at `max-width: 96px`. With shorter names (≤ 10 chars) the badge sits right next to the name; with longer names it wraps after the ellipsis. The full name should appear in the row's `title` attribute (native tooltip) and in any custom tooltip system you have.
- **Collapsed (icon-only) mode** in the prototype only hides text — production should also show centered icons for each tool row and project row (project color dot + small status indicator). The prototype currently shows just the logo and footer in collapsed mode; tighten this up in production.
- **Right-click context menu** is wired only as a `contextmenu` event hook in production — not implemented in the prototype. Use your app's existing menu component.
- **Keyboard navigation**: not in the prototype. Production should support ↑/↓ to move between project rows, Enter to open, and Space/← to toggle sections.
