// ============================================================
// Orbit Glossary — markdown parser (Subtask A)
// ============================================================
//
// Parses `context/orbit-glossary-v1.md` into GlossaryEntry objects.
//
// Per glossary-system-spec-v1.md §"Implementation Architecture":
//
// type GlossaryEntry = {
//   term: string;
//   synonyms: string[];
//   category: string;
//   shortDef: string;
//   fullEntry: {
//     whatItIs: string;
//     orbitRelation?: string;
//     commonOps?: string[];
//     whenToUse?: string;
//     relatedTerms: string[];
//     goingDeeper?: { label: string; url: string }[];
//   };
//   metadata: { addedAt: Date | null, lastUpdated: Date | null, submittedBy: 'sivants' | 'community' };
//   autoLink: 'always' | 'technical_context_only' | 'manual_only';
// };
//
// The corpus uses the schema:
//   ## <Category N: Name>            (category section heading)
//   ## <Term>                        (entry start)
//   ### Synonyms                     (text content; "None" if absent)
//   ### Category
//   ### Short definition (~30 words, 2 lines)
//   ### What it is (full)
//   ### How Orbit uses it            (Orbit-internal terms)
//   ### Common operations / use cases (bullet list, optional)
//   ### When you'd use it
//   ### Related terms                (comma-separated list)
//   ### Going deeper                 (markdown link, plain URL, or "None — ...")

import { classifyAutoLink, normalizeAutoLink } from './autolink.js';

const CATEGORY_HEADING_RE = /^##\s+Category\s+\d+\s*:\s*(.+?)\s*$/i;
const ENTRY_HEADING_RE = /^##\s+(?!Category\s+\d+\s*:)(.+?)\s*$/;
const SECTION_HEADING_RE = /^###\s+(.+?)\s*$/;
const FILE_END_MARKER_RE = /^\s*\*End of Category[^*]*\*\s*$/;

const SECTION_KEYS = {
  synonyms: 'synonyms',
  category: 'category',
  shortdef: 'shortDef',
  shortdefinition: 'shortDef',
  whatitis: 'whatItIs',
  howorbituses: 'orbitRelation',
  howorbitusesit: 'orbitRelation',
  howitrelatestoorbit: 'orbitRelation',
  orbitrelation: 'orbitRelation',
  commonoperations: 'commonOps',
  commonoperationsusecases: 'commonOps',
  whenyoudusethis: 'whenToUse',
  whenyoudusethisyourself: 'whenToUse',
  whenyoudusedoneyourself: 'whenToUse',
  whenyoudoneyourself: 'whenToUse',
  whenyoudoneit: 'whenToUse',
  whenyoudoneityourself: 'whenToUse',
  whenyoudoneitselt: 'whenToUse',
  whenyouduseit: 'whenToUse',
  whenyouduseityourself: 'whenToUse',
  relatedterms: 'relatedTerms',
  relatedconcepts: 'relatedTerms',
  goingdeeper: 'goingDeeper',
};

/**
 * Normalize a section heading to a canonical key.
 * Strips punctuation, parenthetical fragments, lowercases.
 */
function canonicalizeSectionHeading(heading) {
  return heading
    .toLowerCase()
    .replace(/\([^)]*\)/g, '') // drop "(~30 words, 2 lines)" / "(full)"
    .replace(/[^a-z]/g, '');
}

function resolveSectionKey(heading) {
  const canonical = canonicalizeSectionHeading(heading);
  // Direct match
  if (SECTION_KEYS[canonical]) return SECTION_KEYS[canonical];
  // Heuristic fallbacks
  if (canonical.startsWith('whenyoud')) return 'whenToUse';
  if (canonical.startsWith('whatitis')) return 'whatItIs';
  if (canonical.startsWith('shortdefinition') || canonical.startsWith('shortdef')) return 'shortDef';
  if (canonical.startsWith('howorbit') || canonical.startsWith('howitrelates')) return 'orbitRelation';
  if (canonical.startsWith('commonoperations') || canonical.startsWith('commonusecases')) return 'commonOps';
  if (canonical.startsWith('relatedterms') || canonical.startsWith('relatedconcepts')) return 'relatedTerms';
  if (canonical.startsWith('goingdeeper')) return 'goingDeeper';
  if (canonical.startsWith('synonyms')) return 'synonyms';
  if (canonical.startsWith('category')) return 'category';
  return null;
}

