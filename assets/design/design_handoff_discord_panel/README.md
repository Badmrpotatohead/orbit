# Handoff: Orbit Discord Plugin Panel

## Overview

Orbit is a desktop Electron app — "the solo developer's mission control" — running a warm cream + dark-amber aesthetic. The **Discord plugin panel** is a 360px-wide right-rail panel (same docking behaviour as Captures and File Browser) that lets users:

1. Monitor specific Discord channels for mentions of their projects
2. Read a unified digest of flagged messages
3. Configure which Orbit events post to Discord
4. Manage the bot connection (token, webhook, watch rules)

It is a first-class feature inside the existing app shell — **not Discord-branded**. Discord's blurple (`#5865F2`) is reserved for Discord-specific glyphs only (the `#` channel sigil, the brand mark, the webhook URL). Everything else uses Orbit's amber.

---

## About the Design Files

The files in this bundle are **design references created in HTML/React** — prototypes showing intended look and behaviour, **not production code to copy directly**.

The task is to **recreate these designs inside Orbit's existing Electron + React codebase**, using the patterns, components, and tokens already established there (the right-rail panel chrome, the dashed-section labels, the toggle component, the existing icon system, etc.). The HTML in this bundle is a fidelity reference — match the *output*, not the implementation.

If your codebase already has primitives for things this panel uses (Toggle, Field, StatusPill, etc.), use them rather than rebuilding from the JSX. Where this panel introduces new primitives (the channel row, the digest row, the watch-rule line), promote them into your existing components folder.

---

## Fidelity

**High-fidelity.** Pixel-precise mockups with final colours, typography, spacing, and interactions. The developer should recreate the UI pixel-perfectly using the codebase's existing libraries and patterns. All four tabs plus hover, empty, and disconnected states are specified.

---

## Files in This Bundle

| File | Purpose |
|---|---|
| `Orbit Discord Panel.html` | Top-level canvas — lays out all 4 tabs + state variants + in-context views in a pannable design canvas |
| `discord-panel.jsx` | The actual panel implementation: `<DiscordPanel>` plus all sub-components (header, tab strip, each tab body, channel row, digest row, toggle, field, footer) |
| `design-canvas.jsx` | Presentation-only scaffold (pan/zoom canvas for the design review). **Not part of the feature** — discard during implementation |

Open `Orbit Discord Panel.html` in a browser to see every state side-by-side.

---

## Design Tokens

These tokens are defined in `discord-panel.jsx` (object `T`) and should be mapped to your existing token system. If Orbit has a tokens module already, use those names — these hex values are the canonical truth.

### Colors

| Token | Hex | Purpose |
|---|---|---|
| `bg` | `#F5F0E8` | Panel background (cream) |
| `bgRaised` | `#EDE5D2` | Header / footer chrome |
| `surface` | `#FFFFFF` | Card & input surfaces |
| `surfaceHi` | `#FBF6EA` | Hovered card surface |
| `border` | `#E2D7BD` | Hairline borders |
| `borderHi` | `#C9BB9D` | Stronger separators / dashed empty-state |
| `textHi` | `#2A2117` | Primary text (titles, channel names) |
| `text` | `#52483A` | Body text |
| `textMuted` | `#8A7E66` | Secondary / labels |
| `textDim` | `#B5A788` | Placeholders & captions |
| `amber` | `#7B4F1E` | Primary accent — active tab underline, primary CTA, toggle "on" |
| `amberHi` | `#9C6428` | Hover state of amber |
| `amberDim` | `rgba(123,79,30,0.10)` | Filter pill bg, badge bg, status accent |
| `blurple` | `#5865F2` | **Discord-only** — `#` sigil, brand mark, webhook URL |
| `blurpleDim` | `rgba(88,101,242,0.10)` | Brand mark frame |
| `red` | `#B23A3A` | High-priority digest, errors, disconnected |
| `redDim` | `rgba(178,58,58,0.10)` | Red pill backgrounds |
| `green` | `#3A8758` | Connected, low-priority, success |
| `greenDim` | `rgba(58,135,88,0.13)` | Green pill backgrounds |
| `yellow` | `#B58A2E` | Mid-priority digest, warnings |
| `yellowDim` | `rgba(181,138,46,0.14)` | Yellow pill backgrounds |
| `trackOff` | `#D6C9AE` | Toggle track when off |

