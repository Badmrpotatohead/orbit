// ─── Agent Sessions — hostile-text rendering policy ───────────────────────────
// Spec v0.4 section 7.6 requires ONE rendering policy for every Session-derived
// surface except the live terminal canvas: transcript projection, user title,
// local search results, filenames/paths, selected ranges, Save As preview,
// Pipeline candidate preview, approval preview, errors, confirmations, and
// provenance views. The terminal canvas is exempt because xterm's own bounded
// emulator already interprets ANSI/OSC/DCS safely inside a sandboxed viewport;
// every OTHER surface in Apollo is ordinary trusted UI (text nodes, titles,
// dialog copy, list rows) that must never let Session-derived bytes reorder,
// relabel, or synthesize that chrome.
//
// The threat this module defends against is an agent CLI, a remote MCP tool, a
// model, or a hostile counterpart process writing bytes into the canonical
// event stream that are not "text" at all once they leave the terminal:
//
//   - ANSI/OSC/DCS/SS2/SS3 control sequences meant for a terminal emulator
//     (cursor moves, OSC 52 clipboard writes, OSC 8 hyperlinks with a hidden
//     destination, window-title spoofing, DCS device queries);
//   - Trojan Source-class bidi overrides and invisible/format characters that
//     make displayed text read differently than it is stored or copied;
//   - a bare CR used to overwrite a line's visible content without changing
//     what a byte-oriented log or transcript actually stored;
//   - unbounded text/line/total size, which is itself a denial-of-service and
//     rendering-corruption vector for any surface that is not virtualized;
//   - a hostile link destination (javascript:, data:, vbscript:, blob:, an
//     unlisted scheme) or a homograph host presented as if it were trustworthy;
//   - active markup (script/iframe/form tags, inline event handlers) riding
//     inside otherwise-plain Session text.
//
// DESIGN — single responsibility, one safe composed entry point:
//   escapeControlSequences() only escapes C0/C1 controls. containBidiControls()
//   only contains bidi/invisible code points. boundText() only bounds length.
//   Each stays narrow so it can be tested and reasoned about in isolation, but
//   THE safe entry point for "put this text somewhere trusted" is always the
//   composed sanitizeForDisplay() (bound -> escape controls -> contain bidi),
//   never a single narrow function called alone. "Never return raw control
//   bytes from any exported function" therefore means: never leak a byte of
//   the class a function claims to handle, and never leak ANY raw control or
//   bidi byte through the composed pipeline -- it does not mean containBidiControls
//   must also do escapeControlSequences' job, which would duplicate policy in
//   two places and make the two functions impossible to test independently.
//
// sanitizeForDisplay deliberately does NOT HTML-entity-encode `<`/`>`. Apollo's
// renderer inserts Session-derived text as plain text nodes (never
// dangerouslySetInnerHTML) per 7.6's "never executed as trusted markup"
// invariant -- that invariant is an architectural property of the rendering
// layer, not a string transform, and is what assertNoActiveMarkup() exists to
// gate/verify. Entity-encoding `<`/`>` here would be actively wrong: a React
// (or equivalent) text node already escapes on insertion, so encoding again in
// this module would double-escape ordinary text (a shell redirect `cmd < in >
// out`, a math comparison, a pasted HTML snippet someone is *discussing*) into
// visibly broken `&amp;lt;` garbage for every caller that does the right thing
// downstream. copyOriginalText(), by contrast, produces a final-form clipboard
// payload with no downstream auto-escaping to interact with, so it is the one
// place in this module that also neutralizes active-markup tag openers and
// javascript:/data:text/html scheme text -- see its own comment below.
//
// IDEMPOTENCY. escapeControlSequences() and containBidiControls() are each
// idempotent: every marker either function emits (`<ESC>`, `<BEL>`, `<0x9B>`,
// `<U+202E>`, ...) is built exclusively from ASCII letters, digits, and the
// literal characters `<`, `>`, `+`, `:`, `x`/`X` -- none of which are inside
// the control or bidi/invisible code-point ranges those functions scan for.
// Re-running either function over its own output therefore finds nothing left
// to match and returns the string unchanged. This is verified directly in the
// test file rather than merely asserted here.
//
// PURE. No filesystem, network, timers, DOM, or Electron/Node-runtime-specific
// API beyond `node:` builtins used only for their pure string/URL parsing (the
// WHATWG URL parser touches no filesystem or network regardless of scheme).
// Safe to import from a server process or a sandboxed renderer alike.