/**
 * Split a comma-separated terms list, ignoring "None".
 * Handles inline markdown like "[Branch]" by stripping brackets.
 */
function parseTermList(raw) {
  if (!raw) return [];
  const cleaned = raw
    .replace(/\r/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned || /^none$/i.test(cleaned) || /^none\b/i.test(cleaned)) return [];
  return cleaned
    .split(/\s*,\s*/)
    .map((s) => s.replace(/^\[+|\]+$/g, '').trim())
    .filter(Boolean);
}

/**
 * Extract bullet items from a block of lines.
 * Handles "- item" and "* item".
 */
function parseBulletList(blockLines) {
  const items = [];
  for (const raw of blockLines) {
    const line = raw.replace(/\r/g, '').trim();
    if (!line) continue;
    const m = line.match(/^[-*]\s+(.+)$/);
    if (m) items.push(m[1].trim());
  }
  return items;
}

/**
 * Extract URL(s) and label(s) from a "Going deeper" block.
 * Recognized formats:
 *   ([https://example.com/](https://example.com/))
 *   (https://example.com/)
 *   [Label](https://example.com/)
 *   https://example.com/
 *   None — primary documentation is the tool's website.   → []
 */
function parseGoingDeeper(blockLines) {
  const text = blockLines.join('\n').trim();
  if (!text) return [];
  if (/^none\b/i.test(text)) return [];

  const results = [];
  const seen = new Set();

  // [Label](url) — markdown links
  const mdLinkRe = /\[([^\]]+)\]\(([^)\s]+)\)/g;
  let m;
  while ((m = mdLinkRe.exec(text))) {
    const label = m[1].trim();
    const url = m[2].trim();
    // Skip cases where the label is itself a URL (the doubled-up
    // ([url](url)) form) and prefer the canonical bare URL entry.
    if (/^https?:\/\//i.test(label)) {
      if (!seen.has(url)) {
        results.push({ label: url, url });
        seen.add(url);
      }
    } else {
      if (!seen.has(url)) {
        results.push({ label, url });
        seen.add(url);
      }
    }
  }

  if (results.length > 0) return results;

  // Bare URL (with optional surrounding parens)
  const bareUrlRe = /https?:\/\/[^\s)]+/g;
  while ((m = bareUrlRe.exec(text))) {
    const url = m[0].replace(/[).,;]+$/, '');
    if (!seen.has(url)) {
      results.push({ label: url, url });
      seen.add(url);
    }
  }

  // If text describes a non-URL going-deeper reference (e.g. "Orbit
  // Reference Guide section 9.11"), we keep it as a labeled entry with
  // an empty URL so callers can render it as plain text.
  if (results.length === 0 && !/^none\b/i.test(text) && text.length < 200) {
    return [{ label: text.trim(), url: '' }];
  }

  return results;
}

function joinBlock(lines) {
  return lines
    .map((l) => l.replace(/\r/g, ''))
    .join('\n')
    .trim();
}

/**
 * Build a stable URL slug from a term: lowercase, dashes, no punctuation.
 */
export function slugify(term) {
  return String(term || '')
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-');
}

