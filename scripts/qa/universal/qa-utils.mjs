import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative } from 'node:path';

// ── Per-project .qaignore (#3934) ──────────────────────────────────────────
// Optional <projectRoot>/.qaignore lets a consumer project silence specific
// findings the universal checks would otherwise raise. One rule per line:
//
//   <check-name>:<glob-or-id>
//
// Lines starting with # are comments. Malformed lines are logged to stderr and
// skipped (never an error state). The glob/id is matched against either a
// finding's file path or its id, depending on the check. Globs support
// `*` (within a path segment), `**` (across segments) and `?`.

// Convert a glob/id pattern into an anchored RegExp. A plain token with no glob
// metacharacters becomes an exact-match regex (e.g. `screen-ai`).
function globToRegExp(pattern) {
  let out = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        out += '.*';
        i += 1;
        if (pattern[i + 1] === '/') i += 1; // collapse `**/`
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '.';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      out += '\\' + ch;
    } else {
      out += ch;
    }
  }
  out += '$';
  return new RegExp(out);
}

export function loadQaIgnore(root = process.cwd()) {
  const map = new Map(); // check-name → [{ raw, regex }]
  const file = join(root, '.qaignore');
  if (!existsSync(file)) return map;

  let content = '';
  try {
    content = readFileSync(file, 'utf8');
  } catch {
    return map;
  }

  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;

    const idx = line.indexOf(':');
    const check = idx > 0 ? line.slice(0, idx).trim() : '';
    const pattern = idx > 0 ? line.slice(idx + 1).trim() : '';
    if (!check || !pattern) {
      process.stderr.write(
        `[qaignore] line ${i + 1}: malformed rule "${raw}" — expected "<check-name>:<glob-or-id>"; skipping\n`,
      );
      continue;
    }

    if (!map.has(check)) map.set(check, []);
    try {
      map.get(check).push({ raw: pattern, regex: globToRegExp(pattern) });
    } catch {
      process.stderr.write(`[qaignore] line ${i + 1}: invalid pattern "${pattern}"; skipping\n`);
    }
  }
  return map;
}

// True if any candidate (file path or id) matches a .qaignore rule for any of
// the supplied check names/aliases. `names` may be a string or array.
export function isQaIgnored(ignoreMap, names, ...candidates) {
  if (!ignoreMap || ignoreMap.size === 0) return false;
  const nameList = Array.isArray(names) ? names : [names];
  const values = candidates.filter(c => c !== null && c !== undefined).map(c => String(c));
  for (const name of nameList) {
    const rules = ignoreMap.get(name);
    if (!rules) continue;
    for (const rule of rules) {
      if (values.some(v => rule.regex.test(v))) return true;
    }
  }
  return false;
}

// ── Public Firebase web config detection (#3934) ───────────────────────────
// Firebase web config apiKeys are PUBLIC client identifiers, safe to ship. They
// match a fixed shape and always travel with other Firebase markers. We exempt
// them from secrets-scan to kill the false positive without weakening real
// secret detection.
const FIREBASE_API_KEY_RE = /^AIza[0-9A-Za-z_-]{35}$/;
const FIREBASE_MARKERS = ['authDomain', 'projectId', 'messagingSenderId', 'appId'];

