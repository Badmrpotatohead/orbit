// #6063 — reusable harness: "every declared vocabulary member has a writer".
//
// Four independent audits found the same class of rot: a vocabulary is declared
// (a lifecycle enum, an IPC channel list, a settings-key map, a DOM-id map) and
// some members are never written anywhere. Readers still branch on them, so the
// dead member looks alive — until an integration run hits an impossible
// transition (RUN_LIFECYCLE_STATES.RUNNING is the canonical example: zero
// writers repo-wide, which is why isolated runs go ready -> finalizing and trip
// the contract).
//
// The harness deliberately does NOT count "the member appears somewhere". A
// bare mention is usually a READ (`lifecycle.state === X`, `WHERE state IN
// (...)`), and counting those makes every vocabulary trivially pass — the exact
// failure mode this is meant to catch. Callers supply write-shaped patterns
// (`writePatterns`) and read-shaped text to strip first (`ignorePatterns`),
// both parameterised by the member, so the scan asks "who PUTS a row into this
// state", not "who mentions the word".

import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

/**
 * @typedef {object} VocabularyMember
 * @property {string} key   Declaration-side name (enum key, or the value itself for a string array).
 * @property {string} value Runtime value written to storage/the wire.
 */

/** Normalise an enum object or a frozen string array into [{key, value}]. */
export function vocabularyMembers(vocabulary) {
  if (Array.isArray(vocabulary)) return vocabulary.map(value => ({ key: String(value), value: String(value) }));
  if (vocabulary && typeof vocabulary === 'object') {
    return Object.entries(vocabulary).map(([key, value]) => ({ key, value: String(value) }));
  }
  throw new TypeError('vocabularyMembers: expected an object or array vocabulary');
}