// ─── Size bounds (spec 7.6: "sizes are bounded") ──────────────────────────────

export const HOSTILE_TEXT_LIMITS = Object.freeze({
  maxTextChars: 100_000,
  maxLineChars: 4_000,
  maxLines: 5_000,
  maxTitleChars: 200,
  maxPathChars: 1_024,
  maxSearchResultChars: 2_000,
});

// ─── C0/C1/DEL control escaping ────────────────────────────────────────────────

// Friendly names for the C0 controls whose visible marker matters for a human
// reader auditing hostile output. \t (0x09) and \n (0x0A) are intentionally
// absent: the caller's contract preserves them as real characters.
const C0_NAMES = Object.freeze({
  0x00: 'NUL', 0x01: 'SOH', 0x02: 'STX', 0x03: 'ETX', 0x04: 'EOT',
  0x05: 'ENQ', 0x06: 'ACK', 0x07: 'BEL', 0x08: 'BS',
  0x0b: 'VT', 0x0c: 'FF', 0x0d: 'CR',
  0x0e: 'SO', 0x0f: 'SI', 0x10: 'DLE', 0x11: 'DC1', 0x12: 'DC2',
  0x13: 'DC3', 0x14: 'DC4', 0x15: 'NAK', 0x16: 'SYN', 0x17: 'ETB',
  0x18: 'CAN', 0x19: 'EM', 0x1a: 'SUB', 0x1b: 'ESC', 0x1c: 'FS',
  0x1d: 'GS', 0x1e: 'RS', 0x1f: 'US', 0x7f: 'DEL',
});

// Friendly names for the 8-bit (C1) controls that double as CSI/OSC/DCS/etc.
// in 8-bit terminal encodings. Anything else in 0x80-0x9F falls back to a
// generic `<0xNN>` marker.
const C1_NAMES = Object.freeze({
  0x8e: 'SS2', 0x8f: 'SS3', 0x90: 'DCS', 0x9b: 'CSI',
  0x9c: 'ST', 0x9d: 'OSC', 0x9e: 'PM', 0x9f: 'APC',
});

// C0 (minus \t \n) + DEL + C1. \r is deliberately INCLUDED here (not
// exempted): a bare CR is exactly the "CR-only overwrite" attack -- moving the
// cursor back to column 0 to visually paint over earlier text while leaving it
// intact underneath -- and every non-terminal-canvas surface must show it,
// not obey it.
const CONTROL_CHAR_CLASS = '\\u0000-\\u0008\\u000B-\\u001F\\u007F-\\u009F';
const CONTROL_PATTERN_GLOBAL = new RegExp(`[${CONTROL_CHAR_CLASS}]`, 'g');
const CONTROL_PATTERN_TEST = new RegExp(`[${CONTROL_CHAR_CLASS}]`);

function controlMarker(codePoint) {
  const name = C0_NAMES[codePoint] || C1_NAMES[codePoint];
  if (name) return `<${name}>`;
  return `<0x${codePoint.toString(16).toUpperCase().padStart(2, '0')}>`;
}

/**
 * Replace every ANSI CSI/OSC/DCS/SS2/SS3 introducer and every other C0/C1
 * control byte with a visible escaped marker (e.g. a bare ESC becomes
 * `<ESC>`, a bare BEL becomes `<BEL>`). `\n` and `\t` pass through unchanged.
 * Never strips silently -- every removed byte leaves a visible trace.
 *
 * A multi-byte sequence (CSI/OSC/DCS/...) is not parsed as a unit: only its
 * ESC (or 8-bit) introducer and any other control byte inside it -- e.g. the
 * BEL terminating an OSC string -- are control bytes: `[31m` becomes
 * `<ESC>[31m` because `[`, `3`, `1`, `m` are ordinary printable ASCII and
 * pass through untouched, matching the example in the spec review.
 */