### Typography

- **Sans:** Geist — `400 / 500 / 600 / 700`
- **Mono:** Geist Mono — `400 / 500` (timestamps, IDs, channel/handle names in chrome)

Type scale used in panel:

| Role | Size | Weight | Family |
|---|---|---|---|
| Tab label | 11.5px | 500 / 600 active | sans |
| Panel title ("Discord") | 13px | 600 | sans |
| Card title (channel name, event label) | 12.5px | 600 | sans |
| Status pill ("Connected") | 12px | 600 | sans |
| Body text (digest message) | 11.5px | 400 | sans |
| Card meta (guild · polled time) | 10.5–11px | 500 | mono for timing, sans for labels |
| Section label | 10px | 600 / uppercase / letter-spacing 0.9px | sans |
| Plugin version / footnotes | 10.5px | 500 | mono |

### Spacing

- Panel padding: **14px** horizontal
- Card internal padding: **10–12px**
- Vertical gap between cards: **7px**
- Vertical gap between sections: **14–18px**
- Section label → first card: **8–10px**

### Border Radii

| Radius | Used on |
|---|---|
| 3px | Channel badge pills in digest |
| 4–5px | Small icon-buttons, tab capsule badges |
| 6–7px | Inputs, buttons, action chips |
| 8px | Cards, status pill, notification rows |
| 999px (full) | Filter pills, status dots, toggle |

### Shadows

- Card surface: none — just a `1px solid ${border}` line
- Buttons (filled amber): `inset 0 1px 0 rgba(255,255,255,0.12), 0 1px 2px rgba(0,0,0,0.08)`
- Toggle thumb: `0 1px 2px rgba(0,0,0,0.18)`
- Input fields: `inset 0 1px 0 rgba(0,0,0,0.02)` (subtle inset)

### Icons