export function isPublicFirebaseKey(value, sourceText, relPath) {
  if (!FIREBASE_API_KEY_RE.test(String(value || ''))) return false;
  const rel = String(relPath || '').toLowerCase();
  // Known Firebase config file → trust the shape alone.
  if (/firebase[-_.]?config\.[mc]?js(?:#|$)/.test(rel) || rel.includes('firebase-config')) return true;
  // Otherwise require at least two Firebase markers alongside the key.
  const text = String(sourceText || '');
  let hits = 0;
  for (const marker of FIREBASE_MARKERS) {
    if (new RegExp(`\\b${marker}\\b`).test(text)) hits += 1;
    if (hits >= 2) return true;
  }
  return false;
}

// ── Non-shipping dev tooling (#3934) ───────────────────────────────────────
// scripts/, tools/, and test(s)/ hold dev-only utilities that never ship in the
// product bundle. Checks that target shipped code (e.g. debug-leftovers) skip
// them by default.
export function isDevToolingPath(relPath) {
  const p = String(relPath || '').toLowerCase();
  return /(^|\/)(scripts|tools|test|tests)\//.test(p);
}

const SKIP_DIRS = new Set([
  '.git',
  '.next',
  '.nuxt',
  '.svelte-kit',
  'build',
  'context',
  'coverage',
  'dist',
  'node_modules',
  'out',
]);

const SOURCE_EXTS = new Set(['.html', '.htm', '.js', '.mjs', '.cjs', '.jsx']);

export function relPath(filePath, root = process.cwd()) {
  return relative(root, filePath).replace(/\\/g, '/');
}

export function isThirdPartyPath(filePath) {
  const normalized = relPath(filePath).toLowerCase();
  return normalized.includes('vendor') || normalized.endsWith('.min.js') || normalized.includes('.min.');
}

// Relative to the selected checkout, never its absolute ancestors: an isolated
// checkout under .worktrees is still the current source. Keep security consumers'
// existing coverage unless they explicitly request the runtime source set.
export function isHistoricalSourcePath(relativePath) {
  const normalized = String(relativePath).replace(/\\/g, '/').toLowerCase();
  return /(^|\/)\.worktrees(?:\/|$)/.test(normalized)
    || /(^|\/)\.orbit\/artifacts(?:\/|$)/.test(normalized);
}

export function collectSourceFiles(root = process.cwd(), { runtimeOnly = false } = {}) {
  const files = [];

  function visit(dir) {
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      const fullPath = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (runtimeOnly && isHistoricalSourcePath(relPath(fullPath, root))) continue;
        if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('_stitch')) visit(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      if (SOURCE_EXTS.has(extname(entry.name).toLowerCase())) files.push(fullPath);
    }
  }

  if (existsSync(root) && statSync(root).isDirectory()) visit(root);
  return files;
}

export function readSources(root = process.cwd(), options = {}) {
  const files = collectSourceFiles(root, options);
  return files.flatMap(filePath => {
    let source = '';
    try {
      source = readFileSync(filePath, 'utf8');
    } catch {
      return [];
    }

    const records = [{ filePath, rel: relPath(filePath, root), source, inline: false }];
    if (/\.html?$/i.test(filePath)) {
      let index = 0;
      for (const match of source.matchAll(/<script\b(?![^>]*\bsrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi)) {
        index += 1;
        records.push({
          filePath,
          rel: `${relPath(filePath, root)}#inline-script-${index}`,
          source: match[1],
          inline: true,
        });
      }
    }
    return records;
  });
}

export function collectIdsFromHtml(sources) {
  const ids = new Map();
  for (const record of sources) {
    if (record.inline || !/\.html?$/i.test(record.rel)) continue;
    const html = record.source.replace(/<script\b[\s\S]*?<\/script>/gi, '').replace(/<style\b[\s\S]*?<\/style>/gi, '');
    for (const match of html.matchAll(/\bid\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'=<>`]+))/gi)) {
      const id = (match[1] ?? match[2] ?? match[3] ?? '').trim();
      if (!id) continue;
      if (!ids.has(id)) ids.set(id, []);
      ids.get(id).push(record.rel);
    }
  }
  return ids;
}

export function lineNumberForIndex(source, index) {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (source.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export function stripCommentsAndStrings(source) {
  let out = '';
  let state = 'code';
  let quote = '';

  for (let i = 0; i < source.length; i++) {
    const ch = source[i];
    const next = source[i + 1];

    if (state === 'line-comment') {
      if (ch === '\n') {
        state = 'code';
        out += '\n';
      } else {
        out += ' ';
      }
      continue;
    }

    if (state === 'block-comment') {
      if (ch === '*' && next === '/') {
        state = 'code';
        out += '  ';
        i += 1;
      } else {
        out += ch === '\n' ? '\n' : ' ';
      }
      continue;
    }

    if (state === 'string') {
      if (ch === '\\') {
        out += ' ';
        if (next) {
          out += next === '\n' ? '\n' : ' ';
          i += 1;
        }
        continue;
      }
      if (ch === quote) state = 'code';
      out += ch === '\n' ? '\n' : ' ';
      continue;
    }

    if (ch === '/' && next === '/') {
      state = 'line-comment';
      out += '  ';
      i += 1;
    } else if (ch === '/' && next === '*') {
      state = 'block-comment';
      out += '  ';
      i += 1;
    } else if (ch === '"' || ch === "'" || ch === '`') {
      state = 'string';
      quote = ch;
      out += ' ';
    } else {
      out += ch;
    }
  }

  return out;
}

export function printResult(pass, failed, notes) {
  console.log(JSON.stringify({ pass, failed, notes }));
  process.exit(pass ? 0 : 1);
}