function globToRegExp(glob) {
  // Supports the subset used here: literal segments, `*`, `**`, and `?`.
  let out = '';
  for (let i = 0; i < glob.length; i += 1) {
    const ch = glob[i];
    if (ch === '*') {
      if (glob[i + 1] === '*') {
        const slash = glob[i + 2] === '/';
        out += slash ? '(?:.*/)?' : '.*';
        i += slash ? 2 : 1;
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') out += '[^/]';
    else out += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`);
}

const DEFAULT_SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'out', 'coverage', '.worktrees', '.orbit']);

function walk(root, dir, files) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return files; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (DEFAULT_SKIP_DIRS.has(entry.name)) continue;
      walk(root, full, files);
    } else if (entry.isFile()) {
      files.push(path.relative(root, full).split(path.sep).join('/'));
    }
  }
  return files;
}

/**
 * Resolve POSIX-style globs (relative to `root`) to a sorted list of relative
 * file paths. Deliberately dependency-free: the repo targets node >= 18, where
 * fs.globSync does not exist.
 */
export function resolveSourceFiles(globs, { root } = {}) {
  if (!root) throw new Error('resolveSourceFiles: root is required');
  const patterns = (Array.isArray(globs) ? globs : [globs]).map(globToRegExp);
  const all = walk(root, root, []);
  const matched = all.filter(rel => patterns.some(re => re.test(rel)));
  if (matched.length === 0) throw new Error(`resolveSourceFiles: globs matched no files (${JSON.stringify(globs)})`);
  return matched.sort();
}

/** Blank out a matched region while preserving offsets, so line numbers stay true. */
function blank(source, pattern) {
  return source.replace(pattern, match => match.replace(/[^\n]/g, ' '));
}

function lineOf(source, index) {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (source[i] === '\n') line += 1;
  return line;
}

function toPatternList(factory, member) {
  if (!factory) return [];
  const produced = typeof factory === 'function' ? factory(member) : factory;
  if (!produced) return [];
  return (Array.isArray(produced) ? produced : [produced]).filter(Boolean);
}

function withGlobalFlag(re) {
  return re.global ? re : new RegExp(re.source, `${re.flags}g`);
}

/**
 * Scan one member across the resolved sources.
 *
 * @param {object} options
 * @param {VocabularyMember} options.member
 * @param {string} options.root
 * @param {string[]} options.files              Relative paths (from resolveSourceFiles).
 * @param {(m: VocabularyMember) => RegExp|RegExp[]} options.writePatterns
 * @param {(m: VocabularyMember) => RegExp|RegExp[]} [options.ignorePatterns]
 *        Read-shaped text blanked BEFORE the write scan (comparisons, `IN (...)`,
 *        CHECK constraints…).
 * @param {RegExp|RegExp[]} [options.declarationPatterns]
 *        The declaration literal itself, blanked so a vocabulary can never
 *        satisfy itself. This is what makes "outside its declaration" real.
 * @returns {{member: VocabularyMember, sites: {file:string,line:number,text:string}[]}}
 */
export function findWriteSites({
  member, root, files, writePatterns, ignorePatterns = null, declarationPatterns = null,
}) {
  const writes = toPatternList(writePatterns, member);
  if (writes.length === 0) throw new Error(`findWriteSites: no writePatterns produced for '${member.key}'`);
  const ignores = toPatternList(ignorePatterns, member);
  const declarations = toPatternList(declarationPatterns, member);
  const sites = [];
  for (const file of files) {
    let source;
    try { source = readFileSync(path.join(root, file), 'utf8'); } catch { continue; }
    for (const pattern of [...declarations, ...ignores]) source = blank(source, withGlobalFlag(pattern));
    for (const pattern of writes) {
      for (const match of source.matchAll(withGlobalFlag(pattern))) {
        sites.push({
          file,
          line: lineOf(source, match.index),
          text: match[0].replace(/\s+/g, ' ').trim().slice(0, 160),
        });
      }
    }
  }
  return { member, sites };
}

/**
 * Audit a whole vocabulary. Returns every member's write sites plus the
 * unwritten set, split into expected (known gaps, tracked elsewhere) and
 * unexpected (a regression the caller should fail on).
 *
 * @param {object} options
 * @param {string} options.vocabularyName
 * @param {object|readonly string[]} options.vocabulary
 * @param {Record<string,string>} [options.expectedFailures] key -> why it is known-unwritten.
 * @returns {{name:string, byMember:Map<string,{file:string,line:number,text:string}[]>,
 *            unwritten:string[], expectedUnwritten:string[], unexpectedUnwritten:string[],
 *            staleExpectations:string[]}}
 */
export function auditVocabularyWriters({
  vocabularyName, vocabulary, root, files, writePatterns,
  ignorePatterns = null, declarationPatterns = null, expectedFailures = {},
}) {
  const members = vocabularyMembers(vocabulary);
  const byMember = new Map();
  const unwritten = [];
  for (const member of members) {
    const { sites } = findWriteSites({ member, root, files, writePatterns, ignorePatterns, declarationPatterns });
    byMember.set(member.key, sites);
    if (sites.length === 0) unwritten.push(member.key);
  }
  const expectedKeys = Object.keys(expectedFailures);
  return {
    name: vocabularyName,
    byMember,
    unwritten,
    expectedUnwritten: unwritten.filter(key => expectedKeys.includes(key)),
    unexpectedUnwritten: unwritten.filter(key => !expectedKeys.includes(key)),
    // An expectation for a member that now HAS a writer: the gap was closed and
    // the entry must be deleted, or the list rots into permanent noise.
    staleExpectations: expectedKeys.filter(key => !unwritten.includes(key)),
  };
}

/** Human-readable failure text for a report from auditVocabularyWriters. */
export function formatWriterAudit(report) {
  const lines = [];
  for (const key of report.unexpectedUnwritten) {
    lines.push(`  ${report.name}.${key} — declared but NO write site found outside its declaration`);
  }
  for (const key of report.staleExpectations) {
    const sites = report.byMember.get(key) || [];
    lines.push(`  ${report.name}.${key} — listed as known-failing but now written at ${sites[0]?.file}:${sites[0]?.line}; delete the expected-failure entry`);
  }
  return lines.join('\n');
}