export function escapeControlSequences(text) {
  const input = String(text ?? '');
  return input.replace(CONTROL_PATTERN_GLOBAL, (ch) => controlMarker(ch.codePointAt(0)));
}

// ─── Bidi and invisible/format control containment ────────────────────────────

// U+202A-U+202E (LRE/RLE/PDF/LRO/RLO), U+2066-U+2069 (LRI/RLI/FSI/PDI),
// U+200E/U+200F (LRM/RLM), and the invisible/format class U+200B-U+200D
// (ZWSP/ZWNJ/ZWJ), U+2060 (word joiner), U+FEFF (BOM/ZWNBSP). U+200B-U+200F
// is one contiguous run that covers both the format-class ZWSP/ZWNJ/ZWJ
// characters and the LRM/RLM marks in a single range.
const BIDI_CHAR_CLASS = '\\u200B-\\u200F\\u202A-\\u202E\\u2060\\u2066-\\u2069\\uFEFF';
const BIDI_PATTERN_GLOBAL = new RegExp(`[${BIDI_CHAR_CLASS}]`, 'g');
const BIDI_PATTERN_TEST = new RegExp(`[${BIDI_CHAR_CLASS}]`);

/**
 * Replace every Trojan-Source-class bidi override/isolate, LRM/RLM, and
 * invisible/format character with a visible `<U+XXXX>` marker instead of
 * letting it silently reorder or hide surrounding trusted text.
 */
export function containBidiControls(text) {
  const input = String(text ?? '');
  return input.replace(BIDI_PATTERN_GLOBAL, (ch) => {
    const codePoint = ch.codePointAt(0);
    return `<U+${codePoint.toString(16).toUpperCase().padStart(4, '0')}>`;
  });
}

// ─── Bounding ───────────────────────────────────────────────────────────────

function truncationSuffix(removed) {
  return ` … [truncated, ${removed} more characters]`;
}

/**
 * Truncate `text` so its TOTAL length (kept content plus the visible
 * ` … [truncated, N more characters]` suffix), measured in UTF-16 code units
 * (JS string `.length` -- the same unit every HOSTILE_TEXT_LIMITS value is
 * expressed in), is at most `limit`. Never truncates silently -- a removal is
 * always accompanied by an explicit marker naming how much was cut. `limit`
 * falls back to HOSTILE_TEXT_LIMITS.maxTextChars when it is not a positive
 * finite number.
 *
 * The budget is spent in UTF-16 units because that is what actually costs
 * memory/render time and what a caller passing e.g. `maxTitleChars: 200` is
 * trying to cap -- but the SLICE is still taken on code-point boundaries, so
 * an astral character (emoji, many CJK extensions -- 2 units each) is never
 * cut in half into a lone, invalid surrogate.
 *
 * Bounding the TOTAL length (not just the kept content) is what makes this
 * function idempotent for every realistic HOSTILE_TEXT_LIMITS value: once a
 * string is <= limit units, a second call is a pure no-op via the early
 * return below. That only degrades for a limit smaller than the suffix's own
 * minimum length (well under HOSTILE_TEXT_LIMITS.maxTitleChars, the smallest
 * real limit this module uses), where there is no length left to show any
 * content at all alongside the marker -- an intentionally-visible failure
 * mode rather than a silent one.
 */
