// #3446a — Antigravity quota via the official `agy` CLI's `/usage` TUI panel.
//
// This module is the PURE, unit-testable parser half. It takes the raw scrollback
// captured from a hidden `agy` PTY session (after sending `/usage`) and extracts
// the model-group quotas the panel renders. It mirrors the discipline of the
// Codex status parser (_parseCodexStatusSnapshot/_stripCodexStatusPtyText): the
// parser is built against a REAL committed capture (src/fixtures/agy-usage-capture.txt),
// not the prose shape, because the TUI emits ANSI / box-drawing / cursor-addressed
// repaint noise that only a real frame exposes.
//
// The `/usage` panel ("Models & Quota") renders, per group:
//   GEMINI MODELS               -> group key 'gemini'
//   CLAUDE AND GPT MODELS       -> parsed, then excluded from the display groups
//   GEMINI 4 ARGON              -> group key 'argon' (any "<NAME> MODELS" / "GEMINI n <NAME>")
// and within each group a "Weekly Limit" and a "Five Hour Limit" block, each shown
// as a bar + "<pct>%" and a line "<N>% remaining · Refreshes in <H>h <M>m" (or, when
// the group is full, "Quota available" / "100.00%"). The panel header also carries
// "Account: <email>".
//
// `/usage` is a STATUS command; it does not consume model quota and Orbit only reads
// the printed text — no Google cloud call, no OAuth-token reuse, no generateContent.

// Group header → stable key + label, derived from the header text itself so a new
// Antigravity family (Carbon, Neon, whatever ships next) needs no code change.
//   "GEMINI MODELS"          -> gemini      / "Gemini Models"
//   "ARGON MODELS"           -> argon       / "Argon Models"
//   "GEMINI 4 ARGON"         -> argon       / "Argon Models"  (live CLI 1.5.13 form)
//   "CLAUDE AND GPT MODELS"  -> claude_gpt  / "Claude & GPT Models"
// #3517 dropped the Claude & GPT group from the Antigravity card, #4638 reintroduced
// it and #8311 carried it forward one hard-coded name at a time; the exclusion below
// is the single place that decides what the card shows.
const AGY_CLAUDE_GPT_KEY = 'claude_gpt';

function titleCaseWords(text) {
  return text.toLowerCase().replace(/(^|[\s_-])([a-z0-9])/g, (_, sep, ch) => `${sep}${ch.toUpperCase()}`);
}

// Header text (or a status-line meter name) → { key, label } or null when empty.
export function agyGroupIdentity(rawName) {
  let name = String(rawName || '').replace(/\s+models\s*$/i, '').replace(/\s+/g, ' ').trim();
  if (!name) return null;
  if (/^claude(?: and | & |\s+)?gpt$/i.test(name)) {
    return { key: AGY_CLAUDE_GPT_KEY, label: 'Claude & GPT Models' };
  }
  // "GEMINI 4 ARGON" names the Argon family, not a second Gemini group.
  const stripped = name.replace(/^gemini\s+\d+(?:\.\d+)*\s+/i, '');
  if (stripped) name = stripped;
  const key = name.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  if (!key) return null;
  return { key, label: `${titleCaseWords(name)} Models` };
}

// THE exclusion: Claude and GPT usage belongs to the Claude and Codex cards, never
// the Antigravity card. Matches by key and by label so a renamed header still drops.
export function isAgyExcludedGroup(key, group) {
  const label = typeof group === 'string' ? group : group?.label;
  return String(key || '') === AGY_CLAUDE_GPT_KEY
    || /claude|gpt/i.test(String(key || ''))
    || /claude|gpt/i.test(String(label || ''));
}

// THE display policy every consumer reads (drawer payload, alerts, weekly recap,
// usage snapshot, telemetry check). Returns a new { key: group } object without
// the excluded groups, Gemini first so the card order is stable.
export function agyDisplayGroups(groups) {
  if (!groups || typeof groups !== 'object') return {};
  const keys = Object.keys(groups).filter(key => groups[key] && !isAgyExcludedGroup(key, groups[key]));
  keys.sort((a, b) => (a === 'gemini' ? -1 : 0) - (b === 'gemini' ? -1 : 0));
  const out = {};
  for (const key of keys) out[key] = groups[key];
  return out;
}

