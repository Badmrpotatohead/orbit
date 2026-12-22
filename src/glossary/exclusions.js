// ============================================================
// Orbit Glossary — exclusion predicates (Subtask A)
// ============================================================
//
// Per glossary-system-spec-v1.md §"Excluded content regions":
//
//   Highlighting MUST NOT be applied to:
//     - <code>, <pre>           (code samples)
//     - <input>, <textarea>     (user-editable fields)
//     - <a>                     (links — already linked)
//     - file paths              (often contain glossary-shaped substrings)
//     - git refs (40-char hex)  (same)
//
// Element-level exclusions (<code>, <pre>, etc.) are enforced by the
// DOM walker in Subtask C. This module exposes the predicate so that
// component knows which tags to skip.
//
// Token-level exclusions (file paths, git refs) operate on plain text
// inside the matcher. We classify the run of non-whitespace surrounding
// a candidate match: if that token looks like a path or hex SHA, we
// drop the match.

export const EXCLUDED_ELEMENT_TAGS = Object.freeze([
  'code',
  'pre',
  'a',
  'input',
  'textarea',
]);

const EXCLUDED_ELEMENT_SET = new Set(EXCLUDED_ELEMENT_TAGS);

/**
 * @param {string} tagName HTML tag name (case-insensitive)
 * @returns {boolean} true when matches inside this element must be skipped
 */
export function isExcludedElement(tagName) {
  if (typeof tagName !== 'string') return false;
  return EXCLUDED_ELEMENT_SET.has(tagName.toLowerCase());
}

/**
 * Returns the surrounding whitespace-delimited token for an offset
 * range in `text`. Used to check whether a match lies inside a
 * file-pathy or hex-shaped token.
 */
function tokenAround(text, start, end) {
  let s = start;
  while (s > 0 && !/\s/.test(text[s - 1])) s--;
  let e = end;
  while (e < text.length && !/\s/.test(text[e])) e++;
  return text.slice(s, e);
}

const FILE_PATH_RE = /^[A-Za-z]:[\\/][^\s]+$|^\/[\w.\-/]+\.[A-Za-z0-9]+$|^[\w.\-/]*[\\/][\w.\-]+$/;
const HAS_PATH_SEPARATOR_RE = /[/\\]/;
const HAS_FILE_EXTENSION_RE = /\.[A-Za-z0-9]{1,8}(?:[?#].*)?$/;
const GIT_REF_RE = /^[0-9a-fA-F]{40}$/;
const SHORT_GIT_REF_RE = /^[0-9a-fA-F]{7,12}$/;

/**
 * True if `token` looks like a filesystem path.
 *
 * We err on the side of excluding: anything containing a slash or
 * backslash plus a leading drive letter, leading slash, or a file
 * extension is treated as a path.
 */
export function looksLikeFilePath(token) {
  if (typeof token !== 'string' || !token) return false;
  if (FILE_PATH_RE.test(token)) return true;
  if (HAS_PATH_SEPARATOR_RE.test(token) && HAS_FILE_EXTENSION_RE.test(token)) return true;
  // POSIX absolute path like /usr/local/bin or /home/x
  if (/^\/[A-Za-z][\w.-]*(?:\/[\w.-]+)+\/?$/.test(token)) return true;
  // Windows drive root like C:\Foo\Bar
  if (/^[A-Za-z]:\\[\w .\-\\]+$/.test(token)) return true;
  return false;
}

/**
 * True if `token` is a 40-char (full) git SHA.
 *
 * Short SHAs (7-12 chars) collide with normal English too easily on
 * their own; we only exclude unambiguous full SHAs by default. Callers
 * that have richer context can use `looksLikeShortGitRef`.
 */
export function looksLikeGitRef(token) {
  if (typeof token !== 'string' || !token) return false;
  return GIT_REF_RE.test(token);
}

export function looksLikeShortGitRef(token) {
  if (typeof token !== 'string' || !token) return false;
  return SHORT_GIT_REF_RE.test(token);
}

/**
 * High-level predicate combining the token-level checks. The matcher
 * passes a candidate match's [start, end] offsets and the surrounding
 * text; this returns true when the match should be discarded.
 */
export function isExcludedTokenRange(text, start, end) {
  if (typeof text !== 'string') return false;
  if (start < 0 || end > text.length || start >= end) return false;

  const token = tokenAround(text, start, end);

  // If the entire token equals the match, it's a clean word — keep it.
  // Otherwise inspect whether the surrounding token is a path/SHA.
  const matchSlice = text.slice(start, end);
  if (token === matchSlice) {
    // Even bare 40-char hex strings should be excluded.
    return looksLikeGitRef(matchSlice);
  }

  if (looksLikeFilePath(token)) return true;
  if (looksLikeGitRef(token)) return true;
  return false;
}