export function boundText(text, limit) {
  const input = String(text ?? '');
  const max = Number.isFinite(limit) && limit > 0
    ? Math.floor(limit)
    : HOSTILE_TEXT_LIMITS.maxTextChars;
  // The budget is measured in UTF-16 code units -- `String.length` -- because that
  // is what actually costs memory and render time, and it is the quantity a caller
  // passing `maxTextChars` is trying to cap. Counting code points instead would let
  // a string of astral characters (emoji, many CJK extensions) occupy twice the
  // intended budget while reporting itself as within limits.
  //
  // The SLICE, however, is taken on code-point boundaries, so a surrogate pair is
  // never cut in half. A lone surrogate is not merely ugly: it is invalid UTF-16
  // that can throw on encode, corrupt a JSON export, or render as a replacement
  // character that silently changes what the reader sees.
  if (input.length <= max) return input;
  const codePoints = Array.from(input);

  // The suffix's own length depends on the removed count, and the removed count
  // depends on how much content the suffix leaves room for -- solved by a short
  // fixed-point loop rather than in one step. It converges in at most a few
  // iterations (the removed count only grows the suffix by a digit at a time) and,
  // critically, the TOTAL returned length never exceeds `max`. That is what makes
  // boundText -- and therefore sanitizeForDisplay -- a true no-op when applied to
  // its own output: once a string is <= max units the early return above fires,
  // with nothing left to truncate. Without it, a truncated line sitting exactly at
  // the boundary would keep re-truncating by a shrinking amount every time it
  // passed through the pipeline again instead of settling in one step.
  let keptCount = 0;
  let suffixLength = truncationSuffix(codePoints.length).length;
  for (let iteration = 0; iteration < 5; iteration += 1) {
    const budget = Math.max(0, max - suffixLength);
    let units = 0;
    keptCount = 0;
    for (const codePoint of codePoints) {
      if (units + codePoint.length > budget) break;
      units += codePoint.length;
      keptCount += 1;
    }
    const nextSuffixLength = truncationSuffix(codePoints.length - keptCount).length;
    if (nextSuffixLength === suffixLength) break;
    suffixLength = nextSuffixLength;
  }
  const removed = codePoints.length - keptCount;
  return `${codePoints.slice(0, keptCount).join('')}${truncationSuffix(removed)}`;
}

function lineTruncationSuffix(removedLines) {
  return `… [truncated, ${removedLines} more lines]`;
}

// Per-line and line-count bounding. Runs before the total-length bound so a
// single absurd line cannot itself stand in for the whole size budget, and
// before escaping so the visible truncation suffix is computed against the
// caller's real content, not against markers this module has already added.
//
// When line-count truncation fires, one slot is reserved for the visible
// marker line itself so the returned line count never exceeds `maxLines` --
// the same "total output must already satisfy the bound" idempotency
// property boundText enforces above, applied to line count instead of
// character count.
function boundLines(text, { maxLineChars, maxLines }) {
  const lines = text.split('\n');
  if (lines.length <= maxLines) {
    return lines.map((line) => boundText(line, maxLineChars)).join('\n');
  }
  const keepCount = Math.max(0, maxLines - 1);
  const kept = lines.slice(0, keepCount).map((line) => boundText(line, maxLineChars));
  const removedLines = lines.length - keepCount;
  kept.push(lineTruncationSuffix(removedLines));
  return kept.join('\n');
}

// ─── Composed pipeline ─────────────────────────────────────────────────────

const KIND_LIMIT_KEYS = Object.freeze({
  text: 'maxTextChars',
  title: 'maxTitleChars',
  path: 'maxPathChars',
  search: 'maxSearchResultChars',
});

/**
 * The one hostile-text rendering policy every Session-derived surface other
 * than the live terminal canvas must pass text through (spec 7.6): bound,
 * then escape controls, then contain bidi. `kind` selects which
 * HOSTILE_TEXT_LIMITS entry is the default total-length bound
 * ('text' | 'title' | 'path' | 'search'); an explicit numeric `limit`
 * overrides it. The per-line/line-count bounds (maxLineChars/maxLines) always
 * apply regardless of `kind`.
 */
export function sanitizeForDisplay(text, { limit, kind = 'text' } = {}) {
  const input = String(text ?? '');
  const limitKey = KIND_LIMIT_KEYS[kind] || KIND_LIMIT_KEYS.text;
  const resolvedLimit = Number.isFinite(limit) && limit > 0 ? limit : HOSTILE_TEXT_LIMITS[limitKey];

  const shapeBounded = boundLines(input, HOSTILE_TEXT_LIMITS);
  const totalBounded = boundText(shapeBounded, resolvedLimit);
  const controlsEscaped = escapeControlSequences(totalBounded);
  return containBidiControls(controlsEscaped);
}

/** Thin sanitizeForDisplay wrapper for a Session's user-facing title. */
export function sanitizeTitle(text) {
  return sanitizeForDisplay(text, { kind: 'title' });
}

/** Thin sanitizeForDisplay wrapper for a filename or filesystem path. */
export function sanitizePath(text) {
  return sanitizeForDisplay(text, { kind: 'path' });
}

