// ============================================================
// Orbit Glossary - public docs export
// ============================================================

import { slugify } from './parser.js';
import { classifyGlossaryEntry, normalizeVisibilityKey, VISIBILITY } from './public-visibility.js';

export function stableStringify(obj, indent = 2) {
  const seen = new WeakSet();
  const sortKeys = (value) => {
    if (Array.isArray(value)) return value.map(sortKeys);
    if (value && typeof value === 'object') {
      if (seen.has(value)) return null;
      seen.add(value);
      const sorted = {};
      for (const key of Object.keys(value).sort()) {
        sorted[key] = sortKeys(value[key]);
      }
      return sorted;
    }
    return value;
  };
  return JSON.stringify(sortKeys(obj), null, indent) + '\n';
}

// The corpus disambiguates several terms with a trailing parenthetical --
// "Promote (Sandbox)", "Apollo tier (different concept)", "Llama (model)" --
// while cross-references usually write the bare term. Matching on the stripped
// form in both directions is what keeps "Promote" linking to "Promote
// (Sandbox)", and, more importantly, stops a qualified reference to a blocked
// term from slipping into public data as an unrecognised external candidate.
function stripQualifier(term) {
  return String(term || '').replace(/\s*\([^)]*\)\s*$/, '');
}

export function buildGlossaryLookup(entries, { includeBlocked = false } = {}) {
  const lookup = new Map();
  const visible = entries.filter((entry) => includeBlocked || classifyGlossaryEntry(entry).includeInPublicExport);

  const register = (entry, alias) => {
    const key = normalizeVisibilityKey(alias);
    if (!key || lookup.has(key)) return;
    lookup.set(key, {
      term: entry.term,
      slug: entry.slug || slugify(entry.term),
      entry,
      visibility: classifyGlossaryEntry(entry),
    });
  };

  // Exact terms and synonyms win before any stripped-qualifier alias claims a key.
  for (const entry of visible) {
    for (const alias of [entry.term, ...(entry.synonyms || [])]) register(entry, alias);
  }
  for (const entry of visible) {
    for (const alias of [entry.term, ...(entry.synonyms || [])]) {
      const stripped = stripQualifier(alias);
      if (stripped && stripped !== alias) register(entry, stripped);
    }
  }

  return lookup;
}

export function resolveGlossaryReference(term, publicLookup, allLookup) {
  const keys = [normalizeVisibilityKey(term)];
  const strippedKey = normalizeVisibilityKey(stripQualifier(term));
  if (strippedKey && strippedKey !== keys[0]) keys.push(strippedKey);

  const publicMatch = keys.map((key) => publicLookup.get(key)).find(Boolean);
  if (publicMatch) {
    return {
      term,
      status: 'resolved',
      resolvedTerm: publicMatch.term,
      slug: publicMatch.slug,
    };
  }

  const blockedMatch = keys.map((key) => allLookup.get(key)).find(Boolean);
  if (blockedMatch) {
    return {
      term,
      status: 'unresolved',
      reason: blockedMatch.visibility.classification === VISIBILITY.INTERNAL_ONLY
        ? 'excluded-internal-only'
        : 'excluded-needs-review',
      visibility: blockedMatch.visibility.classification,
    };
  }

  return {
    term,
    status: 'external-candidate',
    reason: 'not-found-in-public-glossary',
  };
}

function publicFullEntry(entry) {
  const fullEntry = {};
  if (entry.fullEntry?.whatItIs) fullEntry.whatItIs = entry.fullEntry.whatItIs;
  if (entry.fullEntry?.orbitRelation) fullEntry.orbitRelation = entry.fullEntry.orbitRelation;
  return fullEntry;
}

