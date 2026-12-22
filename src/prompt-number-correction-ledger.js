// Durable prompt-number correction ledger.
//
// Why this exists: per-project `renumberMap` / `suppressedNumberRanges` live in
// the machine-local Orbit config (~/.orbit/config.json). A wipe of that
// directory destroyed every correction, retired numbers leaked back into the
// feed, and a project's allocation floor could climb again. The correction
// ledger moves those corrections into the PROJECT repository itself, in a
// deterministic, versioned, mergeable JSON document, so the same canonical
// feed and allocation floor are rebuilt on any node — even after a full local
// data wipe — and corrections travel with every clone.
//
// Single-source rule: this module is the ONLY place the canonical
// renumber/suppress/void/foreign dispositions are computed from. Everything
// else (repo floor, completion projection, direct lookups, queue rows, startup
// healing, cross-node authority) consumes the derived state from here. The
// existing `applyRenumber` / `_isSuppressed` projection path is kept and fed
// from this module — no parallel projection system is introduced.
//
// Dispositions:
//   - renumber:        a wrong label maps to a canonical label.
//   - merge:           a wrong record is duplicate evidence for an existing
//                      canonical completion (attributed to `to`, not dropped).
//   - foreign-project: the record belongs to another project's numbering
//                      sequence; excluded from this project's floor/feed.
//   - void:            a cancelled/test/mistaken assignment that must never
//                      appear as a completion.
//   - suppress-only:   temporary quarantine when the correct destination is
//                      unknown (kept so a future repair can resolve it).
//
// Corrections identify evidence by stable identities — commit hash,
// prompt-number assignment UUID, completion-registration identity — never by
// machine-local queue row IDs. A correction may carry several identity facets;
// matching any one facet applies the correction. Label-only entries are
// accepted as the backward-compatible legacy shape (imported from
// renumberMap/suppressedNumberRanges) and are treated conservatively: the
// label is retired from the feed and excluded from the floor.
//
// Import semantics: the legacy config maps are imported at load time as
// `legacy: true` corrections. The repository file always wins over the legacy
// config for the same identity. Missing mappings are NEVER guessed: a label
// with no correction passes through unchanged, exactly like today.

import { readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

export const PROMPT_NUMBER_CORRECTION_LEDGER_SCHEMA_VERSION = 1;
export const PROMPT_NUMBER_CORRECTION_DISPOSITIONS = Object.freeze([
  'renumber',
  'merge',
  'foreign-project',
  'void',
  'suppress-only',
]);
export const PROMPT_NUMBER_CORRECTION_LEDGER_FILE = 'context/prompt-number-corrections.json';
// Candidate READ locations, probed in order when no file is configured. The
// first existing file wins. Writes always go to the primary context path.
export const PROMPT_NUMBER_CORRECTION_LEDGER_CANDIDATE_PATHS = Object.freeze([
  PROMPT_NUMBER_CORRECTION_LEDGER_FILE,
  '.orbit/prompt-number-corrections.json',
  'ORBIT_PROMPT_NUMBER_CORRECTIONS.json',
]);

const DISPOSITION_SET = new Set(PROMPT_NUMBER_CORRECTION_DISPOSITIONS);
// "renumber to 0" retires a label entirely (Store #2567 -> #0). It is stored as
// a renumber correction but derives as voided: the label disappears from the
// feed instead of rendering as a literal "#0" completion.
const RETIRED_TO_ZERO = '0';

// ─────────────────────────────────────────────────────────────────────────────
// Label helpers

export function normalizePromptNumberLabel(value) {
  const label = String(value ?? '').trim().replace(/^#/, '').toLowerCase();
  // Labels may carry a letter suffix ("2573a") and/or a ~N tilde suffix
  // ("5447~2", the re-issue marker) — both are valid evidence labels.
  return /^\d+(?:[a-z]+)?(?:~\d+)?$/.test(label) ? label : '';
}

export function isValidPromptNumberLabel(value) {
  return normalizePromptNumberLabel(value) !== '';
}

/** `to` may be "0" (retire-to-zero); `from` may not. */
function isValidCanonicalTarget(value) {
  const label = String(value ?? '').trim().replace(/^#/, '').toLowerCase();
  return label === RETIRED_TO_ZERO || /^\d+(?:[a-z]+)?(?:~\d+)?$/.test(label);
}

/** The digit prefix used for range/suppression tests ("2573a~2" -> 2573). */
export function promptNumberBase(value) {
  const match = String(value ?? '').match(/^(\d+)/);
  return match ? Number(match[1]) : null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Identity facets

function normalizeIdentityFacetList(value) {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map(item => String(item ?? '').trim().toLowerCase()).filter(Boolean))].sort();
}

function normalizeCommitHash(value) {
  const hash = String(value ?? '').trim().toLowerCase();
  return /^[a-f0-9]{7,64}$/.test(hash) ? hash : '';
}

function entryIdentityFacets(entry) {
  const identity = entry?.identity && typeof entry.identity === 'object' ? entry.identity : {};
  const commitHashes = normalizeIdentityFacetList(identity.commitHashes)
    .map(normalizeCommitHash)
    .filter(Boolean);
  const labels = normalizeIdentityFacetList(identity.labels)
    .map(normalizePromptNumberLabel)
    .filter(Boolean);
  const assignmentUuids = normalizeIdentityFacetList(identity.assignmentUuids);
  const completionRegistrationIds = normalizeIdentityFacetList(identity.completionRegistrationIds);
  return { commitHashes, labels, assignmentUuids, completionRegistrationIds };
}

/** Stable canonical key for one identity facet of a correction. */
function facetKeys(entry) {
  const { commitHashes, labels, assignmentUuids, completionRegistrationIds } = entryIdentityFacets(entry);
  return [
    ...commitHashes.map(hash => `commit:${hash}`),
    ...labels.map(label => `label:${label}`),
    ...assignmentUuids.map(uuid => `assignment:${uuid}`),
    ...completionRegistrationIds.map(id => `registration:${id}`),
  ];
}

// ─────────────────────────────────────────────────────────────────────────────
// Normalization + validation (pure)

/**
 * Normalize one raw correction entry. Returns { entry } or { error }.
 * Never throws. `source`/`project` are recorded for diagnostics.
 */
export function normalizePromptNumberCorrectionEntry(raw, { source = 'repository', project = null } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { error: 'correction entries must be objects' };
  }
  const type = String(raw.type || '').trim().toLowerCase();
  if (!DISPOSITION_SET.has(type)) {
    return { error: `correction entry has unknown disposition '${raw.type ?? ''}'` };
  }
  const from = normalizePromptNumberLabel(raw.from);
  if (!from) {
    return { error: `correction entry of type '${type}' has no valid 'from' label` };
  }
  let to = null;
  if (type === 'renumber' || type === 'merge') {
    if (!isValidCanonicalTarget(raw.to)) {
      return { error: `correction entry of type '${type}' has no valid 'to' label` };
    }
    to = normalizePromptNumberLabel(raw.to) || RETIRED_TO_ZERO;
  }
  let range = null;
  if (raw.range != null) {
    if (!Array.isArray(raw.range) || raw.range.length !== 2
      || !raw.range.every(Number.isSafeInteger)) {
      return { error: `correction entry '${from}' has an invalid range` };
    }
    const [start, end] = raw.range;
    if (start < 1 || end < start) {
      return { error: `correction entry '${from}' range must be 1 <= start <= end` };
    }
    range = [start, end];
  }
  const facets = entryIdentityFacets(raw);
  if (facets.commitHashes.length === 0 && facets.labels.length === 0
    && facets.assignmentUuids.length === 0 && facets.completionRegistrationIds.length === 0
    && range == null) {
    return { error: `correction entry '${from}' identifies no evidence (no hash, label, assignment UUID, registration id, or range)` };
  }
  const reason = String(raw.reason || '').trim();
  const recordedAt = String(raw.recordedAt || '').trim();
  return {
    entry: {
      id: String(raw.id || '').trim() || deterministicCorrectionId(type, from, range, facets),
      type,
      from,
      to,
      range,
      identity: {
        commitHashes: facets.commitHashes,
        labels: facets.labels,
        assignmentUuids: facets.assignmentUuids,
        completionRegistrationIds: facets.completionRegistrationIds,
      },
      reason,
      recordedAt,
      source: String(raw.source || source).trim() || source,
      legacy: raw.legacy === true,
      project: project ? String(project).trim().toLowerCase() : null,
    },
  };
}

export function deterministicCorrectionId(type, from, range, facets) {
  const parts = [type, from];
  if (range) parts.push(`r${range[0]}-${range[1]}`);
  const f = facets || {};
  for (const key of ['commitHashes', 'labels', 'assignmentUuids', 'completionRegistrationIds']) {
    if (Array.isArray(f[key]) && f[key].length) parts.push(`${key[0]}:${f[key].join(',')}`);
  }
  return `corr-${parts.join('-')}`.slice(0, 140);
}

/**
 * Validate a whole ledger document. Returns { valid, errors, warnings }.
 * Structural problems are errors; cross-entry inconsistencies that the loader
 * can still serve with (deterministic) precedence are warnings.
 */
export function validatePromptNumberCorrectionLedger(doc) {
  const errors = [];
  const warnings = [];
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { valid: false, errors: ['correction ledger document must be an object'], warnings };
  }
  const version = Number(doc.schemaVersion);
  if (!Number.isSafeInteger(version) || version < 1) {
    errors.push(`correction ledger schemaVersion must be a positive integer (got '${doc.schemaVersion ?? ''}')`);
  }
  if (version > PROMPT_NUMBER_CORRECTION_LEDGER_SCHEMA_VERSION) {
    errors.push(
      `correction ledger schemaVersion ${version} is newer than this build supports `
      + `(${PROMPT_NUMBER_CORRECTION_LEDGER_SCHEMA_VERSION}); refusing to apply unknown corrections`,
    );
  }
  const corrections = Array.isArray(doc.corrections) ? doc.corrections : null;
  if (!corrections) errors.push('correction ledger must contain a corrections array');
  if (corrections) {
    const seenIds = new Set();
    for (const raw of corrections) {
      const { entry, error } = normalizePromptNumberCorrectionEntry(raw, { source: 'repository', project: doc.project });
      if (error) { errors.push(error); continue; }
      if (seenIds.has(entry.id)) { errors.push(`duplicate correction id '${entry.id}'`); continue; }
      seenIds.add(entry.id);
    }
  }
  return { valid: errors.length === 0, errors, warnings };
}