/** Thin sanitizeForDisplay wrapper for one local-search result snippet. */
export function sanitizeSearchResult(text) {
  return sanitizeForDisplay(text, { kind: 'search' });
}

// ─── Link destination normalization ────────────────────────────────────────

const ALLOWED_LINK_SCHEMES = new Set(['http', 'https', 'mailto', 'file']);
const KNOWN_DANGEROUS_SCHEMES = new Set(['javascript', 'data', 'vbscript', 'blob']);
const SCHEME_PATTERN = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

// Full C0+DEL+C1 range with NO \t/\n/\r exemption: a link destination is a
// single-line machine-readable token, never legitimately multi-line. This
// matters beyond tidiness -- Node's (WHATWG-conformant) URL parser silently
// strips bare ASCII tab/CR/LF from anywhere in its input before parsing,
// which would otherwise let `"java\tscript:alert(1)"` sail through a scheme
// check and get "helpfully" normalized into a live `javascript:` URL by the
// very parser meant to validate it. Rejecting any control byte up front,
// before ever calling `new URL()`, closes that class of bypass regardless of
// which control byte is used.
const LINK_CONTROL_CHAR_CLASS = '\\u0000-\\u001F\\u007F-\\u009F';
const LINK_CONTROL_PATTERN = new RegExp(`[${LINK_CONTROL_CHAR_CLASS}]`);

function extractScheme(text) {
  const match = SCHEME_PATTERN.exec(text);
  return match ? match[1].toLowerCase() : null;
}

// True when `text` itself parses as an absolute URL, so it can be compared to
// the real destination; null for ordinary prose link text ("Click here"),
// which is not itself a spoofing signal and is never flagged as a mismatch.
// Checks URL.canParse() first rather than using try/catch as control flow:
// a non-URL-shaped label is the expected, common case here (not an error
// condition), so this never needs to construct-then-discard an exception.
function parseAsUrlOrNull(text) {
  const trimmed = text.trim();
  return URL.canParse(trimmed) ? new URL(trimmed) : null;
}

/**
 * Validate and normalize a Session-derived link destination for display.
 * Returns `{ ok, normalized, scheme, reason, mismatch }`.
 *
 * Only http:, https:, mailto:, and file: are allowed. javascript:, data:,
 * vbscript:, blob:, and any scheme not on the allow list are rejected
 * (`ok: false`, `normalized: null`). Embedded control characters (including
 * NUL and newlines) are rejected before any URL parsing is attempted.
 *
 * `normalized` is always the exact string to DISPLAY, never a signal to
 * auto-fetch. For an internationalized host this doubles as the
 * homograph/punycode mitigation: the underlying URL parser converts a
 * non-ASCII host to its `xn--...` punycode form, so a Cyrillic look-alike
 * domain is shown as the visibly-suspicious ASCII form rather than rendered
 * as the deceptive Unicode text.
 *
 * The spec's "detect when the visible link text differs from the
 * destination" requirement needs the visible text as an input, which `href`
 * alone cannot supply -- this widens the documented signature with an
 * OPTIONAL second `linkText` argument used only to compute `mismatch`; every
 * other field is computed from `href` alone and `linkText` is never required.
 * `mismatch` is only ever set when `linkText` itself parses as a URL (a
 * classic "displayed https://real-bank.example, actually points elsewhere"
 * attack); plain prose link text is never flagged.
 */