// Group-header detection. A header is a whole line that is either "<NAME> MODELS"
// (any case, short, no colon) or an ALL-CAPS multi-word line such as "GEMINI 4 ARGON".
// Lines like "Models within this group: ..." or "Models & Quota" never qualify.
const AGY_MODELS_HEADER_RE = /^[A-Za-z0-9.&]+(?: [A-Za-z0-9.&]+){0,4} models$/i;
const AGY_CAPS_HEADER_RE = /^[A-Z][A-Z0-9.]*(?: [A-Z0-9.]+)+$/;

function findAgyGroupHeaders(clean) {
  const headers = [];
  let offset = 0;
  for (const line of clean.split('\n')) {
    const at = offset;
    offset += line.length + 1;
    const text = line.trim();
    if (!text || !(AGY_MODELS_HEADER_RE.test(text) || AGY_CAPS_HEADER_RE.test(text))) continue;
    if (/^models\s*&/i.test(text)) continue;
    const identity = agyGroupIdentity(text);
    if (identity) headers.push({ ...identity, idx: at + line.indexOf(text) });
  }
  return headers;
}

// Markers that bound a group section from below: the next group header is handled by
// scanning positions; the explanatory footer and the scroll-help line end the panel.
const AGY_PANEL_FOOTER_RE = /Within each group|↑\/↓\s*Scroll|for shortcuts/i;

function clampPct(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, n));
}

