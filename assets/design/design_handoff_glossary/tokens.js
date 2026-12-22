// Orbit Design System · canonical tokens
// ─────────────────────────────────────────
// These are the single source of truth for color, type and spacing across
// every Orbit system. Each system currently inlines a local copy of these
// values; the goal over time is for every component to read from this file
// instead. When you add a new design, START by importing these.
//
// Load with:   <script src="../_system/tokens.js"></script>
// then read:   window.OrbitTokens.color.amber

window.OrbitTokens = {
  // ── Color ──────────────────────────────────────────────────────────────
  color: {
    // Surfaces
    bg:        "#F5F0E8",  // panel/page background — warm cream
    bgRaised:  "#EDE5D2",  // chrome (headers/footers, sidebars)
    surface:   "#FFFFFF",  // cards, inputs
    surfaceHi: "#FBF6EA",  // hover surface
    surfaceLo: "#F0E9D8",  // pressed surface

    // Lines
    border:    "#E2D7BD",  // hairline
    borderHi:  "#C9BB9D",  // emphasized / dashed empty states

    // Text
    textHi:    "#2A2117",  // titles, primary
    text:      "#4A3F30",  // body
    textMuted: "#8A7E66",  // secondary, labels
    textDim:   "#B5A788",  // placeholders, captions

    // Brand · amber (primary accent)
    amber:     "#7B4F1E",  // CTAs, active tab underline, selected fills
    amberHi:   "#9C6428",  // hover
    amberDim:  "rgba(123,79,30,0.10)",
    amberSoft: "rgba(123,79,30,0.05)",
    amberLine: "rgba(123,79,30,0.25)",

    // Semantic & system colors (also used for category coding in Glossary)
    blue:      "#2E5DA8",  // info, links, models category
    green:     "#3A8758",  // success, runtime category, "connected"
    red:       "#B23A3A",  // danger, errors, "disconnected"
    yellow:    "#B58A2E",  // warnings, mid-priority
    purple:    "#7C4A8E",  // concepts category
    orange:    "#A65A2C",  // infra category
    discord:   "#5865F2",  // Discord blurple — DISCORD-ONLY UI
    link:      "#2E5DA8",

    // Track for off-state toggles
    trackOff:  "#D6C9AE",
  },

  // ── Typography ─────────────────────────────────────────────────────────
  font: {
    sans: "'Geist', ui-sans-serif, system-ui, sans-serif",
    mono: "'Geist Mono', ui-monospace, 'JetBrains Mono', monospace",
  },
  // Scale (used as default sizes; finer-grained inline overrides ok)
  type: {
    h1:        { size: 28, weight: 700, ls: -0.4, lh: 1.2 },
    h2:        { size: 22, weight: 700, ls: -0.3, lh: 1.25 },
    h3:        { size: 18, weight: 600, ls: -0.2, lh: 1.3 },
    body:      { size: 13.5, weight: 400, ls: 0,  lh: 1.55 },
    bodySm:    { size: 12,   weight: 400, ls: 0,  lh: 1.5 },
    caption:   { size: 11,   weight: 500, ls: 0.1, lh: 1.4 },
    mono:      { size: 11,   weight: 400, ls: 0.2, lh: 1.4 },
    label:     { size: 10.5, weight: 700, ls: 1.2, lh: 1.4, upper: true },
  },

  // ── Spacing & shape ────────────────────────────────────────────────────
  radius: {
    xs: 4, sm: 6, md: 8, lg: 12, xl: 16, pill: 999,
  },
  shadow: {
    card:    "0 1px 0 rgba(255,255,255,0.6), 0 8px 24px rgba(60,40,15,0.10), 0 0 0 1px rgba(60,40,15,0.06)",
    button:  "inset 0 1px 0 rgba(255,255,255,0.12), 0 1px 2px rgba(60,40,15,0.08)",
    modal:   "0 20px 60px rgba(60,40,15,0.30), inset 0 1px 0 rgba(255,255,255,0.6)",
    inset:   "inset 0 1px 0 rgba(0,0,0,0.02)",
    glow:    "0 6px 16px rgba(123,79,30,0.30)",
  },
  // Spacing scale (px) — multiples of 2 / 4
  space: [0, 2, 4, 6, 8, 10, 12, 14, 16, 20, 24, 28, 32, 40, 48, 64, 80],

  // ── Common motion ──────────────────────────────────────────────────────
  motion: {
    snap:  "120ms cubic-bezier(.4,0,.2,1)",
    quick: "140ms cubic-bezier(.4,0,.2,1)",
    swift: "180ms cubic-bezier(.2,.7,.3,1)",
    slow:  "240ms cubic-bezier(.2,.7,.3,1)",
  },
};