// ─────────────────────────────────────────────────────────────────────────────
// Legacy config import (backward compatibility — never guessed)

/**
 * Import the legacy per-project config corrections as temporary entries.
 * renumberMap entries become `renumber`; suppressedNumberRanges become
 * `suppress-only`. No mapping is invented: only exact config values arrive.
 */
export function legacyConfigCorrections(projectConfig, { project = null } = {}) {
  const entries = [];
  const now = new Date().toISOString();
  const renumberMap = projectConfig?.renumberMap;
  if (renumberMap && typeof renumberMap === 'object' && !Array.isArray(renumberMap)) {
    for (const [fromRaw, toRaw] of Object.entries(renumberMap)) {
      const from = normalizePromptNumberLabel(fromRaw);
      const to = String(toRaw ?? '').trim().toLowerCase().replace(/^#/, '');
      if (!from || !to) continue; // invalid legacy shapes are skipped, not guessed
      const entry = {
        type: 'renumber',
        from,
        to,
        identity: { commitHashes: [], labels: [from], assignmentUuids: [], completionRegistrationIds: [] },
        reason: 'Imported from legacy config renumberMap.',
        recordedAt: now,
        source: 'legacy-config',
        legacy: true,
      };
      const { entry: normalized, error } = normalizePromptNumberCorrectionEntry(entry, { source: 'legacy-config', project });
      if (normalized && !error) entries.push(normalized);
    }
  }
  const suppressed = projectConfig?.suppressedNumberRanges;
  if (Array.isArray(suppressed)) {
    for (const range of suppressed) {
      if (!Array.isArray(range) || range.length !== 2
        || !range.every(Number.isSafeInteger)) continue;
      const [start, end] = range;
      if (start < 1 || end < start) continue;
      const entry = {
        type: 'suppress-only',
        from: String(start),
        to: null,
        range: [start, end],
        identity: { commitHashes: [], labels: [], assignmentUuids: [], completionRegistrationIds: [] },
        reason: 'Imported from legacy config suppressedNumberRanges.',
        recordedAt: now,
        source: 'legacy-config',
        legacy: true,
      };
      const { entry: normalized, error } = normalizePromptNumberCorrectionEntry(entry, { source: 'legacy-config', project });
      if (normalized && !error) entries.push(normalized);
    }
  }
  return entries;
}

export function emptyPromptNumberCorrectionLedger(project = null) {
  return {
    schemaVersion: PROMPT_NUMBER_CORRECTION_LEDGER_SCHEMA_VERSION,
    project: project ? String(project).trim().toLowerCase() : null,
    updatedAt: new Date().toISOString(),
    corrections: [],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Merge (repository file + legacy import), deterministic conflict handling

function mergeFacetConflict(a, b) {
  const shared = new Set([...facetKeys(a)].filter(key => facetKeys(b).includes(key)));
  return shared.size > 0;
}

/**
 * Merge correction docs. `docs` are applied in order; earlier documents win.
 * Returns { ledger, conflicts, diagnostics }. Conflicts are surfaced, never
 * silently dropped: the earlier document's entry wins and the conflict is
 * reported so a human (or the later data-migration prompt) can repair it.
 */
export function mergePromptNumberCorrectionLedgers(docs) {
  const conflicts = [];
  const diagnostics = [];
  const merged = emptyPromptNumberCorrectionLedger();
  const byId = new Map();
  let index = 0;
  for (const doc of docs) {
    if (!doc || typeof doc !== 'object' || !Array.isArray(doc.corrections)) {
      diagnostics.push({ severity: 'warn', message: `skipped non-ledger document at position ${index}` });
      index += 1;
      continue;
    }
    const { valid, errors } = validatePromptNumberCorrectionLedger(doc);
    if (!valid) {
      diagnostics.push({ severity: 'error', message: `document at position ${index} failed validation`, errors });
      index += 1;
      continue;
    }
    for (const raw of doc.corrections) {
      const { entry } = normalizePromptNumberCorrectionEntry(raw, { source: doc.__source || 'repository', project: doc.project });
      if (!entry) continue;
      const existing = byId.get(entry.id);
      if (existing) {
        const sameShape = existing.type === entry.type && existing.from === entry.from
          && existing.to === entry.to && JSON.stringify(existing.range) === JSON.stringify(entry.range);
        if (!sameShape) {
          conflicts.push({ entryId: entry.id, kept: existing, dropped: entry, reason: 'same correction id with different contents' });
        }
        continue;
      }
      // Deterministic conflict rule for a SAME identity facet resolved
      // differently by two entries: the earlier document wins; report it.
      // Identical resolutions (the repository file restating a legacy config
      // correction) merge silently — the durable copy simply wins.
      const sameIdentity = [...byId.values()].find(candidate => (
        candidate.type === entry.type && mergeFacetConflict(candidate, entry)
      ));
      if (sameIdentity) {
        const sameResolution = sameIdentity.type === entry.type && sameIdentity.from === entry.from
          && sameIdentity.to === entry.to && JSON.stringify(sameIdentity.range) === JSON.stringify(entry.range);
        if (sameResolution) continue;
        conflicts.push({
          entryId: entry.id,
          kept: { id: sameIdentity.id, from: sameIdentity.from, to: sameIdentity.to, type: sameIdentity.type },
          dropped: { id: entry.id, from: entry.from, to: entry.to, type: entry.type },
          reason: 'two corrections claim the same evidence identity',
        });
        continue;
      }
      byId.set(entry.id, entry);
      merged.corrections.push(entry);
    }
    index += 1;
  }
  merged.corrections.sort((a, b) => a.id.localeCompare(b.id));
  return { ledger: merged, conflicts, diagnostics };
}

// ─────────────────────────────────────────────────────────────────────────────
// Derived canonicalization state (the single source every consumer reads)

export function renumberMapFromLedger(ledger) {
  const map = {};
  for (const entry of ledger?.corrections || []) {
    if ((entry.type === 'renumber' || entry.type === 'merge') && entry.to && entry.to !== RETIRED_TO_ZERO) {
      map[entry.from] = entry.to;
    }
  }
  return map;
}

// Publication cannot use the display-only label aliases: that would also
// authorize new commits stamped with a retired number. Require exact historical
// commit evidence and a single stable assignment identity from the same ledger.
export function historicalPromptCommitCorrection({ hash, number }, ledger) {
  if (!/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i.test(hash || '')) return null;
  const matches = (ledger?.corrections || []).filter(entry =>
    ['renumber', 'merge'].includes(entry.type)
    && entry.from === normalizePromptNumberLabel(number)
    && entry.to && entry.to !== '0' && !entry.legacy && !entry.range
    && entry.identity?.commitHashes?.some(value => String(value).toLowerCase() === hash.toLowerCase())
    && entry.identity?.assignmentUuids?.length === 1);
  return matches.length === 1 ? matches[0] : null;
}

export function suppressedRangesFromLedger(ledger) {
  const ranges = [];
  for (const entry of ledger?.corrections || []) {
    if (entry.range) { ranges.push([entry.range[0], entry.range[1]]); continue; }
    if (entry.type === 'renumber' && entry.to === RETIRED_TO_ZERO) { ranges.push([Number(entry.from), Number(entry.from)]); continue; }
    if (entry.type === 'void' || entry.type === 'suppress-only') {
      const n = Number(entry.from);
      if (Number.isSafeInteger(n) && n > 0) ranges.push([n, n]);
    }
    // Label-only foreign-project entries retire the label from the feed and the
    // floor (hash-scoped entries are handled separately via foreignCommitHashes).
    if (entry.type === 'foreign-project' && entry.identity?.labels?.length) {
      for (const label of entry.identity.labels) {
        const n = Number(label);
        if (Number.isSafeInteger(n) && n > 0) ranges.push([n, n]);
      }
    }
  }
  return ranges;
}

export function foreignCommitHashesFromLedger(ledger) {
  const set = new Set();
  for (const entry of ledger?.corrections || []) {
    if (entry.type !== 'foreign-project') continue;
    for (const hash of entry.identity?.commitHashes || []) set.add(hash);
  }
  return set;
}

export function foreignLabelsFromLedger(ledger) {
  const set = new Set();
  for (const entry of ledger?.corrections || []) {
    if (entry.type !== 'foreign-project') continue;
    for (const label of entry.identity?.labels || []) set.add(label);
  }
  return set;
}

export function voidedLabelsFromLedger(ledger) {
  const set = new Set();
  for (const entry of ledger?.corrections || []) {
    if (entry.type === 'renumber' && entry.to === RETIRED_TO_ZERO) { set.add(entry.from); continue; }
    if (entry.type === 'void' || entry.type === 'suppress-only') set.add(entry.from);
    if (entry.type === 'foreign-project') {
      for (const label of entry.identity?.labels || []) set.add(label);
    }
  }
  return set;
}

/**
 * Canonicalize one prompt-number label through the ledger.
 * Returns { number, voided, foreign } — `number` is the corrected label (or the
 * input when uncorrected), `voided` labels must never appear in any feed or
 * floor, `foreign` labels belong to another project's sequence.
 */
export function canonicalizePromptNumberLabel(label, ledger) {
  const raw = normalizePromptNumberLabel(label);
  if (!raw) return { number: null, voided: false, foreign: false };
  const map = renumberMapFromLedger(ledger);
  const voided = voidedLabelsFromLedger(ledger);
  const foreign = foreignLabelsFromLedger(ledger);
  // Mirror the legacy config lookup: exact label first, then the tilde-stripped
  // base ("1594~2" -> "1594"), then the pure numeric prefix.
  const base = raw.replace(/~\d+$/, '');
  const numeric = raw.match(/^\d+/)?.[0];
  const mapped = map[raw] != null ? map[raw]
    : (map[base] != null ? map[base]
      : (numeric != null && map[numeric] != null ? map[numeric] : raw));
  const voidTest = value => voided.has(value) || foreign.has(value);
  return {
    number: mapped,
    voided: voidTest(raw) || voidTest(base) || (numeric != null && voidTest(numeric))
      || voidTest(mapped),
    foreign: foreign.has(raw) || foreign.has(base) || (numeric != null && foreign.has(numeric))
      || foreign.has(mapped),
  };
}

/**
 * Foreign-project commit test for a single commit. Returns true when the commit
 * must be excluded from this project's numbering evidence: either its hash is a
 * recorded foreign-project correction, or its subject carries a
 * "[OTHERPROJECT PROMPT #NNN]" bracket tag that does not match any alias.
 */
export function isForeignPromptCommit({ hash = null, subject = '', aliasSet = null, ledger = null } = {}) {
  if (hash) {
    const normalized = String(hash).trim().toLowerCase();
    if (foreignCommitHashesFromLedger(ledger).has(normalized)) return true;
  }
  if (!aliasSet || aliasSet.size === 0) return false;
  const match = String(subject || '').match(/\[([A-Za-z][A-Za-z0-9 _-]*?)\s+PROMPT\s*#\d+/i);
  if (!match) return false;
  const norm = value => String(value || '').toLowerCase().replace(/[-_]/g, ' ').trim();
  const tag = norm(match[1]);
  for (const alias of aliasSet) {
    if (norm(alias) === tag) return false;
  }
  return true;
}

export function projectAliasSet(projectConfig) {
  const set = new Set();
  const slug = projectConfig?.slug ?? projectConfig?.name;
  if (slug) set.add(String(slug).toLowerCase());
  if (projectConfig?.display_name) set.add(String(projectConfig.display_name).toLowerCase());
  return set;
}

// ─────────────────────────────────────────────────────────────────────────────
// Loading (repository file + legacy config), with mtime-keyed caching

const stateCache = new Map();
let stateCacheHits = 0;
let stateCacheMisses = 0;

function ledgerReadCandidates(projectConfig) {
  const projectRoot = typeof projectConfig?.path === 'string' && projectConfig.path.trim()
    ? resolve(projectConfig.path)
    : null;
  const candidates = [];
  const configured = typeof projectConfig?.promptNumberCorrectionsPath === 'string'
    && projectConfig.promptNumberCorrectionsPath.trim()
    ? projectConfig.promptNumberCorrectionsPath.trim()
    : null;
  if (configured) {
    candidates.push(isAbsolute(configured) ? configured : (projectRoot ? join(projectRoot, configured) : configured));
  } else if (projectRoot) {
    for (const relative of PROMPT_NUMBER_CORRECTION_LEDGER_CANDIDATE_PATHS) {
      candidates.push(join(projectRoot, relative));
    }
  }
  return { projectRoot, candidates };
}

export function promptNumberCorrectionLedgerPath(projectConfig) {
  const { candidates } = ledgerReadCandidates(projectConfig);
  return candidates[0] || null;
}

function readDocAt(path, readFile) {
  try {
    const raw = String(readFile(path, 'utf8'));
    return { doc: JSON.parse(raw), path, raw };
  } catch {
    return null;
  }
}

function ledgerSignature(projectConfig, candidates) {
  const parts = candidates.map(path => {
    try {
      const stat = statSync(path);
      return `${path}:${stat.mtimeMs}`;
    } catch {
      return `${path}:missing`;
    }
  });
  const legacy = JSON.stringify({
    r: projectConfig?.renumberMap ?? null,
    s: projectConfig?.suppressedNumberRanges ?? null,
    p: projectConfig?.promptNumberCorrectionsPath ?? null,
  });
  return `${parts.join('|')}|${legacy}`;
}

/**
 * Load and merge the repository correction ledger plus the legacy config
 * corrections. Returns { ledger, path, source, conflicts, diagnostics }.
 * Cached by file mtime + legacy config shape; reset via
 * resetPromptNumberCorrectionLedgerCacheForTests().
 */
export function loadProjectPromptNumberCorrectionLedger(projectConfig, { readFile = readFileSync } = {}) {
  const { projectRoot, candidates } = ledgerReadCandidates(projectConfig);
  const signature = ledgerSignature(projectConfig, candidates);
  const cached = stateCache.get(signature);
  if (cached) {
    stateCacheHits += 1;
    return cached;
  }
  stateCacheMisses += 1;
  const project = projectConfig?.slug ?? projectConfig?.name ?? null;
  let repoDoc = null;
  let path = null;
  for (const candidate of candidates) {
    const read = readDocAt(candidate, readFile);
    if (read) { repoDoc = read.doc; path = candidate; break; }
  }
  let source = 'none';
  let repoMerge = null;
  if (repoDoc) {
    source = 'repository';
    const { valid, errors } = validatePromptNumberCorrectionLedger(repoDoc);
    repoMerge = mergePromptNumberCorrectionLedgers([
      { ...repoDoc, __source: 'repository' },
    ]);
    if (!valid) {
      repoMerge.diagnostics.push({
        severity: 'error',
        message: `repository ledger '${path}' failed validation; corrections were partially applied`,
        errors,
      });
    }
  }
  const legacyDoc = {
    schemaVersion: PROMPT_NUMBER_CORRECTION_LEDGER_SCHEMA_VERSION,
    project: project ? String(project).toLowerCase() : null,
    updatedAt: new Date().toISOString(),
    corrections: legacyConfigCorrections(projectConfig, { project }),
  };
  const merged = mergePromptNumberCorrectionLedgers([
    ...(repoMerge ? [{ ...repoMerge.ledger, __source: 'repository' }] : []),
    { ...legacyDoc, __source: 'legacy-config' },
  ]);
  const result = {
    ledger: merged.ledger,
    path,
    projectRoot,
    source: merged.ledger.corrections.length ? source : 'none',
    conflicts: merged.conflicts,
    diagnostics: [...(repoMerge?.diagnostics || []), ...merged.diagnostics],
    legacyImported: legacyDoc.corrections.length,
  };
  stateCache.set(signature, result);
  while (stateCache.size > 256) {
    stateCache.delete(stateCache.keys().next().value);
  }
  return result;
}

/**
 * The single derived correction state consumers read. Includes the renumber
 * map, suppressed ranges, foreign evidence sets, and a cache signature so
 * evidence caches (projection/authority) can key on correction changes.
 */
export function projectPromptNumberCorrectionState(projectConfig, { readFile } = {}) {
  const loaded = loadProjectPromptNumberCorrectionLedger(projectConfig, { readFile });
  return {
    ledger: loaded.ledger,
    path: loaded.path,
    source: loaded.source,
    conflicts: loaded.conflicts,
    diagnostics: loaded.diagnostics,
    legacyImported: loaded.legacyImported,
    renumberMap: renumberMapFromLedger(loaded.ledger),
    suppressedRanges: suppressedRangesFromLedger(loaded.ledger),
    foreignCommitHashes: foreignCommitHashesFromLedger(loaded.ledger),
    foreignLabels: foreignLabelsFromLedger(loaded.ledger),
    voidedLabels: voidedLabelsFromLedger(loaded.ledger),
    aliases: projectAliasSet(projectConfig),
    signature: JSON.stringify({
      map: renumberMapFromLedger(loaded.ledger),
      ranges: suppressedRangesFromLedger(loaded.ledger),
      foreign: [...foreignCommitHashesFromLedger(loaded.ledger)].sort(),
    }),
  };
}

export function promptNumberCorrectionLedgerCacheDiagnostics() {
  return { size: stateCache.size, hits: stateCacheHits, misses: stateCacheMisses };
}

export function resetPromptNumberCorrectionLedgerCacheForTests() {
  stateCache.clear();
  stateCacheHits = 0;
  stateCacheMisses = 0;
}

// ─────────────────────────────────────────────────────────────────────────────
// Atomic persistence (write to the primary deterministic path)

export function writePromptNumberCorrectionLedger(projectConfig, doc, {
  writeFile = writeFileSync,
  rename = renameSync,
  mkdir = null,
} = {}) {
  const target = promptNumberCorrectionLedgerPath(projectConfig);
  if (!target) return { path: null, error: 'no project path; cannot derive a ledger location' };
  try {
    const { valid, errors } = validatePromptNumberCorrectionLedger(doc);
    if (!valid) return { path: target, error: `ledger failed validation: ${errors.join('; ')}` };
    if (mkdir) mkdir(dirname(target), { recursive: true });
    const text = `${JSON.stringify({ ...doc, updatedAt: new Date().toISOString() }, null, 2)}\n`;
    const tmp = `${target}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`;
    writeFile(tmp, text, 'utf8');
    rename(tmp, target); // atomic on the same volume
    resetPromptNumberCorrectionLedgerCacheForTests();
    return { path: target, error: null };
  } catch (error) {
    return { path: target, error: String(error?.message || error) };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Local database mirror (rebuilt from repository state on startup)

export function ensurePromptNumberCorrectionMirrorSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS prompt_number_corrections (
      correction_id        TEXT NOT NULL,
      project              TEXT NOT NULL,
      disposition          TEXT NOT NULL,
      from_label           TEXT NOT NULL,
      to_label             TEXT,
      range_start          INTEGER,
      range_end            INTEGER,
      identity_json        TEXT NOT NULL DEFAULT '{}',
      reason               TEXT NOT NULL DEFAULT '',
      recorded_at          TEXT NOT NULL DEFAULT '',
      source               TEXT NOT NULL DEFAULT 'repository',
      legacy               INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (project, correction_id)
    );
    CREATE INDEX IF NOT EXISTS idx_prompt_number_corrections_project
      ON prompt_number_corrections (project);
  `);
}

/**
 * Rebuild the local correction mirror for one project from repository state.
 * Additive-only with respect to the ledger document: the project's mirror rows
 * are replaced wholesale from the merged ledger, which itself contains the
 * repository file plus the legacy config import — a config wipe therefore
 * cannot resurrect a retired number because the repository file survives.
 */
export function rebuildPromptNumberCorrectionMirror(db, project, ledger, { now = new Date().toISOString() } = {}) {
  ensurePromptNumberCorrectionMirrorSchema(db);
  const key = String(project || '').trim().toLowerCase();
  if (!key) return { project, rebuilt: 0 };
  db.prepare(`DELETE FROM prompt_number_corrections WHERE project = ?`).run(key);
  const insert = db.prepare(`
    INSERT INTO prompt_number_corrections
      (correction_id, project, disposition, from_label, to_label, range_start, range_end,
       identity_json, reason, recorded_at, source, legacy)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  let rebuilt = 0;
  for (const entry of ledger?.corrections || []) {
    insert.run(
      entry.id,
      key,
      entry.type,
      entry.from,
      entry.to,
      entry.range?.[0] ?? null,
      entry.range?.[1] ?? null,
      JSON.stringify(entry.identity || {}),
      entry.reason || '',
      entry.recordedAt || now,
      entry.source || 'repository',
      entry.legacy ? 1 : 0,
    );
    rebuilt += 1;
  }
  return { project: key, rebuilt };
}

export function readPromptNumberCorrectionMirror(db, project) {
  ensurePromptNumberCorrectionMirrorSchema(db);
  const key = String(project || '').trim().toLowerCase();
  const rows = db.prepare(`
    SELECT * FROM prompt_number_corrections WHERE project = ? ORDER BY correction_id ASC
  `).all(key);
  return {
    schemaVersion: PROMPT_NUMBER_CORRECTION_LEDGER_SCHEMA_VERSION,
    project: key,
    updatedAt: rows[0]?.recorded_at || null,
    corrections: rows.map(row => ({
      id: row.correction_id,
      type: row.disposition,
      from: row.from_label,
      to: row.to_label,
      range: row.range_start != null && row.range_end != null ? [row.range_start, row.range_end] : null,
      identity: (() => { try { return JSON.parse(row.identity_json || '{}'); } catch { return {}; } })(),
      reason: row.reason,
      recordedAt: row.recorded_at,
      source: row.source,
      legacy: row.legacy === 1,
    })),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// Dry-run repair inventory (reports proposed canonical changes, mutates nothing)

/**
 * Inventory every numbering surface for one project and report the proposed
 * canonical changes WITHOUT mutation. The later data-migration prompt uses this
 * to perform portfolio-wide historical repairs.
 *
 * Optional readers let callers test without real data:
 *   - readCompletionLogContent: () => string  (raw COMPLETION_LOG.md content)
 *   - readGitHistory:          () => string  (hash\x1fsubject lines)
 *   - queueRows / assignmentRows: pre-fetched arrays; or pass `db` to query.
 */
export function inventoryPromptNumberCorrectionRepair(projectConfig, {
  db = null,
  readCompletionLogContent = null,
  readGitHistory = null,
  queueRows = null,
  assignmentRows = null,
} = {}) {
  const state = projectPromptNumberCorrectionState(projectConfig);
  const project = projectConfig?.slug ?? projectConfig?.name ?? projectConfig?.path ?? null;
  const repairs = [];
  const stats = {
    total: 0, canonicalized: 0, suppressed: 0, foreign: 0, voided: 0, unchanged: 0, missingIdentity: 0,
  };
  const record = ({ surface, identity, observed }) => {
    stats.total += 1;
    const canonical = canonicalizePromptNumberLabel(observed, state.ledger);
    const hash = identity.commitHash ? String(identity.commitHash).toLowerCase() : null;
    const foreignByHash = hash ? state.foreignCommitHashes.has(hash) : false;
    const disposition = foreignByHash ? 'foreign-project'
      : (canonical.foreign ? 'foreign-project'
        : (canonical.voided ? 'void'
          : (canonical.number !== null && canonical.number !== observed ? 'renumber' : 'unchanged')));
    const proposed = disposition === 'renumber'
      ? { surface, identity, observed, canonical: canonical.number, disposition, proposal: `relabel #${observed} -> #${canonical.number}` }
      : disposition === 'void'
        ? { surface, identity, observed, canonical: null, disposition, proposal: `retire #${observed} from ${surface} feed` }
        : disposition === 'foreign-project'
          ? { surface, identity, observed, canonical: null, disposition, proposal: `exclude foreign evidence (#${observed}) from ${surface}` }
          : { surface, identity, observed, canonical: observed, disposition, proposal: 'no change' };
    if (disposition === 'renumber') stats.canonicalized += 1;
    else if (disposition === 'void') stats.voided += 1;
    else if (disposition === 'foreign-project') stats.foreign += 1;
    else if (disposition === 'unchanged') stats.unchanged += 1;
    else stats.suppressed += 1;
    if (!identity.commitHash && !identity.assignmentUuid && !identity.completionRegistrationId && !identity.label) {
      stats.missingIdentity += 1;
    }
    repairs.push(proposed);
  };

  // 1. Completion-log evidence (main + archive).
  if (typeof readCompletionLogContent === 'function') {
    const content = String(readCompletionLogContent() || '');
    const compactRow = /^\|\s*#(\d+(?:[a-z]+)?(?:~\d+)?)\s*\|[^|]*\|([^|]*)\|([^|]*)\|/gim;
    let match;
    while ((match = compactRow.exec(content)) !== null) {
      if (/^\s*chore:\s*(?:record\s+)?completion log for prompt\b/i.test(match[2] || '')) continue;
      record({
        surface: 'completion-log',
        identity: { commitHash: match[3] || null, label: String(match[1]).toLowerCase() },
        observed: String(match[1]).toLowerCase(),
      });
    }
    const heading = /^#{1,4}\s*(?:PROMPT\s*)?#(\d+(?:[a-z]+)?(?:~\d+)?)\b/gim;
    while ((match = heading.exec(content)) !== null) {
      record({
        surface: 'completion-log',
        identity: { label: String(match[1]).toLowerCase() },
        observed: String(match[1]).toLowerCase(),
      });
    }
  }

  // 2. Git commit evidence.
  if (typeof readGitHistory === 'function') {
    for (const line of String(readGitHistory() || '').split(/\r?\n/)) {
      if (!line) continue;
      const [hash, ...subjectParts] = line.split('\x1f');
      const subject = subjectParts.join('\x1f') || hash;
      const numbers = [...String(subject).matchAll(/#(\d+(?:[a-z]+)?)/gi)].map(m => m[1].toLowerCase());
      for (const label of new Set(numbers)) {
        record({
          surface: 'git',
          identity: { commitHash: /^[a-f0-9]{7,64}$/i.test(hash) ? hash.toLowerCase() : null, label },
          observed: label,
        });
      }
    }
  }

  // 3. Queue rows (db or injected).
  const rows = Array.isArray(queueRows) ? queueRows : (db ? (() => {
    try {
      return db.prepare(`SELECT id, prompt_number FROM prompts WHERE project = ? AND prompt_number IS NOT NULL`).all(String(project));
    } catch { return []; }
  })() : []);
  for (const row of rows) {
    record({
      surface: 'queue-row',
      identity: { label: String(row?.prompt_number || '').toLowerCase() },
      observed: String(row?.prompt_number || '').toLowerCase(),
    });
  }

  // 4. Assignment rows (db or injected).
  const assignments = Array.isArray(assignmentRows) ? assignmentRows : (db ? (() => {
    try {
      return db.prepare(`SELECT assignment_id, assigned_number, canonical_number FROM prompt_number_assignments WHERE project = ?`).all(String(project));
    } catch { return []; }
  })() : []);
  for (const row of assignments) {
    const label = String(row?.canonical_number ?? row?.assigned_number ?? '').toLowerCase();
    if (!label) continue;
    record({
      surface: 'assignment',
      identity: { assignmentUuid: row?.assignment_id ? String(row.assignment_id) : null, label },
      observed: label,
    });
  }

  return {
    project: project ? String(project).toLowerCase() : null,
    mutated: false,
    ledgerPath: state.path,
    ledgerSource: state.source,
    ledgerCorrections: state.ledger.corrections.length,
    legacyImported: state.legacyImported,
    diagnostics: state.diagnostics,
    conflicts: state.conflicts,
    stats,
    repairs,
  };
}
