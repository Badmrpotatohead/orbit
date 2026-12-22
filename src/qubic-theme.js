// ── #1258 Themed Qubic build — server-side deterministic merge ─────────
// Planner generates a JSON theme payload; server substitutes CSS vars into
// the canonical skeleton. No LLM is in the build path.
//
// Extracted from src/server.js (Phase 1 modular split — see context/server-split-phase1-plan.md).
// Importable from both the spawn fast-path (server.js) and the onboarding/Qubic
// route handlers (3 of 4 callers live in routes — Phase 2 will move them out).

export const QUBIC_THEME_WHITELIST = {
  bg:                     { cssVar: '--bg',                     validator: 'hex' },
  bg_secondary:           { cssVar: '--bg-secondary',           validator: 'hex' },
  text_color:             { cssVar: '--text-color',             validator: 'hex' },
  p1_color:               { cssVar: '--p1-color',               validator: 'hex' },
  p2_color:               { cssVar: '--p2-color',               validator: 'hex' },
  p1_color_light:         { cssVar: '--p1-color-light',         validator: 'hex' },
  p2_color_light:         { cssVar: '--p2-color-light',         validator: 'hex' },
  cell_bg:                { cssVar: '--cell-bg',                validator: 'hex' },
  cell_border:            { cssVar: '--cell-border',            validator: 'hex' },
  cell_hover:             { cssVar: '--cell-hover',             validator: 'hex' },
  cell_radius:            { cssVar: '--cell-radius',            validator: 'length' },
  font_family:            { cssVar: '--font',                   validator: 'font-family' },
  mark_p1:                { cssVar: '--mark-p1',                validator: 'mark-content' },
  mark_p2:                { cssVar: '--mark-p2',                validator: 'mark-content' },
  mark_font_size:         { cssVar: '--mark-font-size',         validator: 'length' },
  mark_font_weight:       { cssVar: '--mark-font-weight',       validator: 'font-weight' },
  win_color:              { cssVar: '--win-color',              validator: 'hex' },
  win_color_bg:           { cssVar: '--win-color-bg',           validator: 'hex' },
  win_animation:          { cssVar: '--win-animation',          validator: 'animation' },
  celebration:            { cssVar: '--celebration',            validator: 'mark-content' },
  celebration_font_size:  { cssVar: '--celebration-font-size',  validator: 'length' },
  theme_default:          { htmlAttr: 'data-theme',             validator: 'theme-default' },
  // Scene colours — worlds map their backdrop to these overridable roles so the tweak can repaint
  // the SCENE (not just the board). Wired for all 64 worlds: every one maps its atmosphere to
  // --scene-atmo, and the 56 with a dominant surface map it to --scene-primary (the 8 abstract
  // ones — arcade, blueprint, cosmos, goldluxe, lavalamp, mono, neongrid, stainedglass — have no
  // surface to carry the role). Every reference carries the original hex as its var() fallback, so
  // a world left unthemed renders exactly as before. See tests/qubic-scene-colour-vars.test.mjs.
  scene_primary:          { cssVar: '--scene-primary',          validator: 'hex' },
  scene_atmo:             { cssVar: '--scene-atmo',             validator: 'hex' },
};

export const QUBIC_THEME_DEFAULTS = Object.freeze({
  bg: '#0f1115',
  bg_secondary: '#181b22',
  text_color: '#f4f7fb',
  p1_color: '#e85d75',
  p2_color: '#42a5f5',
  p1_color_light: '#e85d7544',
  p2_color_light: '#42a5f544',
  cell_bg: '#1d222b',
  cell_border: '#3b4454',
  cell_hover: '#56617766',
  cell_radius: '8px',
  font_family: "'Segoe UI', system-ui, sans-serif",
  mark_p1: '"X"',
  mark_p2: '"O"',
  mark_font_size: '1.6rem',
  mark_font_weight: '800',
  win_color: '#f5c84c',
  win_color_bg: '#f5c84c26',
  win_animation: 'pulse 0.6s ease-in-out infinite alternate',
  celebration: '"🎉"',
  celebration_font_size: '3rem',
  theme_default: 'dark',
});