[Material Symbols Rounded](https://fonts.google.com/icons?selected=Material+Symbols+Rounded), variable axes. Weight 400, optical-size 24, fill 0 default.

| Use | Icon name |
|---|---|
| Tab close / row remove | `close` |
| Panel options | `more_horiz` |
| Pop-out | `open_in_new` |
| Refresh polling | `refresh`, `sync` |
| Add row / channel | `add`, `add_circle` |
| Settings cog | `settings` |
| Prompt failed | `error` |
| Sandbox promoted | `rocket_launch` |
| Prompt completed | `task_alt` |
| Audit threshold | `package` |
| Bot token field | `key` |
| Webhook field | `link` |
| Token reveal toggle | `visibility_off` |
| Copy | `content_copy` |
| Watch rule trigger | `bolt` |
| Watch rule → channel | `arrow_forward` |
| Watch rule edit | `edit` |
| Notification active | `notifications_active` |
| Send test | `send` |
| Mark seen all | `done_all` |
| Status checkmark | `check_circle` |

Discord brand mark is a custom inline SVG (not an icon font glyph) — copy the `<DiscordMark>` component verbatim from `discord-panel.jsx`.

---

## Panel Shell (shared across all 4 tabs)

```
┌─────────────────────────────────────┐
│  [DC] Discord  plugin     ⤴  ⋯  ✕  │ ← header (background: bgRaised)
├─────────────────────────────────────┤
│  Monitor 4  Digest 12  Notify  ⚙   │ ← tab strip, amber underline on active
├─────────────────────────────────────┤
│                                     │
│        ACTIVE TAB BODY              │ ← bg: bg (cream)
│                                     │
├─────────────────────────────────────┤
│  ● ⟳ next poll in 38s         ⚙    │ ← footer (background: bgRaised)
└─────────────────────────────────────┘
```

- **Width:** 360px (fixed)
- **Height:** flexes to the right-rail container; mocks use 820px for review
- **Border:** 1px solid `border` on left & right edges (no top/bottom — those abut the rail's own chrome)
- A subtle radial-gradient warm glow sits behind the header: `radial-gradient(ellipse at top, rgba(123,79,30,0.05), transparent 60%)` — purely decorative, can be omitted

### Header

- 22×22 rounded square holding the Discord brand mark at 12px, on `blurpleDim` fill with 1px `rgba(88,101,242,0.25)` border
- Title "Discord" (13px, weight 600, `textHi`) + " plugin" (11px, mono, `textDim`)
- Three icon-buttons right-aligned: `open_in_new`, `more_horiz`, `close` (24×24 hit, 14–16px glyph, `textMuted` color, transparent bg)

### Tab Strip

Four equal-width tabs in a flex row. Each tab:
- Label centered, 11.5px, `textMuted` inactive / `textHi` active
- Optional count badge to the right of the label — see below
- 2px amber underline (radius 2px) extends `-1px` below the row when active, inset 6px from each edge of the tab cell

**Count badge** (only on Monitor and Digest):
- Active tab: amber capsule — bg `amberDim`, text `amber`, weight 600, mono, 9.5px, padding `1px 5px`, radius 4px, no border
- Inactive tab: outlined chip — bg transparent, text `textDim`, 1px solid `border`

### Footer

A status line: a 6px coloured dot (with subtle box-shadow glow), a 11px material icon, a mono caption (`textMuted`, 10.5px, letter-spacing 0.2px), and a settings icon-button.

Per-tab caption:
| Tab | Icon | Caption | Dot |
|---|---|---|---|
| Monitor | `sync` | next poll in 38s | green |
| Digest | `bolt` | live · 24 events today | amber |
| Notify | `notifications_active` | 4 of 4 hooks active | green |
| Settings | `check_circle` | all systems nominal | green |

---

## Tab 1 — Monitor

Primary tab. Lists the Discord channels Orbit is polling.

### Default state (with channels)

1. **Section header row** — `SectionLabel` "monitored channels · {count}" on the left + a text-button "↻ poll all" on the right (mono caption, 10.5px, `textMuted`).
2. **Channel cards** (one per row, gap 7px):
   - White card on cream, 10px×12px padding, 1px `border`, radius 8px
   - **Top row:** Discord brand mark (11px) → `#{channel}` (12.5px, weight 600, `textHi`, with the `#` in blurple) → `·` → guild name (`textMuted`, 11px) → spacer → Toggle (small)
   - **Bottom row** (inset 19px to line up with the channel name): status dot (5px, color depends on poll state) → "polled {time} ago" (10.5px mono, `textMuted`) → `·` → activity hint (10.5px, `textDim`, e.g. "3 new", "quiet", "paused") → spacer → small × button (`textDim`)
3. **Add channel block** at bottom, separated by a `1px ${border}` divider, 12px top/bottom padding:
   - Label: small + icon (`amber`) + "ADD CHANNEL" (10.5px, weight 600, uppercase, `textMuted`)
   - Input row: white-bg field with `#` (blurple, mono 12px) + placeholder "channel-name" (mono 11.5px, `textDim`), then the amber **Add** button (white text, weight 600, radius 7px)

### Empty state

Center-aligned column inside the body, ~40px padding:
- 56×56 dashed square (`borderHi` dashed border, `surface` fill, radius 14px) holding the Discord brand mark at 22px in `textDim`
- A small 20×20 round amber "+" badge offset `-4px, -4px` bottom-right (overlapping the square)
- Heading "No channels monitored" (13px, weight 600, `textHi`)
- Subtitle "Add a Discord channel below to start surfacing mentions in your Orbit digest." (`textMuted`, 11.5px, line-height 1.5, max-width 240px)
- The Add-channel block is still rendered at the bottom.

### Row hover

`surface` → `surfaceHi` on the card bg, `border` → `borderHi` on the card border. 120ms ease.

---

## Tab 2 — Digest

The intelligence feed — flagged messages from all monitored channels.

1. **Filter pill row** + action button:
   - 3 pills: **All {n}**, **Unseen {n}**, **High {n}**
     - Active: `amberDim` bg, `amberHi` text, 1px `rgba(123,79,30,0.30)` border, weight 600
     - Inactive: transparent bg, `textMuted` text, 1px `border`
     - 3px×10px padding, 11px text, radius 999, count in mono 10px after the label
   - Right-aligned text-button "✓ mark seen" (`done_all` icon + mono caption)
2. **Message rows** (vertical stack, gap 1px):
   - Padding `9px 10px 9px 12px`
   - **Unseen rows:** `surface` (white) bg, 2px left-border in the priority colour, radius 6px
   - **Seen rows:** transparent bg, 2px transparent left-border
   - **Top row:** priority dot (6px, glows softly when high-priority + unseen) → `#channel` pill (mono 10.5px, white bg + 1px border, blurple `#`) → `@author` (11.5px, weight 600, `textHi`) → spacer → timestamp (mono 10.5px, `textDim`)
   - **Body:** message preview (11.5px, line-height 1.45, `text` if unseen else `textMuted`, padding-left 12px to align with the dot)

   Priority colour map:
   - `high` → red
   - `mid` → yellow
   - `low` → green
3. **"EARLIER · N SEEN" divider** between unseen and seen — 1px `border` line + 10px mono caption (`textDim`, letter-spacing 0.5).

### Empty state — "All caught up"
- Filter pills show 0 counts.
- Body shows a 48×48 `surface` square with `check_circle` icon in green, heading "All caught up", subtitle "No new flagged messages across the 4 channels you monitor."

### Row hover
Background → `surfaceHi`, 120ms ease.

---

## Tab 3 — Notifications

Event-trigger configuration. Decides which Orbit events post to Discord.

1. **Section** "EVENT TRIGGERS" → four `NotifyRow`s (stacked, gap 7px):
   - 28×28 tinted icon tile on the left (icon color + 12% bg) — material symbol at 15px
   - Title (12.5px, weight 600) + description (11px, `textMuted`, line-height 1.45) in the middle
   - Toggle on the right (small)

   The four rows shipped:
   | Icon | Label | Description | Default |
   |---|---|---|---|
   | `error` (red) | Prompt failed | Post to Discord when an agent prompt exits with an error or timeout. | ON |
   | `rocket_launch` (green) | Sandbox promoted | Notify when a sandbox session is promoted to a real branch. | ON |
   | `task_alt` (amber) | Prompt completed | Every successful prompt run. (Noisy — off by default.) | OFF |
   | `package` (yellow) | Audit threshold hit | When unaudited prompts exceeds 10 in a single project. | ON |

2. **Section** "DESTINATION" — two `<Field>`s:
   - "post to channel" → `#orbit-alerts` (blurple `#`)
   - "mention on high priority" → `@solodev` (amber `@`)
3. **Action row** at bottom (separated by a 1px top divider):
   - Secondary outlined "Send test" button (transparent bg, 1px `borderHi`, `text` color, `send` icon)
   - Primary filled amber "Save" button (white text)

---

## Tab 4 — Settings

Connection + credentials + watch rules.

1. **Status pill** at top — full-width tinted card:
   - Connected (default): `greenDim` bg, 1px `rgba(58,135,88,0.30)` border, 8px glowing green dot, title "Connected" + subtitle "OrbitBot#4421 · 2 guilds · 4 channels" (mono 10.5px, `textMuted`), right-aligned "↻ reauth" text-button in green
   - Disconnected variant: `redDim` bg, red dot, title "Not connected", subtitle "configure a bot token to begin", "🔗 connect" text-button in amber
2. **Section** "CREDENTIALS" → two `<Field>`s with mask formatting:
   - "BOT TOKEN" — `key` icon + masked string `MTI0NTY3ODkw•••••••••••••••••••` + `visibility_off` button + `content_copy` button
   - "WEBHOOK URL" — `link` icon + masked URL + `content_copy` button
3. **Section** "WATCH RULES · 3" → a single white card containing 3 `<WatchRule>` rows (1px `border` between rows):
   - ⚡ `prompt.failed` → `#orbit-alerts`
   - ⚡ `sandbox.promoted` → `#releases`
   - ⚡ `audit.threshold` → `#orbit-alerts`
   - Each row: amber `bolt` icon → trigger key (mono, `text`) → small `arrow_forward` (`textDim`) → destination channel (mono, **blurple**) → spacer → small `edit` button
4. **"+ Add rule"** dashed-border button (full width, transparent bg, dashed `borderHi`, `textMuted` text)
5. **Footer row** above the panel footer:
   - Left: "plugin v0.4.2" (mono 10.5px, `textDim`)
   - Right: red text-button **Disconnect** (no bg, 11px, weight 500)

---

## Interactions & Behavior

### Tab switching
Clicking a tab label updates the active tab — `useState` in `<DiscordPanel>`. No animation, just a 120ms color transition on the labels + the underline appearing/disappearing.

### Toggle
Animated 140ms cubic-bezier(.4,.0,.2,1) ease on the thumb position; 120ms ease on the track background. Both states use a white thumb.

### Hover states
- Channel rows / Digest rows: `surface` → `surfaceHi`, border → `borderHi`. 120ms.
- Icon-buttons: no fill change in the mock — feel free to add a subtle `rgba(0,0,0,0.04)` fill on hover.
- Filter pills: inactive pill on hover should bump to a slightly tinted bg.

### Empty states
Renderer should switch to the empty layout when the underlying collection is zero-length. Empty Digest specifically only fires when `unseen + seen === 0`.

### Add channel form (Monitor)
- Input accepts a channel name; "#" is rendered separately as a prefix glyph (don't store it in the value).
- Validate: alphanumeric, dashes, underscores, lowercase. Reject anything else with a `red` inline message.
- On submit (Add button or Enter): append to the channels list, clear the input, show a brief amber flash on the new row.

### Polling indicator
- The status dot next to "polled Xs ago" reflects last poll health:
  - green = ok, within last 5 min
  - yellow = ok but stale (5–15 min)
  - red = last poll errored
  - `textDim` = disabled (`on=false`)
- The footer "next poll in 38s" caption is a live countdown — tick once per second.

### Send test (Notify)
On click → POST a test message via webhook → show inline result. Success: caption "✓ sent" in green for 3s. Failure: caption "× failed — check token" in red.

### Token reveal
Clicking `visibility_off` toggles the masked token to plaintext for 5 seconds, then auto-re-masks.

### Disconnect (Settings)
Confirmation modal before action.

---

## State Management

Suggested shape (adapt to Orbit's existing store):

```ts
interface DiscordPluginState {
  connection: {
    status: 'connected' | 'disconnected' | 'reconnecting';
    botTag: string | null;          // e.g. "OrbitBot#4421"
    guildCount: number;
    botToken: string | null;        // store securely — Vault
    webhookUrl: string | null;
  };
  channels: Array<{
    id: string;
    name: string;                   // without '#'
    guildName: string;
    enabled: boolean;
    lastPolledAt: number;           // ms
    lastPollStatus: 'ok' | 'stale' | 'error';
    activityHint: string;           // "3 new" | "quiet" | "paused" | "2 flagged"
  }>;
  digest: Array<{
    id: string;
    channelName: string;
    author: string;
    message: string;
    priority: 'high' | 'mid' | 'low';
    timestamp: number;
    seen: boolean;
  }>;
  filter: 'all' | 'unseen' | 'high';
  notifications: {
    promptFailed: boolean;
    sandboxPromoted: boolean;
    promptCompleted: boolean;
    auditThreshold: boolean;
    channel: string;                // "orbit-alerts"
    mention: string;                // "solodev"
  };
  watchRules: Array<{
    id: string;
    when: string;                   // "prompt.failed"
    where: string;                  // "#orbit-alerts"
  }>;
}
```

---

## Right-Rail Container Contract

The panel sits in Orbit's existing right-rail dock, alongside Captures and File Browser. Implementation notes:

- The dock is responsible for the **resize handle** on the left edge and the **show/hide animation**.
- The panel **does not** draw its own outer shadow or rounded corners — those come from the dock chrome.
- The panel is responsible for everything *inside* the 360×fullHeight rectangle: header, tab strip, body, footer.
- The "✕" in the header maps to the dock's "close panel" action (post-message or callback).

---

## Out of Scope

Things the design *does not* specify (developer's call, or follow-up design pass):

- Channel-row drag-reorder
- Search / filter on the Monitor list (assumes < 20 channels)
- Pagination on the Digest list (assumes virtual scroll handles overflow)
- OAuth flow / bot-invite UX for first-run connect
- Per-event-trigger channel overrides (current design routes everything to a single destination channel)

---

## Open Questions for the Implementer

1. **Vault integration:** the bot token should live in Orbit's Vault. Confirm the field reads/writes via the existing Vault API.
2. **Webhook vs Bot:** the design shows both a bot token *and* a webhook URL. Confirm both are required (bot for reading channels, webhook for posting) — and clarify which surfaces error if either is missing.
3. **Polling cadence:** the footer says "next poll in 38s" — confirm the default interval (assumed 60s).
4. **Digest persistence:** are flagged messages stored locally or re-fetched from Discord each session?