function finalizeEntry(state, defaultCategory, errors) {
  if (!state.term) return null;

  const synonymsText = joinBlock(state.sections.synonyms || []);
  const synonyms = parseTermList(synonymsText);

  const categoryText = joinBlock(state.sections.category || []);
  const category = categoryText && !/^none$/i.test(categoryText) ? categoryText : defaultCategory || '';

  const shortDef = joinBlock(state.sections.shortDef || []);
  const whatItIs = joinBlock(state.sections.whatItIs || []);
  const orbitRelation = joinBlock(state.sections.orbitRelation || []);
  const whenToUse = joinBlock(state.sections.whenToUse || []);
  const relatedTerms = parseTermList(joinBlock(state.sections.relatedTerms || []));

  const commonOpsBlock = state.sections.commonOps || [];
  let commonOps = parseBulletList(commonOpsBlock);
  if (commonOps.length === 0) {
    // Some entries use prose paragraphs instead of bullets; preserve as
    // a single string item if non-empty.
    const prose = joinBlock(commonOpsBlock);
    if (prose && !/^none\b/i.test(prose)) commonOps = [prose];
  }

  const goingDeeper = parseGoingDeeper(state.sections.goingDeeper || []);

  if (!shortDef && !whatItIs) {
    errors.push({
      term: state.term,
      issue: 'entry missing both shortDef and whatItIs',
      line: state.line,
    });
  }

  const fullEntry = {
    whatItIs,
    relatedTerms,
  };
  if (orbitRelation) fullEntry.orbitRelation = orbitRelation;
  if (commonOps.length > 0) fullEntry.commonOps = commonOps;
  if (whenToUse) fullEntry.whenToUse = whenToUse;
  if (goingDeeper.length > 0) fullEntry.goingDeeper = goingDeeper;

  const entry = {
    term: state.term,
    slug: slugify(state.term),
    synonyms,
    category,
    shortDef,
    fullEntry,
    metadata: {
      addedAt: null,
      lastUpdated: null,
      submittedBy: 'sivants',
    },
    autoLink: classifyAutoLink(state.term),
    sourceLine: state.line,
  };

  // Allow opt-in override if an editor ever inlines an `### autoLink`
  // directive (not currently in the corpus, but tolerate it).
  if (state.sections.autoLink) {
    entry.autoLink = normalizeAutoLink(joinBlock(state.sections.autoLink), state.term);
  }

  return entry;
}

/**
 * Parse a glossary markdown corpus into a list of entries.
 *
 * @param {string} markdown raw file contents
 * @returns {{ entries: GlossaryEntry[], errors: Array<{term?: string, issue: string, line: number}> }}
 */
export function parseGlossaryMarkdown(markdown) {
  if (typeof markdown !== 'string') {
    throw new TypeError('parseGlossaryMarkdown: markdown must be a string');
  }

  const lines = markdown.split(/\r?\n/);
  const entries = [];
  const errors = [];
  const seenTerms = new Set();

  let currentCategory = '';
  /** @type {{term: string, line: number, sections: Record<string, string[]>, currentSection: string | null} | null} */
  let state = null;

  const flush = () => {
    if (!state) return;
    const entry = finalizeEntry(state, currentCategory, errors);
    if (entry) {
      const key = entry.term.toLowerCase();
      if (seenTerms.has(key)) {
        errors.push({
          term: entry.term,
          issue: 'duplicate term — first occurrence kept',
          line: entry.sourceLine,
        });
      } else {
        seenTerms.add(key);
        entries.push(entry);
      }
    }
    state = null;
  };

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const line = raw.replace(/\r/g, '');

    if (FILE_END_MARKER_RE.test(line)) continue;

    const categoryMatch = line.match(CATEGORY_HEADING_RE);
    if (categoryMatch) {
      flush();
      currentCategory = categoryMatch[1].trim();
      continue;
    }

    const entryMatch = line.match(ENTRY_HEADING_RE);
    if (entryMatch && /^##\s/.test(line)) {
      flush();
      const term = entryMatch[1].trim();
      // Skip the file's H1 if it accidentally has H2 form (defensive).
      if (!term) continue;
      state = {
        term,
        line: i + 1,
        sections: {},
        currentSection: null,
      };
      continue;
    }

    const sectionMatch = line.match(SECTION_HEADING_RE);
    if (sectionMatch && state) {
      const key = resolveSectionKey(sectionMatch[1]);
      state.currentSection = key;
      if (key && !state.sections[key]) state.sections[key] = [];
      continue;
    }

    if (state && state.currentSection) {
      if (!state.sections[state.currentSection]) state.sections[state.currentSection] = [];
      state.sections[state.currentSection].push(line);
    }
  }

  flush();

  return { entries, errors };
}

/**
 * Convenience: parse + assert no critical errors. Throws on parse failure
 * (zero entries) so the build script fails fast.
 */
export function parseGlossaryStrict(markdown) {
  const result = parseGlossaryMarkdown(markdown);
  if (result.entries.length === 0) {
    throw new Error('parseGlossaryStrict: parser produced zero entries');
  }
  return result;
}