export const QUBIC_VALIDATORS = {
  hex: (v) => typeof v === 'string' &&
    /^#([0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(v),

  length: (v) => typeof v === 'string' &&
    (/^\d+(\.\d+)?(px|rem|em)$/.test(v) || /^clamp\([^()]+\)$/.test(v)),

  'font-weight': (v) => {
    const s = typeof v === 'number' ? String(v) : v;
    return typeof s === 'string' && /^[1-9]00$/.test(s);
  },

  'font-family': (v) => typeof v === 'string' &&
    v.length > 0 && v.length < 200 && !/[{};@<>]/.test(v),

  'animation': (v) => typeof v === 'string' &&
    v.length > 0 && v.length < 100 &&
    !/["]|url\(|expression\(|javascript:|<|>/i.test(v),

  'boolean-string': (v) => v === 'true' || v === 'false',

  'theme-default': (v) => v === 'dark' || v === 'light',

  'mark-content': (v) => {
    if (typeof v !== 'string' || v.length === 0 || v.length > 200) return false;
    if (v.includes('"') && !(v.startsWith('"') && v.endsWith('"'))) return false;
    if (!v.startsWith('url(') && !v.startsWith('"')) {
      return !/["<>{};]/.test(v);
    }
    if (/^"[^"<>{};]{1,60}"$/.test(v)) return true;
    if (/^url\(['"]?data:image\/(png|jpeg|svg\+xml|webp);base64,[A-Za-z0-9+/=]+['"]?\)$/.test(v)) return true;
    return false;
  },
};

export function validateQubicFontImport(url) {
  if (typeof url !== 'string' || url.length > 300) return false;
  if (/['"`<>{}\\\s]/.test(url)) return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  return new Set([
    'fonts.googleapis.com',
    'fonts.gstatic.com',
    'fonts.bunny.net',
    'use.typekit.net',
  ]).has(parsed.hostname);
}

export function normalizeQubicMarkContent(value) {
  if (value.startsWith('url(')) return value;
  if (value.startsWith('"') && value.endsWith('"')) return value;
  return `"${value}"`;
}

export function sanitizeQubicTheme(themeInput = {}, fontImportInput = null) {
  const source = themeInput && typeof themeInput === 'object' && !Array.isArray(themeInput)
    ? themeInput
    : {};
  const theme = { ...QUBIC_THEME_DEFAULTS };
  const keysApplied = [];
  const keysDefaulted = [];
  const keysDropped = [];
  const warnings = [];

  if (source !== themeInput) {
    warnings.push('Theme payload was not an object; Qubic defaults were used.');
  }

  for (const key of Object.keys(source)) {
    if (key === 'font_import') continue;
    if (!QUBIC_THEME_WHITELIST[key]) keysDropped.push(key);
  }

  for (const [key, spec] of Object.entries(QUBIC_THEME_WHITELIST)) {
    if (!Object.prototype.hasOwnProperty.call(source, key)) {
      keysDefaulted.push(key);
      continue;
    }
    const value = source[key];
    if (QUBIC_VALIDATORS[spec.validator](value)) {
      theme[key] = value;
      keysApplied.push(key);
      continue;
    }
    keysDefaulted.push(key);
    warnings.push(`Defaulted '${key}' because the supplied value failed ${spec.validator} validation.`);
  }

  const rawFontImport = fontImportInput ?? source.font_import ?? null;
  let font_import = null;
  if (rawFontImport) {
    if (validateQubicFontImport(rawFontImport)) {
      font_import = rawFontImport;
    } else {
      warnings.push('Defaulted font_import because the supplied URL was not allowlisted or safe.');
    }
  }

  return { theme, font_import, keysApplied, keysDefaulted, keysDropped, warnings };
}

// Declared above mergeQubicTheme, which validates its theme-override scope against
// QUBIC_BUILTIN_VIBES. These previously sat ~110 lines BELOW that reader -- a
// temporal-dead-zone read the scope guard rejected. It survived only because the
// function is called after module evaluation, which is luck rather than design.
// Curated runtime library from the Design handoff. Labels are presentation only;
// IDs are the stable CSS/scene/CONFIG keys consumed by the Qubic skeleton.
export const QUBIC_WORLD_LIBRARY = Object.freeze({
  cosmos: 'Cosmos', arcade: 'Arcade', grove: 'Grove',
  bowling: 'Bowling', golf: 'Golf', ballpark: 'Ballpark', stadium: 'Stadium', speedway: 'Speedway',
  ocean: 'Under the Sea', reef: 'Reef', pirate: 'High Seas',
  forest: 'Forest', desert: 'Desert', aurora: 'Aurora', volcano: 'Volcano', jungle: 'Jungle',
  rainstorm: 'Rainstorm', sakura: 'Sakura', dino: 'Prehistoric', farm: 'Countryside',
  nebula: 'Nebula', cyberpunk: 'Cyberpunk', station: 'Space Station', wormhole: 'Wormhole',
  mars: 'Mars Colony', synthwave: 'Retro-Future', galaxy: 'Galaxy Core', meteor: 'Meteor Shower',
  tokyo: 'Tokyo Night', timessq: 'Times Square', subway: 'Subway', rooftop: 'Rooftop Sunset',
  casino: 'Casino', library: 'Old Library', museum: 'Museum', cafe: 'Cozy Café',
  steampunk: 'Steampunk', westworld: 'Wild West', dragon: "Dragon's Lair", fairy: 'Fairy Ring',
  wizard: 'Wizard Tower', underworld: 'Underworld', cloud: 'Cloud Kingdom', crystal: 'Crystal Cave',
  haunted: 'Haunted Manor', temple: 'Celestial Temple', dracula: "Dracula's Castle", kingdom: 'Castle Kingdom',
  autumn: 'Autumn', winter: 'Winter Snow', spring: 'Spring Meadow', beach: 'Summer Beach',
  halloween: 'Halloween', holiday: 'Winter Holiday', newyear: "New Year's Eve", harvest: 'Harvest',
  neongrid: 'Neon Grid', vaporwave: 'Vaporwave', mono: 'Monochrome', goldluxe: 'Gold Luxe',
  paper: 'Origami', blueprint: 'Blueprint', stainedglass: 'Stained Glass', lavalamp: 'Lava Lamp',
  matrix: 'Digital Matrix',
});
export const QUBIC_BUILTIN_VIBES = Object.freeze(Object.keys(QUBIC_WORLD_LIBRARY));

export function mergeQubicTheme(skeletonHtml, theme, fontImport, options = {}) {
  let html = skeletonHtml;
  const keysApplied = [];
  const keysDropped = [];
  const warnings = [];
  const keyDetails = [];

  for (const [jsonKey, value] of Object.entries(theme)) {
    const spec = QUBIC_THEME_WHITELIST[jsonKey];
    if (!spec) {
      keysDropped.push(jsonKey);
      warnings.push(`Dropped unknown key '${jsonKey}'`);
      continue;
    }
    if (!QUBIC_VALIDATORS[spec.validator](value)) {
      throw new Error(`Invalid value for '${jsonKey}' (validator: ${spec.validator}): ${JSON.stringify(value).slice(0, 80)}`);
    }
    let finalValue = value;
    if (spec.validator === 'mark-content') finalValue = normalizeQubicMarkContent(value);

    if (spec.htmlAttr === 'data-theme') {
      const re = /(<html\b[^>]*\bdata-theme=")(dark|light)(")/i;
      const existingMatch = html.match(re);
      if (!existingMatch) {
        warnings.push('Skeleton drift: html data-theme not found at expected position — skipped');
        continue;
      }
      const beforeValue = existingMatch[2];
      html = html.replace(re, `$1${finalValue}$3`);
      keysApplied.push(jsonKey);
      keyDetails.push({ key: jsonKey, before: beforeValue, after: finalValue });
      continue;
    }

    const escaped = spec.cssVar.replace(/-/g, '\\-');
    const re = new RegExp(`(  ${escaped}:\\s*)[^;]+;`);
    const existingMatch = html.match(re);
    if (!existingMatch) {
      warnings.push(`Skeleton drift: ${spec.cssVar} not found at expected position — skipped`);
      continue;
    }
    const beforeValue = existingMatch[0].replace(existingMatch[1], '').replace(/;$/, '').trim();
    html = html.replace(re, `$1${finalValue};`);
    keysApplied.push(jsonKey);
    keyDetails.push({ key: jsonKey, before: beforeValue, after: finalValue });
  }

  if (fontImport) {
    if (!validateQubicFontImport(fontImport)) {
      const warning = `Invalid font_import URL skipped (must start with https://fonts.googleapis.com/ or https://fonts.gstatic.com/): ${String(fontImport).slice(0, 100)}`;
      warnings.push(warning);
      console.warn(`[qubic-theme] ${warning}`);
    } else {
      const fontCss = `@import url('${fontImport}');`;
      if (html.includes('<!-- FONT_IMPORT -->')) {
        html = html.replace('<!-- FONT_IMPORT -->', fontCss);
      } else {
        const headClose = /<\/head\s*>/i;
        if (headClose.test(html)) {
          html = html.replace(headClose, `<style>\n${fontCss}\n</style>\n$&`);
        } else {
          const warning = 'font_import skipped: </head> not found in skeleton';
          warnings.push(warning);
          console.warn(`[qubic-theme] ${warning}`);
        }
      }
    }
  }

  // Make the tweak WIN over the active world's `html[data-vibe="X"]` block. That block is more
  // specific than the `:root` declaration we value-replaced above, so without this the re-tint is
  // silently overridden by the world's own palette (why matched worlds looked un-tinted — the
  // "tinting is always no" bug). Lives in a <style> block, so quoted values (marks, font,
  // celebration) are safe — unlike an inline attribute.
  //
  // THE SELECTOR IS SCOPED TO ONE WORLD. It used to be the attribute-EXISTS selector
  // `html[data-vibe]`, which matches every world, not the matched one — so the matched world's
  // palette was forced onto all the others (Dracula's Castle rendered Matrix green, Golf rendered
  // murky dark green). That was invisible while only `stadium` consumed the --scene-* roles;
  // wiring 58 worlds to them made it bite. Scoping restores every non-matched world's own
  // `var(--scene-primary, #literal)` fallbacks, and — per the product call — carries the board
  // vars (--bg/--text-color/--p1-color/…) with the world too, so switching worlds re-skins the
  // whole app, board included.
  //
  // Specificity: `html[data-vibe="x"]` ties the world's own block at (0,1,1), so the tie is broken
  // by !important on our declarations (the world blocks carry none) — order-independent, which
  // matters because a later mergeQubicVibe splice can insert CSS after us.
  //
  // The scope is the matched world when a caller passes one. mergeQubicTheme normally runs BEFORE
  // the world is chosen (mergeQubicVibe picks it), so we stamp the scope on the <style> tag and
  // mergeQubicVibe re-scopes it to the world it activates. With neither, we fall back to the
  // skeleton's own default vibe, which is the only world a theme-only build ever shows on load.
  const overrideDecls = keyDetails
    .filter((d) => QUBIC_THEME_WHITELIST[d.key]?.cssVar)
    .map((d) => `  ${QUBIC_THEME_WHITELIST[d.key].cssVar}: ${d.after} !important;`);
  if (overrideDecls.length) {
    const requestedScope = String(options?.vibe || '').trim().toLowerCase();
    const skeletonDefault = (html.match(/let current = '([a-z0-9_-]+)';/i) || [])[1];
    const scopeVibe = (QUBIC_BUILTIN_VIBES.includes(requestedScope) && requestedScope)
      || (QUBIC_BUILTIN_VIBES.includes(skeletonDefault) && skeletonDefault)
      || 'arcade';
    const overrideStyle = `<style data-qubic-theme-override="1" data-vibe-scope="${scopeVibe}">\nhtml[data-vibe="${scopeVibe}"] {\n${overrideDecls.join('\n')}\n}\n</style>`;
    const headClose = /<\/head\s*>/i;
    if (headClose.test(html)) html = html.replace(headClose, `${overrideStyle}\n$&`);
  }

  const styleMatch = html.match(/<style>([\s\S]*?)<\/style>/);
  if (styleMatch && /<\/style>|<script/i.test(styleMatch[1])) {
    throw new Error('Theme merge produced HTML-breaking content — aborted');
  }

  return { html, keysApplied, keysDropped, warnings, keyDetails };
}


// Matching context only. Presentation labels above remain stable for menus, titles, and aliases.
export const QUBIC_WORLD_MATCH_DESCRIPTIONS = Object.freeze({
  cosmos: 'outer space cosmos — stars, planets, galaxies, sci-fi',
  grove: 'peaceful woodland grove — trees, leaves, nature, quiet outdoors',
  ocean: 'under the sea ocean — waves, sea life, underwater, marine',
  reef: 'coral reef — tropical fish, coral, diving, underwater',
  pirate: 'pirate high seas — ship, treasure, ocean adventure',
  forest: 'deep forest — trees, wildlife, hiking, woodland',
  desert: 'desert — sand dunes, cactus, sun, arid landscape',
  aurora: 'aurora sky — northern lights, colorful night, arctic',
  volcano: 'volcano — lava, fire, eruption, molten rock',
  jungle: 'tropical jungle — vines, rainforest, exotic animals',
  rainstorm: 'rainstorm — rain, thunder, lightning, storm clouds',
  sakura: 'sakura garden — cherry blossoms, Japan, spring flowers',
  dino: 'prehistoric dinosaurs — fossils, jungle, ancient creatures',
  farm: 'countryside farm — fields, barn, animals, rural life',
  nebula: 'colorful nebula — deep space, cosmic clouds, stars',
  cyberpunk: 'cyberpunk city — neon streets, futuristic technology, night',
  station: 'space station — orbit, astronauts, spacecraft, sci-fi',
  wormhole: 'space wormhole — portal, galaxies, interstellar travel',
  mars: 'Mars colony — red planet, astronauts, futuristic base',
  synthwave: 'retro-future synthwave — neon sunset, 1980s, outrun',
  galaxy: 'galaxy core — stars, cosmic spiral, deep space',
  meteor: 'meteor shower — shooting stars, night sky, space',
  tokyo: 'Tokyo night — Japan, neon signs, city streets',
  timessq: 'Times Square — New York, billboards, busy city',
  subway: 'subway station — trains, underground city commute',
  rooftop: 'rooftop sunset — skyline, city view, golden evening',
  casino: 'casino — cards, dice, slots, gambling lights',
  library: 'old library — books, reading, shelves, study',
  museum: 'museum — art, exhibits, history, gallery',
  cafe: 'cozy café — coffee, pastries, warm indoor gathering',
  steampunk: 'steampunk — brass gears, Victorian machinery, invention',
  westworld: 'wild west — cowboy, saloon, desert frontier',
  dragon: 'dragon lair — fantasy dragon, treasure, cave',
  fairy: 'fairy ring — enchanted forest, magic, tiny fairies',
  wizard: 'wizard tower — magic spells, sorcery, fantasy',
  underworld: 'underworld — dark cave, mythic realm, shadows',
  cloud: 'cloud kingdom — sky, floating islands, heavenly fantasy',
  crystal: 'crystal cave — glowing gems, underground cavern',
  haunted: 'haunted manor — ghosts, spooky house, horror',
  temple: 'celestial temple — sacred sky palace, mythology, serenity',
  dracula: 'Dracula castle — vampire, gothic horror, moonlit fortress',
  kingdom: 'castle kingdom — medieval castle, royalty, fantasy',
  autumn: 'autumn — fall leaves, harvest colors, crisp weather',
  winter: 'winter snow — snowy landscape, ice, frozen; ICE SPORTS: hockey, ice rink, skating, curling; cold holiday season',
  spring: 'spring meadow — flowers, fresh grass, sunny nature',
  beach: 'summer beach — sand, surf, sunshine, tropical vacation',
  halloween: 'Halloween — pumpkins, costumes, spooky night',
  holiday: 'winter holiday — Christmas lights, gifts, snow',
  newyear: 'New Year’s Eve — fireworks, countdown, celebration',
  harvest: 'harvest — pumpkins, crops, autumn farm festival',
  neongrid: 'neon grid — glowing lines, digital retro future',
  vaporwave: 'vaporwave — pastel neon, retro internet, surreal',
  mono: 'monochrome — black and white, minimalist contrast',
  goldluxe: 'gold luxe — elegant gold, luxury, glamorous style',
  paper: 'origami paper — folded paper art, craft, delicate shapes',
  blueprint: 'blueprint — architectural plans, technical drawing, design',
  stainedglass: 'stained glass — colored glass, cathedral light, mosaic',
  lavalamp: 'lava lamp — colorful bubbles, psychedelic retro glow',
  stadium: 'outdoor sports stadium — crowd, floodlights, GREEN GRASS field; ball sports only: soccer, football, basketball. NOT ice sports (hockey/skating -> winter)',
  ballpark: 'baseball ballpark — diamond, bleachers, bat, glove, baseball, home run',
  golf: 'golf course — fairway, green, clubs, putting, golf ball',
  bowling: 'bowling alley — lanes, pins, bowling ball, strikes',
  speedway: 'motor racing speedway — track, race cars, laps, finish line',
  arcade: 'retro space-invaders arcade — neon, pixel aliens, retro video games',
  matrix: 'the Matrix — falling green code, digital rain, cascading glyph columns on black, phosphor green terminal text, hacker cyberspace, red pill, green code rain',
});

export const QUBIC_MATCHABLE_WORLD_IDS = Object.freeze(
  QUBIC_BUILTIN_VIBES.filter((id) => id !== 'tavern'),
);
// Only motions that TRAVERSE the screen — the onboarding hero must move across so it's clearly
// visible and readable. heroBob (bobs in place) and heroRise (rises straight up from centre) left
// the hero sitting static under the frosted centre panel where you couldn't tell what it was.
// This list is the match model's allowed set AND the hero-tuple validator, so an invalid/dropped
// motion coerces to heroCross (also traversing) — the hero always crosses now.
export const QUBIC_HERO_MOTIONS = Object.freeze([
  'heroCross', 'heroArc', 'heroStreak',
]);
export const QUBIC_DEFAULT_HERO = Object.freeze(['🚀', 'heroCross', 18]);

const _BUILTIN_VIBE_ALIASES = new Map();
for (const [id, label] of Object.entries(QUBIC_WORLD_LIBRARY)) {
  _BUILTIN_VIBE_ALIASES.set(id, id);
  _BUILTIN_VIBE_ALIASES.set(label.toLowerCase(), id);
}
for (const [alias, id] of Object.entries({
  sea: 'ocean', underwater: 'ocean', undersea: 'ocean', 'deep sea': 'ocean', aquatic: 'ocean', marine: 'ocean',
  cosmic: 'cosmos', space: 'cosmos', 'outer space': 'cosmos', 'deep space': 'cosmos', galactic: 'cosmos',
  'science fiction': 'cosmos', 'sci-fi': 'cosmos', starfield: 'cosmos', stars: 'cosmos', astral: 'cosmos',
  retro: 'arcade', 'retro arcade': 'arcade', neon: 'arcade', '8-bit': 'arcade', pixel: 'arcade', 'pixel art': 'arcade',
  'bowling alley': 'bowling', 'bowling lane': 'bowling', 'bowling lanes': 'bowling', tenpin: 'bowling',
  'golf course': 'golf', 'mini golf': 'golf', 'putting green': 'golf', fairway: 'golf', links: 'golf',
  // Sports disambiguation: the match model reliably maps "basketball" to the baseball
  // `ballpark` instead of the general-sports `stadium` (whose own description literally lists
  // basketball). These deterministic aliases correct the common, unambiguous cases; `ballpark`
  // stays reserved for baseball. See the post-match correction in _matchQubicWorldAndHero.
  basketball: 'stadium', hoops: 'stadium', 'basketball court': 'stadium', nba: 'stadium',
  football: 'stadium', 'american football': 'stadium', nfl: 'stadium', soccer: 'stadium',
  'soccer field': 'stadium', 'football pitch': 'stadium', rugby: 'stadium', arena: 'stadium', athletics: 'stadium',
  baseball: 'ballpark', 'baseball field': 'ballpark', softball: 'ballpark',
  // Ice sports belong on ice, not the stadium's green grass field.
  hockey: 'winter', 'ice hockey': 'winter', 'hockey rink': 'winter', 'ice rink': 'winter',
  skating: 'winter', 'ice skating': 'winter', 'figure skating': 'winter', curling: 'winter',
  racing: 'speedway', 'race track': 'speedway', racetrack: 'speedway', nascar: 'speedway',
  'formula 1': 'speedway', 'formula one': 'speedway', f1: 'speedway', motorsport: 'speedway', karting: 'speedway',
  // The Matrix is unmistakable and gets asked for by name; before the `matrix` world existed
  // "Digital Matrix" matched `neongrid` and the player got a magenta-and-cyan synthwave grid
  // under a matrix-green board. An alias hit forces the deterministic correction branch, which
  // is exactly right for a term this specific.
  // "A Pirate Ship" is a top-of-mind answer and the curated `pirate` world already
  // exists, but nothing mapped the phrase, so a failed model call dropped the player
  // into arcade. The bare label alias only covers the word on its own.
  'pirate ship': 'pirate', 'pirate ships': 'pirate', pirates: 'pirate', 'pirate cove': 'pirate',
  'pirate bay': 'pirate', 'pirate island': 'pirate', buccaneer: 'pirate', 'high seas': 'pirate',
  galleon: 'pirate', shipwreck: 'pirate', 'treasure island': 'pirate',
  matrix: 'matrix', 'the matrix': 'matrix', 'digital matrix': 'matrix', 'matrix code': 'matrix',
  'digital rain': 'matrix', 'code rain': 'matrix', 'matrix rain': 'matrix', 'falling code': 'matrix',
  'green code': 'matrix', 'green code rain': 'matrix', 'green digital rain': 'matrix', 'red pill': 'matrix',
})) _BUILTIN_VIBE_ALIASES.set(alias, id);

// ── Fallback world resolution ────────────────────────────────────────────────
// mapVibeToBuiltin is an EXACT whole-string lookup, and deliberately stays that
// way: a hit there is treated as high confidence and overrides the match model's
// own choice. Widening it would let a fuzzy guess overrule a good model answer.
//
// The fallback path needs the opposite trade. When the model call fails there is
// nothing else, and exact matching answered "arcade" to almost everything -- "a
// pirate ship sailing at sunset", "northern lights", "lava and fire" all missed,
// even though those exact words are sitting in QUBIC_WORLD_MATCH_DESCRIPTIONS.
// 65 worlds already carry ~355 keywords between their ids, labels and
// descriptions. This scores the answer against that vocabulary instead of
// requiring the player to type a world's label verbatim.
const _VIBE_STOPWORDS = new Set([
  'the', 'and', 'with', 'for', 'from', 'that', 'this', 'its', 'a', 'an', 'of', 'in', 'on', 'at',
  'world', 'theme', 'themed', 'vibe', 'vibes', 'style', 'styled', 'aesthetic', 'setting', 'look',
  'make', 'want', 'like', 'some', 'something', 'really', 'very', 'my', 'me', 'it',
]);

function _vibeTokens(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 2 && !_VIBE_STOPWORDS.has(word));
}

// token -> Set(worldId). Built once from data that already exists.
const _WORLD_TOKEN_INDEX = new Map();
for (const id of QUBIC_MATCHABLE_WORLD_IDS) {
  const source = `${id} ${QUBIC_WORLD_LIBRARY[id] || ''} ${QUBIC_WORLD_MATCH_DESCRIPTIONS[id] || ''}`;
  for (const token of new Set(_vibeTokens(source))) {
    if (!_WORLD_TOKEN_INDEX.has(token)) _WORLD_TOKEN_INDEX.set(token, new Set());
    _WORLD_TOKEN_INDEX.get(token).add(id);
  }
}

// A token shared by many worlds ("ocean" spans ocean/reef/pirate/beach) says far
// less than one that belongs to a single world ("cactus", "fossils"), so weight
// by rarity. Without this, common scenery words drown out the decisive one.
function _tokenWeight(token) {
  const owners = _WORLD_TOKEN_INDEX.get(token);
  if (!owners || !owners.size) return 0;
  return 1 / owners.size;
}

export function resolveFallbackWorld(answer) {
  const exact = mapVibeToBuiltin(answer);
  if (exact !== 'arcade') return exact;

  const tokens = _vibeTokens(answer);
  if (!tokens.length) return 'arcade';

  const scores = new Map();
  for (const token of new Set(tokens)) {
    const weight = _tokenWeight(token);
    if (!weight) continue;
    for (const id of _WORLD_TOKEN_INDEX.get(token)) {
      scores.set(id, (scores.get(id) || 0) + weight);
    }
  }
  if (!scores.size) return 'arcade';

  let best = 'arcade';
  let bestScore = 0;
  let runnerUp = 0;
  for (const [id, score] of scores) {
    if (score > bestScore) { runnerUp = bestScore; bestScore = score; best = id; }
    else if (score > runnerUp) { runnerUp = score; }
  }
  // A single word owned by several worlds is a coin flip, not a match. Require a
  // decisive winner so a vague answer keeps landing on arcade rather than on an
  // arbitrary world the player never described.
  if (bestScore < 0.5) return 'arcade';
  if (bestScore - runnerUp < 0.15) return 'arcade';
  return best;
}

export function mapVibeToBuiltin(answer) {
  let t = String(answer || '').toLowerCase().trim();
  // Strip common leading filler and trailing descriptors so "a space world" →
  // "space" (built-in) while "a space station" → "space station" (custom).
  t = t
    .replace(/^(a|an|the|make it|i want|i'd like|something|like|maybe|just)\s+/i, '')
    .replace(/\s+(world|theme|themed|vibe|vibes|style|styled|aesthetic|setting|look)$/i, '')
    .trim();
  if (!t) return 'arcade';
  const matched = _BUILTIN_VIBE_ALIASES.get(t);
  return matched && QUBIC_MATCHABLE_WORLD_IDS.includes(matched) ? matched : 'arcade';
}

function _hasEmojiGlyph(value) {
  try {
    if (!/\p{Extended_Pictographic}/u.test(value)) return false;
    if (typeof Intl?.Segmenter === 'function') {
      // Accept a single emoji OR a two-emoji combo ("🚃💎", "📖✨") so the match model can
      // INVENT a hero for objects with no single glyph — every grapheme must itself be an
      // emoji, so stray letters/digits ("O", "X2") still can't slip through as a hero.
      const graphemes = [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(value)];
      return graphemes.length >= 1 && graphemes.length <= 2
        && graphemes.every((g) => /\p{Extended_Pictographic}/u.test(g.segment));
    }
    {
      const count = (value.match(/\p{Extended_Pictographic}/gu) || []).length;
      return count >= 1 && count <= 2;
    }
  } catch {
    return /[^\u0000-\u007f]/.test(value);
  }
}

export function normalizeQubicHeroTuple(tuple) {
  const source = Array.isArray(tuple) ? tuple : [];
  const glyphCandidate = String(source[0] || '').trim().slice(0, 16);
  const glyph = glyphCandidate && _hasEmojiGlyph(glyphCandidate)
    ? glyphCandidate
    : QUBIC_DEFAULT_HERO[0];
  const motion = QUBIC_HERO_MOTIONS.includes(String(source[1] || ''))
    ? String(source[1])
    : QUBIC_DEFAULT_HERO[1];
  const numericVh = Number(source[2]);
  const vh = Number.isFinite(numericVh)
    ? Math.min(40, Math.max(8, Math.round(numericVh)))
    : QUBIC_DEFAULT_HERO[2];
  const colorCandidate = source[3] == null ? '' : String(source[3]).trim();
  const color = /^(?:#[0-9a-f]{3}|#[0-9a-f]{6}|#[0-9a-f]{8})$/i.test(colorCandidate)
    ? colorCandidate
    : '';
  return color ? [glyph, motion, vh, color] : [glyph, motion, vh];
}

export function normalizeQubicObjectLabel(value) {
  let label = String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s-]/g, ' ')
    .replace(/\b(?:sounds? good|would be good|please|thanks?|i(?: would|'d)? like|i want|make it|something like|maybe|just|my moving object is)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  label = label.replace(/^(?:a|an|the)\s+(?=\S)/, '').trim();
  return label.split(' ').filter(Boolean).slice(0, 4).join(' ');
}

export function normalizeQubicMatchResult(result) {
  const worldId = String(result?.worldId || '').trim().toLowerCase();
  const objectLabel = normalizeQubicObjectLabel(result?.objectLabel);
  // worldLabel is the player-facing NAME (their words), separate from worldId (the curated
  // scene). Title Case, 1-3 words, no markup. Empty → caller derives one from the vibe.
  const worldLabel = String(result?.worldLabel || '')
    .replace(/[<>&"]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24);
  // Preserve the generated hero-image path across normalization (it's set post-match and read at
  // build time). `undefined` means "not attempted yet"; a string path or null means attempted.
  const heroImagePath = result?.heroImagePath;
  // An emoji cannot show "a cloud shaped like a plane". When the match model says
  // the glyph only approximates what the player described, carry that admission
  // through so Apollo can say it rather than quietly shipping something else.
  // Unknown is treated as exact: only a positive "approximate" earns a caveat, or
  // every build would apologise for heroes that are perfectly fine.
  const heroFidelity = String(result?.heroFidelity || '').trim().toLowerCase() === 'approximate'
    ? 'approximate'
    : 'exact';
  const heroCaveat = heroFidelity === 'approximate'
    ? String(result?.heroCaveat || '').replace(/[<>&"]/g, '').replace(/\s+/g, ' ').trim().slice(0, 120)
    : '';
  return {
    worldId: QUBIC_MATCHABLE_WORLD_IDS.includes(worldId) ? worldId : 'arcade',
    hero: normalizeQubicHeroTuple(result?.hero),
    ...(objectLabel ? { objectLabel } : {}),
    ...(worldLabel ? { worldLabel } : {}),
    ...(heroImagePath !== undefined ? { heroImagePath } : {}),
    heroFidelity,
    ...(heroCaveat ? { heroCaveat } : {}),
  };
}

// Sanitize a legacy imported ambient-scene CSS block for a custom world.
// Safety-critical: the scene must be pure presentational CSS that can ONLY touch the
// world's own #<slug>-bg container — never the game board or page chrome. Returns the
// cleaned CSS, or null (caller falls back to the gradient-only backdrop) if ANYTHING
// is off: dangerous constructs, unbalanced braces, a stray @-rule, or a selector that
// isn't scoped to #<slug>-bg. @keyframes are allowed but must be namespaced to the slug
// (so they can't clobber a built-in animation).
export function sanitizeCustomSceneCss(css, slug) {
  const cv = String(slug || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
  if (!cv) return null;
  let s = String(css || '').trim();
  if (!s) return null;
  // Hard reject: markup, JS, imports/fonts, external or scripted url(), IE hacks.
  if (/[<>]|@import|@charset|@font-face|@namespace|javascript:|expression\s*\(|behavior\s*:|-moz-binding|url\s*\(\s*['"]?\s*(?:https?:|\/\/|data:text|data:image\/svg\+xml[^)]*script)/i.test(s)) return null;
  const scope = `#${cv}-bg`;
  // Walk top-level blocks by brace depth; enforce scoping on every non-keyframes rule.
  const out = [];
  let depth = 0, start = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth < 0) return null;
      if (depth === 0) {
        const block = s.slice(start, i + 1).trim();
        start = i + 1;
        if (!block) continue;
        const braceIdx = block.indexOf('{');
        if (braceIdx === -1) return null;
        const prelude = block.slice(0, braceIdx).trim();
        // @keyframes must be namespaced to the slug; no other @-rules allowed.
        if (/^@(?:-webkit-)?keyframes\s+/i.test(prelude)) {
          const name = prelude.replace(/^@(?:-webkit-)?keyframes\s+/i, '').trim();
          if (!new RegExp(`^${cv}[a-z0-9_-]*$`, 'i').test(name)) return null;
          out.push(block);
          continue;
        }
        if (prelude.startsWith('@')) return null;
        // Ordinary rule: every comma-separated selector must start with #<slug>-bg.
        const selectors = prelude.split(',').map((x) => x.trim()).filter(Boolean);
        if (!selectors.length) return null;
        for (const sel of selectors) {
          if (sel !== scope && !sel.startsWith(scope + ' ') && !sel.startsWith(scope + '>') && !sel.startsWith(scope + '.') && !sel.startsWith(scope + ':') && !sel.startsWith(scope + '::')) return null;
        }
        out.push(block);
      }
    }
  }
  if (depth !== 0) return null;
  const joined = out.join('\n').trim();
  return joined || null;
}

// Sanitize a legacy imported FULL scene document (HTML+CSS+JS) for a custom world's
// sandboxed <iframe> backdrop (2c, parity route). The iframe runs with sandbox=
// "allow-scripts" (opaque origin — no access to the parent game DOM/storage/cookies)
// and a CSP that blocks ALL network, so the scene JS is physically isolated: a broken
// or hostile generation can only affect its own throwaway backdrop. This function is
// hygiene on top of that hard boundary — it rejects docs that try to pull external
// resources or reach the network (which the CSP would block anyway, but a rejected doc
// falls back cleanly to the gradient rather than rendering a broken scene).
export function sanitizeCustomSceneDoc(doc) {
  let s = String(doc || '').trim();
  if (!s) return null;
  if (s.length > 48000) return null; // #4428 — denser SVG scenes need headroom (was 24KB)
  // Must be fully self-contained/offline: no external loads, no network, no dynamic import.
  if (/<link\b|<base\b|integrity\s*=|(?:src|href)\s*=\s*["']?\s*(?:https?:)?\/\/|url\s*\(\s*["']?\s*(?:https?:)?\/\/|@import|\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|\bimport\s*\(|\bimportScripts\b/i.test(s)) return null;
  return s;
}

// Wrap a legacy scene body in a locked-down iframe document: a CSP that permits only
// inline style/script and data: images (everything external — network included — is
// blocked), on a transparent full-bleed canvas.
export function buildSandboxedSceneSrcdoc(sceneBody) {
  const csp = "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; media-src data:;";
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><style>html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:transparent}</style></head><body>${String(sceneBody || '')}</body></html>`;
}

// Deterministic Qubic "build" merge (reconciled flow #4378). Never rewrites the file
// via an LLM — it sets the default vibe, light/dark, and which switcher buttons show,
// by surgical regex edits against the worlds skeleton. The first guided build passes
// visibleVibes = ['arcade', <chosen>]; the offer-other-worlds prompt re-runs with all
// vibes visible. customBlock remains only for safe import/backward compatibility.
export function mergeQubicVibe(skeletonHtml, { vibe, theme = null, visibleVibes = null, customBlock = null, heroOverride = null, matchedLabel = null, heroImage = null } = {}) {
  let html = skeletonHtml;
  const warnings = [];
  const applied = [];

  const requested = String(vibe || 'arcade').trim().toLowerCase() || 'arcade';
  const chosen = QUBIC_MATCHABLE_WORLD_IDS.includes(requested) ? requested : 'arcade';
  // The matched world's switcher button should carry the USER's own words ("Underground
  // Fantasy"), not the curated world's library name ("Crystal Cave") — the model matched to a
  // pre-built world for the scene, but the player named it. Falls back to the library label.
  const _sanitizeBtnLabel = (s) => String(s || '').replace(/[<>&"]/g, '').replace(/\s+/g, ' ').trim().slice(0, 24);
  const chosenLabel = (chosen !== 'arcade' && matchedLabel) ? _sanitizeBtnLabel(matchedLabel) : null;
  const visible = (Array.isArray(visibleVibes) && visibleVibes.length)
    ? Array.from(new Set(visibleVibes
      .map((v) => String(v).toLowerCase())
      .filter((v) => QUBIC_MATCHABLE_WORLD_IDS.includes(v))))
    : Array.from(new Set(['arcade', chosen]));
  if (!visible.includes('arcade')) visible.unshift('arcade');
  if (!visible.includes(chosen)) visible.push(chosen);

  // 1. light/dark on <html data-theme="...">
  if (theme === 'light' || theme === 'dark') {
    const re = /(<html\b[^>]*\bdata-theme=")(dark|light)(")/i;
    if (re.test(html)) { html = html.replace(re, `$1${theme}$3`); applied.push('data-theme'); }
    else warnings.push('Skeleton drift: html data-theme not found');
  }

  // 2. legacy custom off-menu world import — if a safe palette/scene already exists,
  // splice it in as
  // a new html[data-vibe="<slug>"] rule, register a switcher button, stop the generic
  // light override + the built-in ambient scenes from clobbering it, and — if a valid
  // scene came back — inject a #<slug>-bg backdrop (layers .cs-1/.cs-2/.cs-3) so custom
  // worlds get the same animated feel as arcade/cosmos, not just a flat gradient.
  if (customBlock && (customBlock.cssVars || customBlock.css)) {
    const cv = String(customBlock.vibe || chosen).trim().toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 32);
    if (cv) {
      // Custom worlds are excluded from the light-mode override (step (b) below) so the
      // imported palette wins — but legacy payloads may omit structural vars (--cell-bg,
      // --cell-hover, --bg-secondary), so without them they fall back to the DARK root defaults.
      // On a LIGHT custom world that means the New Game + Play-vs-Apollo buttons render
      // dark-on-dark (dark --cell-bg/--cell-hover behind dark light-mode --text-color). Inject
      // mode-appropriate values for any structural var the generated palette omitted.
      const _cssVars = String(customBlock.cssVars || '');
      const _hasVar = (name) => new RegExp('(^|;|\\n)\\s*' + name + '\\s*:').test(_cssVars);
      const _light = theme === 'light';
      const _struct = [];
      if (!_hasVar('--cell-bg'))       _struct.push(_light ? '--cell-bg: #ffffff;'   : '--cell-bg: #11161f;');
      if (!_hasVar('--cell-hover'))    _struct.push(_light ? '--cell-hover: #e4ebf5;' : '--cell-hover: #2c3852;');
      if (!_hasVar('--bg-secondary'))  _struct.push(_light ? '--bg-secondary: #f2f5fa;' : '--bg-secondary: rgba(18,24,38,0.94);');
      const _vars = (_struct.length ? _struct.join('\n') + '\n' : '') + _cssVars;
      const block = customBlock.css
        ? String(customBlock.css)
        : `html[data-vibe="${cv}"] {\n${_vars}\n}`;
      // a) hide built-in ambient scenes + the default starfield for this vibe
      const sceneOff =
        `html[data-vibe="${cv}"] #arcade-bg,\nhtml[data-vibe="${cv}"] #cosmos-bg,\n` +
        `html[data-vibe="${cv}"] #sea-bg,\nhtml[data-vibe="${cv}"] #bowling-bg,\n` +
        `html[data-vibe="${cv}"] #golf-bg,\nhtml[data-vibe="${cv}"] #ballpark-bg,\n` +
        `html[data-vibe="${cv}"] #grove-bg,\nhtml[data-vibe="${cv}"] #dracula-bg,\n` +
        `html[data-vibe="${cv}"] .nature-bg { display: none !important; }\n` +
        `html[data-vibe="${cv}"] body::before,\nhtml[data-vibe="${cv}"] body::after { opacity: 0 !important; }`;
      // a2) generated ambient scene. Preference order for real parity with the built-in
      // JS scenes: (1) a sandboxed <iframe> scene doc (full HTML+CSS+JS, isolated); else
      // (2) a scoped pure-CSS scene; else (3) nothing → the --atmosphere gradient shows.
      let sceneCss = '';
      const bgAnchor = '<div id="fx-bg" class="nature-bg" aria-hidden="true"></div>';
      // GUARDRAIL (#4412): the generated scene can't be trusted to know where the board
      // is, so keep the play area clear mechanically — dim the whole backdrop AND mask out
      // the centre so nothing the scene draws crosses the board (mirrors how the built-in
      // arcade scene keeps its fleet/cannon in the top/bottom margins). transparent centre
      // → scene hidden over the board; fades to visible only toward the edges.
      // The mask keeps the scene OFF the board (centre clear); opacity only controls how
      // present it is in the margins, so it can stay fairly visible/animated out there
      // without distracting from the play area (#4415 — 0.4 was too dim, read as "no scene").
      // #4420 — loosened from #4412: the old mask hid the inner 50% of an 82%x64%
      // ellipse and sat at 0.72 opacity, which (with a low-contrast scene) read as an
      // empty backdrop. Smaller protected core + quicker reveal + higher opacity so the
      // world is clearly PRESENT in the margins, while the board centre stays clear.
      const sceneMask = 'radial-gradient(ellipse 74% 58% at 50% 47%, transparent 0%, transparent 40%, rgba(0,0,0,0.5) 62%, black 80%)';
      const sceneGuard = `opacity: 0.9; -webkit-mask-image: ${sceneMask}; mask-image: ${sceneMask};`;
      const sceneDocClean = customBlock.sceneDoc ? sanitizeCustomSceneDoc(customBlock.sceneDoc) : null;
      if (sceneDocClean) {
        if (html.includes(bgAnchor) && !html.includes(`id="${cv}-bg"`)) {
          const srcdoc = buildSandboxedSceneSrcdoc(sceneDocClean).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
          const iframe = `<iframe id="${cv}-bg" class="custom-scene-frame" sandbox="allow-scripts" scrolling="no" tabindex="-1" aria-hidden="true" srcdoc="${srcdoc}"></iframe>`;
          html = html.replace(bgAnchor, `${bgAnchor}\n${iframe}`);
          sceneCss =
            `#${cv}-bg { display: none; position: fixed; inset: 0; width: 100%; height: 100%; border: 0; z-index: 0; pointer-events: none; ${sceneGuard} }\n` +
            `html[data-vibe="${cv}"] #${cv}-bg { display: block; }`;
          applied.push('custom-scene-iframe');
        } else if (!html.includes(bgAnchor)) {
          warnings.push('Skeleton drift: scene anchor not found for custom vibe');
        }
      } else {
        if (customBlock.sceneDoc) warnings.push('custom scene doc rejected by sanitizer');
        const sceneCssClean = customBlock.sceneCss ? sanitizeCustomSceneCss(customBlock.sceneCss, cv) : null;
        if (sceneCssClean) {
          sceneCss =
            `#${cv}-bg { display: none; position: fixed; inset: 0; z-index: 0; pointer-events: none; overflow: hidden; ${sceneGuard} }\n` +
            `html[data-vibe="${cv}"] #${cv}-bg { display: block; }\n` +
            `#${cv}-bg .cs-layer { position: absolute; inset: 0; }\n` +
            sceneCssClean;
          if (html.includes(bgAnchor) && !html.includes(`id="${cv}-bg"`)) {
            html = html.replace(bgAnchor, `${bgAnchor}\n<div id="${cv}-bg" aria-hidden="true"><div class="cs-layer cs-1"></div><div class="cs-layer cs-2"></div><div class="cs-layer cs-3"></div></div>`);
            applied.push('custom-scene');
          } else if (!html.includes(bgAnchor)) {
            warnings.push('Skeleton drift: scene-div anchor not found for custom vibe');
            sceneCss = '';
          }
        } else if (customBlock.sceneCss) {
          warnings.push('custom scene CSS rejected by sanitizer — using gradient backdrop');
        }
      }
      if (html.includes('</style>')) {
        html = html.replace('</style>', `\n/* ── CUSTOM VIBE: ${cv} (generated) ── */\n${block}\n${sceneOff}\n${sceneCss}\n</style>`);
        applied.push('custom-css');
      } else warnings.push('Skeleton drift: </style> not found for custom vibe');
      // b) register the switcher button (after the last built-in one) if not present.
      // Guard on `data-vibe="<cv>">` (button) so it doesn't match the CSS selectors
      // we just spliced (which read `data-vibe="<cv>"]`).
      if (!new RegExp(`data-vibe="${cv}">`).test(html)) {
        const label = String(customBlock.label || cv).replace(/[<>&"]/g, '').slice(0, 24) || cv;
        const btnRe = /(<button[^>]*class="vibe-btn"[^>]*data-vibe="ocean"[^>]*>[^<]*<\/button>)/i;
        if (btnRe.test(html)) {
          html = html.replace(btnRe, `$1\n  <button type="button" class="vibe-btn" data-vibe="${cv}">${label}</button>`);
          applied.push('custom-btn');
        } else warnings.push('Skeleton drift: vibe-btn anchor not found for custom vibe');
      }
    }
  }

  // 2b. Re-scope the theme override emitted by mergeQubicTheme to the world we are activating.
  // mergeQubicTheme runs first and cannot know the matched world, so it stamps its best guess
  // (the skeleton default) on the <style> tag. Rewriting both the stamp and the selector keeps
  // the tweak on exactly one world — every other world falls back to its own literals.
  {
    const re = /(<style data-qubic-theme-override="1" data-vibe-scope=")[a-z0-9_-]*("\s*>\s*html\[data-vibe=")[a-z0-9_-]*("\])/;
    if (re.test(html)) {
      html = html.replace(re, `$1${chosen}$2${chosen}$3`);
      applied.push('theme-override-scope');
    }
  }

  // 3. default vibe shown on load: `let current = 'arcade';`
  {
    const re = /(let current = ')[a-z0-9_-]+(';)/i;
    if (re.test(html)) { html = html.replace(re, `$1${chosen}$2`); applied.push('default-vibe'); }
    else warnings.push('Skeleton drift: default vibe (let current) not found');
  }

  // 3b. Persist the one onboarding hero tuple in the runtime. It is supplied only
  // when the matched world is active, so every other curated world keeps its own hero.
  {
    const hasHeroOverride = Array.isArray(heroOverride);
    const hero = hasHeroOverride ? normalizeQubicHeroTuple(heroOverride) : null;
    const worldRe = /const MATCHED_HERO_WORLD = (?:null|'[^']*');/;
    const heroRe = /const MATCHED_HERO = (?:null|\[[^;]*\]);/;
    if (worldRe.test(html) && heroRe.test(html)) {
      html = html
        .replace(worldRe, `const MATCHED_HERO_WORLD = ${hasHeroOverride ? `'${chosen}'` : 'null'};`)
        .replace(heroRe, `const MATCHED_HERO = ${hasHeroOverride ? JSON.stringify(hero) : 'null'};`);
      if (hasHeroOverride) applied.push('hero-override');
    } else warnings.push('Skeleton drift: matched hero constants not found');

    // 3c. Generated hero IMAGE (transparent PNG of the player's object). Overrides the emoji
    // hero when present; the emoji tuple above stays as the automatic fallback if generation
    // failed. Only a validated data:image URI is accepted — never raw markup — and it's only
    // wired when the hero override itself is active (the matched world).
    const heroImgRe = /const MATCHED_HERO_IMAGE = (?:null|'[^']*'|"[^"]*");/;
    const safeHeroImage = (hasHeroOverride && typeof heroImage === 'string'
      && /^data:image\/(png|jpeg|webp|gif);base64,[a-z0-9+/=]+$/i.test(heroImage.trim()))
      ? heroImage.trim()
      : null;
    if (heroImgRe.test(html)) {
      html = html.replace(heroImgRe, `const MATCHED_HERO_IMAGE = ${safeHeroImage ? `'${safeHeroImage}'` : 'null'};`);
      if (safeHeroImage) applied.push('hero-image');
    } else warnings.push('Skeleton drift: MATCHED_HERO_IMAGE constant not found');
  }

  // 4. restrict VALID (gates localStorage restore) to the visible set
  {
    const re = /(const VALID = )\[[^\]]*\](;)/;
    if (re.test(html)) {
      html = html.replace(re, `$1[${visible.map((v) => `'${v}'`).join(', ')}]$2`);
      applied.push('valid');
    } else warnings.push('Skeleton drift: VALID array not found');
  }

  // 5. reveal / hide / INJECT built-in switcher buttons for the visible set. The skeleton
  // only hardcodes buttons for a handful of worlds (arcade/cosmos/ocean/bowling/golf), but
  // the match model can land on any of the 60+ curated worlds. When the matched world has
  // NO button in the skeleton (e.g. Underworld, Crystal Cave, Castle Kingdom), the old
  // reveal-only loop injected nothing — so the player saw just the "Vibe" label + "Arcade",
  // their world rendered on load with no way to name or return to it, and toggling to Arcade
  // stranded them ("if I switch to arcade I can't go back to my world"). Inject a labelled
  // button (from QUBIC_WORLD_LIBRARY) for any visible world the skeleton is missing.
  for (const v of QUBIC_BUILTIN_VIBES) {
    const showRe = new RegExp(`(<button[^>]*class="vibe-btn"[^>]*data-vibe="${v}")\\s+hidden(\\s*>)`, 'i');
    const hideRe = new RegExp(`(<button[^>]*class="vibe-btn"[^>]*data-vibe="${v}")(\\s*>)`, 'i');
    const existsRe = new RegExp(`data-vibe="${v}">`);
    if (visible.includes(v)) {
      if (showRe.test(html)) {
        html = html.replace(showRe, '$1$2'); applied.push(`show-${v}`);
        // Rename the revealed button to the user's words when this is the matched world.
        if (v === chosen && chosenLabel) {
          const textRe = new RegExp(`(<button[^>]*class="vibe-btn"[^>]*data-vibe="${v}"[^>]*>)[^<]*(</button>)`, 'i');
          if (textRe.test(html)) { html = html.replace(textRe, `$1${chosenLabel}$2`); applied.push(`relabel-${v}`); }
        }
      } else if (v !== 'arcade' && !existsRe.test(html)) {
        // no button in the skeleton for this matched world — inject one right after Arcade
        // so the switcher reads "Vibe · <World> · Arcade" and toggles both ways.
        const label = (v === chosen && chosenLabel)
          || String(QUBIC_WORLD_LIBRARY[v] || v).replace(/[<>&"]/g, '').slice(0, 24) || v;
        const anchorRe = /(<button[^>]*class="vibe-btn"[^>]*data-vibe="arcade"[^>]*>[^<]*<\/button>)/i;
        if (anchorRe.test(html)) {
          html = html.replace(anchorRe, `$1\n  <button type="button" class="vibe-btn" data-vibe="${v}">${label}</button>`);
          applied.push(`inject-${v}`);
        } else warnings.push(`Skeleton drift: cannot inject switcher button for ${v}`);
      }
    } else if (hideRe.test(html)) {
      html = html.replace(hideRe, '$1 hidden$2'); applied.push(`hide-${v}`);
    }
  }

  return { html, applied, warnings };
}

// Whitelisted CSS-var keys used for flat-shape detection and structural validation (A1, A3)
export const QUBIC_THEME_DETECT_KEYS = new Set(['bg', 'bg_secondary', 'text_color', 'p1_color', 'p2_color', 'cell_bg', 'cell_border', 'win_color', 'font', 'mark_p1', 'mark_p2', 'theme_default']);

export function isQubicThemeBuild(content) {
  if (!content) return false;
  const firstBrace = content.indexOf('{');
  const lastBrace = content.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace <= firstBrace) return false;
  try {
    const parsed = JSON.parse(content.slice(firstBrace, lastBrace + 1));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false;

    // Wrapped shape: { project: "qubic", theme: {...} }
    if (parsed.theme && typeof parsed.theme === 'object' && !Array.isArray(parsed.theme)) return true;

    // Flat shape detection — false-positive guard: real prompts have `prompt` or `content` text fields
    // Note: `description` is legitimate theme metadata and must NOT be excluded here
    if (parsed.prompt !== undefined || parsed.content !== undefined) return false;

    // Two or more whitelisted CSS-var keys present = flat themed-build payload
    let keyCount = 0;
    for (const k of Object.keys(parsed)) {
      if (QUBIC_THEME_DETECT_KEYS.has(k)) keyCount++;
    }
    return keyCount >= 2;
  } catch {
    return false;
  }
}

// Normalize a flat or wrapped theme payload to the shape expected by /api/qubic/build-from-theme.
// executeQubicThemedBuild expects row.content to parse as {project: string, theme: object} —
// the endpoint requires both fields. Returns original content if already in correct shape.
// ALWAYS clones via JSON round-trip before wrapping — never mutates the original object.
export function _normalizeQubicThemeContent(content) {
  if (!content) return content;
  const firstBrace = content.indexOf('{');
  const lastBrace = content.lastIndexOf('}');
  if (firstBrace === -1 || lastBrace <= firstBrace) return content;
  let parsed;
  try { parsed = JSON.parse(content.slice(firstBrace, lastBrace + 1)); } catch { return content; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return content;
  // Already wrapped — input matches expected shape, pass through unchanged
  if (parsed.project && parsed.theme && typeof parsed.theme === 'object' && !Array.isArray(parsed.theme)) return content;
  // Flat shape — clone before wrapping (never mutate original)
  const cloned = JSON.parse(JSON.stringify(parsed));
  return JSON.stringify({ project: 'qubic', theme: cloned });
}