// A "Going deeper" reference is only publishable when it points at a real
// public URL. The source corpus also carries internal pointers ("Orbit
// Reference Guide section 9.11", `~/.orbit/global/orbit-reference.md`) that
// would leak internal file paths onto a public page and render as dead text,
// so they are reported for review instead of exported.
export function publicGoingDeeper(entry) {
  return (entry.fullEntry?.goingDeeper || [])
    .filter((item) => /^https?:\/\//i.test(String(item?.url || '')))
    .map((item) => ({
      label: cleanReferenceLabel(item.label) || item.url,
      url: item.url,
    }));
}

function cleanReferenceLabel(label) {
  return String(label || '')
    .replace(/\s*-{3,}\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractPlaceholderWarnings(entry) {
  const warnings = [];
  const goingDeeper = entry.fullEntry?.goingDeeper || [];
  const published = publicGoingDeeper(entry);

  if (published.length === 0) {
    warnings.push({
      term: entry.term,
      type: 'missing-going-deeper',
      message: 'No public goingDeeper reference is available yet.',
    });
  }

  for (const item of goingDeeper) {
    if (!/^https?:\/\//i.test(String(item?.url || ''))) {
      warnings.push({
        term: entry.term,
        type: 'internal-going-deeper',
        message: 'Going deeper reference points at internal material and was not published.',
      });
    }
  }

  return warnings;
}

function toPublicGlossaryEntry(entry, publicLookup, allLookup) {
  const visibility = classifyGlossaryEntry(entry);
  const relatedTerms = (entry.fullEntry?.relatedTerms || [])
    .map((term) => resolveGlossaryReference(term, publicLookup, allLookup))
    .filter((related) => !related.reason?.startsWith('excluded-'));

  const publicEntry = {
    term: entry.term,
    slug: entry.slug || slugify(entry.term),
    synonyms: entry.synonyms || [],
    category: entry.category || '',
    shortDef: entry.shortDef || '',
    fullEntry: publicFullEntry(entry),
    relatedTerms,
    commonOps: entry.fullEntry?.commonOps || [],
    whenToUse: entry.fullEntry?.whenToUse || '',
    goingDeeper: publicGoingDeeper(entry),
    visibility,
  };

  return publicEntry;
}

export function buildPublicGlossaryExport(entries, { includeBlockedReport = false } = {}) {
  const allLookup = buildGlossaryLookup(entries, { includeBlocked: true });
  const publicLookup = buildGlossaryLookup(entries);
  const blockedTerms = [];
  const publicEntries = [];
  const contentWarnings = [];
  const unresolvedRelatedTerms = [];

  for (const entry of entries) {
    const visibility = classifyGlossaryEntry(entry);
    if (!visibility.includeInPublicExport) {
      blockedTerms.push({
        term: entry.term,
        slug: entry.slug || slugify(entry.term),
        category: entry.category || '',
        visibility,
      });
      continue;
    }

    const publicEntry = toPublicGlossaryEntry(entry, publicLookup, allLookup);
    publicEntries.push(publicEntry);
    contentWarnings.push(...extractPlaceholderWarnings(entry));

    for (const related of publicEntry.relatedTerms) {
      if (related.status !== 'resolved') {
        unresolvedRelatedTerms.push({
          sourceTerm: entry.term,
          ...related,
        });
      }
    }
  }

  const visibilitySummary = publicEntries.reduce((summary, entry) => {
    const key = entry.visibility.classification;
    summary[key] = (summary[key] || 0) + 1;
    return summary;
  }, {});

  // Every source entry is accounted for: published, or excluded under a named
  // reason. The counts ship in the export so the website can tell a reader that
  // content is deliberately held back instead of silently dropping it. The
  // excluded terms themselves are never named in public data.
  const exclusionSummary = blockedTerms.reduce((summary, blocked) => {
    const key = blocked.visibility.classification;
    const bucket = summary.find((item) => item.classification === key);
    if (bucket) {
      bucket.count += 1;
      return summary;
    }
    summary.push({
      classification: key,
      count: 1,
      reason: blocked.visibility.reason,
    });
    return summary;
  }, []);

  const payload = {
    schemaVersion: 2,
    generatedAt: null,
    sourcePath: 'src/glossary/data/glossary.json',
    sourceEntryCount: entries.length,
    entryCount: publicEntries.length,
    entries: publicEntries,
    visibilitySummary,
    blockedTermCount: blockedTerms.length,
    exclusionSummary,
    unresolvedRelatedTerms,
    contentWarnings,
    buildNotes: [
      'Generated from the built glossary JSON, not dashboard runtime state.',
      'Internal-only terms are blocked from the public website data export.',
      'Unresolved related terms are marked as external candidates instead of internal links.',
      'Every source entry is either exported or counted in exclusionSummary; sourceEntryCount === entryCount + blockedTermCount.',
    ],
  };

  if (includeBlockedReport) {
    payload._buildReport = {
      blockedTerms,
      placeholderWarningCount: contentWarnings.length,
    };
  }

  return payload;
}