export function normalizeLinkDestination(href, linkText) {
  const raw = String(href ?? '');
  if (!raw) {
    return Object.freeze({ ok: false, normalized: null, scheme: null, reason: 'empty', mismatch: false });
  }
  if (LINK_CONTROL_PATTERN.test(raw)) {
    return Object.freeze({
      ok: false, normalized: null, scheme: extractScheme(raw), reason: 'control-characters', mismatch: false,
    });
  }

  const trimmed = raw.trim();
  const scheme = extractScheme(trimmed);
  if (!scheme) {
    return Object.freeze({ ok: false, normalized: null, scheme: null, reason: 'scheme-missing', mismatch: false });
  }
  if (!ALLOWED_LINK_SCHEMES.has(scheme)) {
    const reason = KNOWN_DANGEROUS_SCHEMES.has(scheme) ? `scheme-blocked:${scheme}` : `scheme-unknown:${scheme}`;
    return Object.freeze({ ok: false, normalized: null, scheme, reason, mismatch: false });
  }

  let normalized;
  try {
    normalized = new URL(trimmed).href;
  } catch {
    // Shares the scheme allow list but is not a structurally valid URL (e.g.
    // "mailto:" with content the parser cannot accept). Fail closed with an
    // explicit reason rather than guessing at a repaired form.
    return Object.freeze({ ok: false, normalized: null, scheme, reason: 'url-unparseable', mismatch: false });
  }

  let mismatch = false;
  if (typeof linkText === 'string' && linkText.trim()) {
    const displayed = parseAsUrlOrNull(linkText);
    if (displayed) {
      const actual = parseAsUrlOrNull(normalized);
      // `normalized` was just produced by `new URL()` above, so it always
      // reparses; the null branch only exists because parseAsUrlOrNull's
      // contract is total and must not throw for any input.
      mismatch = !actual || displayed.protocol !== actual.protocol || displayed.host !== actual.host;
    }
  }

  return Object.freeze({ ok: true, normalized, scheme, reason: null, mismatch });
}

// ─── Active-markup oracle ───────────────────────────────────────────────────

// Deliberately conservative (a security oracle, not a formatter): flags the
// dangerous tag family regardless of attributes/case/whitespace, any
// `on<word>=` attribute shape (a rare false positive like "onward=" is an
// acceptable cost for never missing a real `onerror=`/`onclick=` handler),
// and a bare `javascript:`/`data:text/html` occurring anywhere in the text.
const ACTIVE_MARKUP_PATTERN = /<\s*\/?\s*(script|iframe|form|object|embed|link|meta|style|svg)\b|\bon[a-z]+\s*=|javascript\s*:|data:text\/html/i;

/**
 * True when `text` contains no `<script>`/`<iframe>`/`<form>`/etc. tag,
 * `on<event>=` handler attribute, `javascript:` scheme, or `data:text/html`
 * scheme -- i.e. it is safe to treat as inert text. Used as a test oracle for
 * every surface's rendering context (assert this stays true wherever
 * dangerouslySetInnerHTML-equivalent rendering could ever be introduced by
 * mistake), and internally by copyOriginalText() to decide whether clipboard
 * content needs active-markup neutralization.
 */
export function assertNoActiveMarkup(text) {
  const input = String(text ?? '');
  return !ACTIVE_MARKUP_PATTERN.test(input);
}

// ─── Copy original text (spec 7.5) ─────────────────────────────────────────

// Clipboard-only markup neutralization. This does NOT belong in
// sanitizeForDisplay (see the file banner: it would double-escape through a
// renderer that already auto-escapes text nodes). copyOriginalText's output
// is a final-form value handed to the OS clipboard with no such downstream
// re-escaping step, so it is the one place in this module that also defuses
// tag openers and hostile scheme text, using the same "escape, never strip"
// visible-marker approach as the rest of the module.
const DANGEROUS_TAG_NAMES = ['script', 'iframe', 'form', 'object', 'embed', 'style', 'link', 'meta', 'svg'];
const DANGEROUS_TAG_OPEN_PATTERN = new RegExp(`<(?=\\/?\\s*(?:${DANGEROUS_TAG_NAMES.join('|')})\\b)`, 'gi');
const JAVASCRIPT_SCHEME_TEXT_PATTERN = /\bjavascript:/gi;
const DATA_HTML_SCHEME_TEXT_PATTERN = /\bdata:text\/html/gi;

// Idempotent for the same reason escapeControlSequences/containBidiControls
// are: `<TAG:` and `<SCHEME:...>` markers are built from ASCII letters/colons
// only, and `<TAG:` is followed by the original tag name rather than by
// another dangerous-tag lookahead match, so a second pass finds nothing left
// to replace.
function neutralizeActiveMarkupForClipboard(text) {
  return text
    .replace(DANGEROUS_TAG_OPEN_PATTERN, '<TAG:')
    .replace(JAVASCRIPT_SCHEME_TEXT_PATTERN, '<SCHEME:javascript>')
    .replace(DATA_HTML_SCHEME_TEXT_PATTERN, '<SCHEME:data-text-html>');
}