// Strip the PTY frame down to plain text. CRITICAL difference from the Codex strip:
// the agy TUI paints some text via absolute cursor-positioning escapes (e.g. the
// "GEMINI MODELS" header is written with a `\x1b[8;1H` move on the SAME byte-run as
// "Account: <email>"). If those moves are merely deleted, repositioned text MERGES
// onto one line and the email regex swallows the header. So cursor-move and
// erase/CR sequences are converted to NEWLINES before the remaining ANSI is dropped.
export function stripAgyUsageText(raw) {
  return String(raw || '')
    // OSC (window-title etc.): ESC ] ... BEL | ESC \
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    // CSI cursor-position (H/f) → newline so repositioned spans don't merge
    .replace(/\x1b\[[0-9;]*[Hf]/g, '\n')
    // CSI erase-in-line / erase-in-display → drop (they don't reposition the cursor)
    .replace(/\x1b\[[0-9;?]*[JK]/g, '')
    // any remaining CSI (SGR colors, private modes, scroll regions, etc.)
    .replace(/\x1b\[[0-9;?=>!]*[ -/]*[@-~]/g, '')
    // 2/3-char escapes: charset selection, keypad mode, etc.
    .replace(/\x1b[()#][0-9A-Za-z]/g, '')
    .replace(/\x1b[=>78Mc]/g, '')
    // box-drawing / bar glyphs / bullets → space (so percentages stay tokenized)
    .replace(/[─━═│┃┌┐└┘├┤┬┴┼╭╮╰╯░▒▓█▀▄▌▐■□▪▫◦•·]/g, ' ')
    // spinner glyphs
    .replace(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏⣷⣯⣟⡿⢿⣻⣽⣾]/gu, '')
    // carriage returns become line breaks
    .replace(/\r/g, '\n')
    // remaining control chars
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '')
    // collapse runs of spaces/tabs but preserve newlines
    .replace(/[ \t]+/g, ' ')
    .replace(/[ \t]*\n[ \t]*/g, '\n')
    .replace(/\n{2,}/g, '\n')
    .trim();
}

// Parse a single limit block (the text between a "Weekly Limit"/"Five Hour Limit"
// label and the next label/section). Returns { usedPct, remainingPct, resetsAt,
// resetsInText } or null when no quota figure is present.
function parseAgyLimitBlock(text, nowMs) {
  if (!text || !text.trim()) return null;

  // Full quota: "Quota available" (bar also reads 100.00%). 0% used, no reset.
  if (/Quota available/i.test(text)) {
    return { usedPct: 0, remainingPct: 100, resetsAt: null, resetsInText: null };
  }

  // Remaining fraction. The bar's precise percentage (e.g. "60.37%") is the first
  // percent in the block and is the exact remaining fill; the "60% remaining" line
  // is the rounded display. Prefer the precise bar value, fall back to the worded one.
  let remainingPct = null;
  const barM = text.match(/(\d{1,3}(?:\.\d+)?)\s*%/);
  const wordM = text.match(/(\d{1,3}(?:\.\d+)?)\s*%\s*remaining/i);
  if (barM) remainingPct = clampPct(barM[1]);
  else if (wordM) remainingPct = clampPct(wordM[1]);
  if (remainingPct === null) return null;

  // Reset window: "Refreshes in 113h 36m" or "Refreshes in 36m".
  let resetsAt = null;
  let resetsInText = null;
  const refreshM = text.match(/Refreshes in\s+(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?/i);
  if (refreshM && (refreshM[1] || refreshM[2])) {
    const hours = refreshM[1] ? parseInt(refreshM[1], 10) : 0;
    const minutes = refreshM[2] ? parseInt(refreshM[2], 10) : 0;
    const totalSec = hours * 3600 + minutes * 60;
    if (totalSec > 0) {
      resetsAt = Math.floor((nowMs + totalSec * 1000) / 1000); // epoch seconds, mirrors Codex
      if (hours >= 24) {
        const days = Math.floor(hours / 24);
        const remainingHours = hours % 24;
        resetsInText = `Refreshes in ${days}d ${remainingHours ? `${remainingHours}h ` : ''}${minutes}m`.trim();
      } else {
        resetsInText = `Refreshes in ${hours ? `${hours}h ` : ''}${minutes}m`.trim();
      }
    }
  }

  return {
    usedPct: Math.round(100 - remainingPct),
    remainingPct: Math.round(remainingPct),
    resetsAt,
    resetsInText,
  };
}

function parseAgyGroupSection(sectionText, nowMs) {
  if (!sectionText) return null;
  const weeklyIdx = sectionText.search(/Weekly Limit/i);
  const fiveIdx = sectionText.search(/Five Hour Limit/i);

  let weeklyText = null;
  let fiveText = null;
  if (weeklyIdx >= 0) {
    const end = fiveIdx > weeklyIdx ? fiveIdx : sectionText.length;
    weeklyText = sectionText.slice(weeklyIdx, end);
  }
  if (fiveIdx >= 0) {
    fiveText = sectionText.slice(fiveIdx);
  }

  const weekly = parseAgyLimitBlock(weeklyText, nowMs);
  const fiveHour = parseAgyLimitBlock(fiveText, nowMs);
  if (!weekly && !fiveHour) return null;
  return { weekly, fiveHour };
}

// Pure entry point. Returns the parsed snapshot, or null if no group parses.
export function parseAgyUsageSnapshot(raw, nowMs = Date.now()) {
  const clean = stripAgyUsageText(raw);
  if (!clean) return null;

  const accountM = clean.match(/Account:\s*([^\s@]+@[^\s@]+\.[^\s@]+)/i);
  const account = accountM ? accountM[1] : null;

  // Locate group header positions and slice each section from its header to the
  // next header (or the explanatory footer / end of panel).
  const positions = findAgyGroupHeaders(clean);

  if (!positions.length) return null;

  const footerIdx = (() => {
    const m = clean.match(AGY_PANEL_FOOTER_RE);
    // The first group header itself precedes the footer; only honor a footer that
    // sits AFTER the first group header so we don't truncate the whole panel.
    if (!m) return clean.length;
    const at = clean.indexOf(m[0], positions[0].idx + 1);
    return at >= 0 ? at : clean.length;
  })();

  const groups = {};
  for (let i = 0; i < positions.length; i++) {
    const start = positions[i].idx;
    const nextHeader = i + 1 < positions.length ? positions[i + 1].idx : clean.length;
    const end = Math.min(nextHeader, footerIdx > start ? footerIdx : clean.length);
    const section = clean.slice(start, end);
    const parsed = parseAgyGroupSection(section, nowMs);
    if (parsed && !isAgyExcludedGroup(positions[i].key, positions[i])) {
      groups[positions[i].key] = {
        label: positions[i].label,
        weekly: parsed.weekly,
        fiveHour: parsed.fiveHour,
      };
    }
  }

  if (!Object.keys(groups).length) return null;

  return {
    account,
    groups,
    source: 'usage-cli',
    lastUpdated: nowMs,
  };
}

export const _agyUsageInternals = { parseAgyLimitBlock, parseAgyGroupSection, findAgyGroupHeaders };
