// ============================================================
// Orbit Glossary — fuzzy search ranker (Subtask B)
// ============================================================
//
// Pure logic: given a list of GlossaryEntry objects and a query
// string, return ranked results.
//
// Per glossary-system-spec-v1.md §"Search":
//   Fuzzy search across:
//   - Entry titles
//   - Synonyms (e.g., "fork" finds "Branch")
//   - Entry content
//   - Common phrasings (e.g., "how do I undo" finds "Revert" and "Reset")
//
// Ranking weights (highest to lowest):
//   1. Exact term match (case-insensitive)         → 1000
//   2. Term starts with query                      →  500
//   3. Synonym exact match                         →  450
//   4. Synonym starts with query                   →  300
//   5. Term contains query                         →  200
//   6. Synonym contains query                      →  150
//   7. Short definition contains query             →  100
//   8. whatItIs / orbitRelation contains query     →   60
//   9. Bullets / whenToUse contains query          →   30
//
// All-token AND match: every whitespace-separated token in the
// query must appear somewhere in the entry to qualify. This avoids
// returning hundreds of weak hits for short queries.

const TOKEN_SPLIT_RE = /\s+/;

/**
 * Lowercase + trim.
 */
function norm(text) {
  return String(text || '').toLowerCase();
}

/**
 * Concat searchable text from a glossary entry.
 */
function entrySearchBundle(entry) {
  const fe = entry.fullEntry || {};
  const parts = [
    entry.term,
    ...(entry.synonyms || []),
    entry.shortDef || '',
    fe.whatItIs || '',
    fe.orbitRelation || '',
    fe.whenToUse || '',
    ...(fe.commonOps || []),
    ...(fe.relatedTerms || []),
  ];
  return norm(parts.filter(Boolean).join(' • '));
}

/**
 * Score a single entry against a normalized query.
 * Returns 0 if no match.
 */
export function scoreEntry(entry, query) {
  const q = norm(query).trim();
  if (!q) return 0;

  const tokens = q.split(TOKEN_SPLIT_RE).filter(Boolean);
  if (tokens.length === 0) return 0;

  const term = norm(entry.term);
  const synonyms = (entry.synonyms || []).map(norm);
  const shortDef = norm(entry.shortDef || '');
  const fe = entry.fullEntry || {};
  const fullText = norm(
    [
      fe.whatItIs,
      fe.orbitRelation,
      fe.whenToUse,
      ...(fe.commonOps || []),
    ]
      .filter(Boolean)
      .join(' • ')
  );

  const bundle = entrySearchBundle(entry);

  // AND match: every token must appear somewhere.
  for (const token of tokens) {
    if (!bundle.includes(token)) return 0;
  }

  let score = 0;

  // 1. Term-level signals (use the full normalized query)
  if (term === q) score += 1000;
  else if (term.startsWith(q)) score += 500;
  else if (term.includes(q)) score += 200;

  // 2. Synonym-level signals
  for (const syn of synonyms) {
    if (syn === q) {
      score += 450;
      break;
    } else if (syn.startsWith(q)) {
      score += 300;
      break;
    } else if (syn.includes(q)) {
      score += 150;
      break;
    }
  }

  // 3. Short definition / full content signals
  if (shortDef.includes(q)) score += 100;
  if (fullText.includes(q)) score += 60;

  // 4. Per-token weak signals (caps to keep ranking dominated by
  //    title/synonym matches).
  if (score === 0) {
    let perToken = 0;
    for (const token of tokens) {
      if (term.includes(token)) perToken += 40;
      else if (synonyms.some((s) => s.includes(token))) perToken += 25;
      else if (shortDef.includes(token)) perToken += 15;
      else if (fullText.includes(token)) perToken += 5;
    }
    score = Math.min(perToken, 90);
  }

  return score;
}

/**
 * Rank all entries by relevance to the query. Returns up to `limit`
 * results (default 50). Stable secondary sort by term ascending.
 */
export function searchEntries(entries, query, { limit = 50 } = {}) {
  if (!Array.isArray(entries)) return [];
  if (!query || !norm(query).trim()) return [];

  const scored = [];
  for (const entry of entries) {
    const score = scoreEntry(entry, query);
    if (score > 0) scored.push({ entry, score });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return String(a.entry.term).localeCompare(String(b.entry.term));
  });

  return scored.slice(0, limit);
}

/**
 * Group entries by category for the default modal browse view.
 * Returns ordered Map-like array of { category, entries }.
 * Entries inside each category are sorted alphabetically by term.
 */
export function groupByCategory(entries) {
  const groups = new Map();
  for (const entry of entries || []) {
    const cat = entry.category || 'Uncategorized';
    if (!groups.has(cat)) groups.set(cat, []);
    groups.get(cat).push(entry);
  }
  const result = [];
  for (const [category, list] of groups) {
    list.sort((a, b) => String(a.term).localeCompare(String(b.term)));
    result.push({ category, entries: list });
  }
  // Stable category order: alphabetical
  result.sort((a, b) => a.category.localeCompare(b.category));
  return result;
}