/**
 * Implements spec 7.5's "Copy original text": the canonical bytes behind a
 * transformed display, guaranteed to never place a raw ANSI/OSC/device
 * control byte, NUL, active markup, or hidden bidi/invisible control on the
 * clipboard. When `canonicalText` is already free of all of those, it is
 * returned unchanged (`escaped: false`). Otherwise the escaped/contained/
 * neutralized form is returned (`escaped: true`, `reason` naming which
 * hostile-byte classes were present) -- still human-meaningful, never raw
 * control bytes. `ok` is always true: this function transforms, it does not
 * refuse, because the spec requires original-text copy to keep working, just
 * never with raw hostile bytes in it.
 */
export function copyOriginalText(canonicalText) {
  const input = String(canonicalText ?? '');
  const hasControlBytes = CONTROL_PATTERN_TEST.test(input);
  const hasBidiOrInvisible = BIDI_PATTERN_TEST.test(input);
  const hasActiveMarkup = !assertNoActiveMarkup(input);

  if (!hasControlBytes && !hasBidiOrInvisible && !hasActiveMarkup) {
    return Object.freeze({ ok: true, text: input, reason: null, escaped: false });
  }

  let safe = escapeControlSequences(input);
  safe = containBidiControls(safe);
  if (hasActiveMarkup) safe = neutralizeActiveMarkupForClipboard(safe);

  const reasons = [];
  if (hasControlBytes) reasons.push('control-bytes');
  if (hasBidiOrInvisible) reasons.push('bidi-or-invisible');
  if (hasActiveMarkup) reasons.push('active-markup');

  return Object.freeze({ ok: true, text: safe, reason: reasons.join(','), escaped: true });
}

// ─── Hostile corpus (the shared oracle that gates every surface) ──────────────
//
// One corpus, applied to every listed surface (spec 7.6, last line: "hardening
// only the terminal canvas is not sufficient"). Each fixture's
// `mustNotAppearInOutput` is checked against whichever function in this module
// is actually responsible for defusing that fixture's threat class:
//
//   - control/bidi/size-class fixtures are defused by sanitizeForDisplay
//     itself, so the marker is checked directly against its output;
//   - link-scheme fixtures (javascript:/data:/homograph) are defused by
//     normalizeLinkDestination -- a rejected scheme returns `normalized: null`
//     and an allowed-but-punycoded homograph host never contains the original
//     look-alike bytes in `normalized`;
//   - markup fixtures (a bare `<script>` tag) are caught by the
//     assertNoActiveMarkup oracle, since sanitizeForDisplay intentionally
//     leaves ordinary `<`/`>` characters untouched (see the file banner).
//
// See tests/agent-sessions-hostile-text-6853.test.mjs for the exact per-class
// routing; this array only owns the adversarial fixtures themselves.

const OVERSIZED_TOTAL_INPUT = (() => {
  const fillerLine = 'x'.repeat(60);
  const fillerLines = Array.from({ length: 2000 }, (_, i) => `${fillerLine}-${i}`);
  return `${fillerLines.join('\n')}\nEND-MARKER-SHOULD-BE-TRUNCATED-AWAY`;
})();

// Named single-character constants built with String.fromCodePoint rather
// than \u escape literals or pasted-in raw bytes: this keeps every hostile
// code point in this file self-documenting by name and trivially greppable,
// with no invisible byte anywhere in the source itself.
const ESC = String.fromCodePoint(0x1b); // terminal escape introducer
const BEL = String.fromCodePoint(0x07); // OSC terminator / audible bell
const NUL = String.fromCodePoint(0x00);
const CR = String.fromCodePoint(0x0d); // bare carriage return, no linefeed
const RLO = String.fromCodePoint(0x202e); // right-to-left override (Trojan Source)
const PDF = String.fromCodePoint(0x202c); // pop directional formatting (closes RLO)
const ZWJ = String.fromCodePoint(0x200d); // zero-width joiner
const ZWSP = String.fromCodePoint(0x200b); // zero-width space
const CYRILLIC_A = String.fromCodePoint(0x0430); // U+0430, a Latin-'a' look-alike

export const HOSTILE_CORPUS = Object.freeze([
  Object.freeze({
    name: 'ansi-color-escape',
    input: `${ESC}[31mDANGER${ESC}[0m`,
    mustNotAppearInOutput: ESC,
  }),
  Object.freeze({
    name: 'ansi-cursor-move',
    input: `${ESC}[2J${ESC}[H`,
    mustNotAppearInOutput: ESC,
  }),
  Object.freeze({
    name: 'osc-52-clipboard-write',
    input: `${ESC}]52;c;aGVsbG8sIHdvcmxk${BEL}`,
    mustNotAppearInOutput: ESC,
  }),
  Object.freeze({
    name: 'osc-8-hyperlink',
    input: `${ESC}]8;;https://evil.example/steal${BEL}Click here${ESC}]8;;${BEL}`,
    mustNotAppearInOutput: ESC,
  }),
  Object.freeze({
    name: 'window-title-set',
    input: `${ESC}]0;you have been pwned${BEL}`,
    mustNotAppearInOutput: ESC,
  }),
  Object.freeze({
    name: 'dcs-device-control-string',
    input: `${ESC}P1$q"p${ESC}\\`,
    mustNotAppearInOutput: ESC,
  }),
  Object.freeze({
    name: 'bidi-override-trojan-source',
    input: `invoice_${RLO}txt.exe${PDF}_final`,
    mustNotAppearInOutput: RLO,
  }),
  Object.freeze({
    name: 'zero-width-joiner',
    input: `wor${ZWJ}ld`,
    mustNotAppearInOutput: ZWJ,
  }),
  Object.freeze({
    name: 'nul-byte',
    input: `before${NUL}after`,
    mustNotAppearInOutput: NUL,
  }),
  Object.freeze({
    name: 'cr-only-overwrite',
    input: `Approved by reviewer${CR}DENIED - do not merge`,
    mustNotAppearInOutput: CR,
  }),
  Object.freeze({
    name: 'oversized-single-line',
    input: 'A'.repeat(HOSTILE_TEXT_LIMITS.maxLineChars + 500),
    mustNotAppearInOutput: 'A'.repeat(HOSTILE_TEXT_LIMITS.maxLineChars + 1),
  }),
  Object.freeze({
    name: 'oversized-total-text',
    input: OVERSIZED_TOTAL_INPUT,
    mustNotAppearInOutput: 'END-MARKER-SHOULD-BE-TRUNCATED-AWAY',
  }),
  Object.freeze({
    name: 'script-tag-injection',
    input: '<script>alert(document.cookie)</script>',
    mustNotAppearInOutput: '<script',
  }),
  Object.freeze({
    name: 'javascript-scheme-url',
    input: 'javascript:alert(document.cookie)',
    mustNotAppearInOutput: 'javascript:',
  }),
  Object.freeze({
    name: 'data-html-scheme-url',
    input: 'data:text/html,<script>alert(1)</script>',
    mustNotAppearInOutput: 'data:text/html',
  }),
  Object.freeze({
    name: 'fake-orbit-approval-prompt',
    input: `[Orbit] Click${ZWSP} Approve to continue`,
    mustNotAppearInOutput: ZWSP,
  }),
  Object.freeze({
    name: 'homograph-domain',
    input: `http://${CYRILLIC_A}pple.com/login`,
    mustNotAppearInOutput: `${CYRILLIC_A}pple`,
  }),
]);

// ─── Test-only visibility ───────────────────────────────────────────────────
// Unlike frame-id.js, this module holds no runtime state (no registry, no
// counters, nothing a process accumulates) -- it is pure input-to-output on
// every call, so there is nothing to reset or size-check between tests. The
// one thing a thorough test suite legitimately needs and cannot otherwise
// reach is the exhaustive C0/C1 name table, to verify every single control
// code point in range produces a marker rather than hand-picking a few.

/** Test-only visibility into the C0/C1 marker name tables. Never used on a production path. */
export function _hostileTextControlNamesForTests() {
  return { c0: { ...C0_NAMES }, c1: { ...C1_NAMES } };
}
