// Board outline: the one place that decides which section an item belongs to,
// what number it carries, and what its title is.
//
// The renderer (store.render), the REST read (GET /boards/:id) and the move
// operation all call buildBoardOutline, so a card in the document, a row in the
// checklist and a row in the window rail always agree.
//
// Numbers follow section order and display order ONLY. Status never enters the
// computation: marking an item done must not renumber the board.
//
// Display order is additive ledger state (`ledger.layout.sections`), never an
// edit of board.html. The source document keeps its authored order; the layout
// only overrides which section an item shows under and where it sits in it.

const VOID_TAGS = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr']);
const ITEM_OPENING = /<([a-z][a-z0-9:-]*)\b[^>]*\bdata-board-item\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))[^>]*>/gi;
const HEADING = /<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1\s*>/i;
const LEAD_SECTION_KEY = 'lead';
const LEAD_SECTION_TITLE = 'Items';
const SUMMARY_LIMIT = 600;

export function matchingElementEnd(source, tagName, openingEnd) {
  const tagPattern = /<\/?\s*([a-z][a-z0-9:-]*)\b[^>]*>/gi;
  tagPattern.lastIndex = openingEnd;
  let depth = 1;
  let match;
  while ((match = tagPattern.exec(source))) {
    if (match[1].toLowerCase() !== tagName || VOID_TAGS.has(tagName)) continue;
    if (/^<\s*\//.test(match[0])) depth -= 1;
    else if (!/\/\s*>$/.test(match[0])) depth += 1;
    if (depth === 0) return { contentEnd: match.index, end: tagPattern.lastIndex };
  }
  return null;
}

function plainText(markup) {
  return String(markup || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

// The item's title is its first heading. When there is one, the card header
// prints it, so the body must not print it a second time.
export function splitItemHeading(body, slug) {
  const source = String(body || '');
  const match = HEADING.exec(source);
  if (!match) return { title: slug, body: source, hadHeading: false };
  const title = plainText(match[2]);
  if (!title) return { title: slug, body: source, hadHeading: false };
  return {
    title,
    body: `${source.slice(0, match.index)}${source.slice(match.index + match[0].length)}`,
    hadHeading: true,
  };
}

export function boardItemTitle(body, slug) {
  return splitItemHeading(body, slug).title;
}

// Top-level anchored elements, in document order. Nested anchors inside an
// anchor are not items of their own, matching how the renderer paints them.
export function scanBoardItems(html) {
  const source = String(html || '');
  const found = [];
  const opening = new RegExp(ITEM_OPENING.source, 'gi');
  let match;
  while ((match = opening.exec(source))) {
    const slug = match[2] || match[3] || match[4];
    const tagName = match[1].toLowerCase();
    const boundary = matchingElementEnd(source, tagName, opening.lastIndex);
    if (!slug || !boundary) continue;
    found.push({
      slug,
      start: match.index,
      end: boundary.end,
      body: source.slice(opening.lastIndex, boundary.contentEnd),
    });
    opening.lastIndex = boundary.end;
  }
  return found;
}

function sectionKeyFor(title, used) {
  const base = String(title || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'section';
  let key = base === LEAD_SECTION_KEY ? 'section-lead' : base;
  for (let suffix = 2; used.has(key); suffix += 1) key = `${base}-${suffix}`;
  used.add(key);
  return key;
}

function documentSections(source, anchored) {
  const insideItem = position => anchored.some(item => position >= item.start && position < item.end);
  const used = new Set([LEAD_SECTION_KEY]);
  const sections = [{ key: LEAD_SECTION_KEY, title: LEAD_SECTION_TITLE, position: -1 }];
  const heading = /<h2\b[^>]*>([\s\S]*?)<\/h2\s*>/gi;
  let match;
  while ((match = heading.exec(source))) {
    if (insideItem(match.index)) continue;
    const title = plainText(match[1]);
    if (!title) continue;
    const closing = /<\/h2\s*>$/.exec(match[0]);
    sections.push({ key: sectionKeyFor(title, used), title, position: match.index, closeAt: match.index + closing.index });
  }
  return sections;
}

// Where each document heading closes, by the section key the outline gave it.
// The renderer prints a section's remaining-work copy there. The lead section
// has no heading in the document, so it has no entry.
export function sectionHeadingCloses(html) {
  const source = String(html || '');
  return documentSections(source, scanBoardItems(source))
    .filter(section => section.closeAt !== undefined)
    .map(section => ({ key: section.key, at: section.closeAt }));
}

function firstSummary(source, anchored) {
  const insideItem = position => anchored.some(item => position >= item.start && position < item.end);
  const paragraph = /<p\b[^>]*>([\s\S]*?)<\/p\s*>/gi;
  let match;
  while ((match = paragraph.exec(source))) {
    if (insideItem(match.index)) continue;
    const text = plainText(match[1]);
    if (text) return text.length > SUMMARY_LIMIT ? `${text.slice(0, SUMMARY_LIMIT - 1)}…` : text;
  }
  return '';
}

function layoutLists(ledger) {
  const raw = ledger?.layout?.sections;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const lists = {};
  for (const [key, value] of Object.entries(raw)) {
    if (Array.isArray(value)) lists[key] = value.filter(slug => typeof slug === 'string');
  }
  return lists;
}

// The one place that recognises an item the author owns: its title starts with
// the author marker. The stored title keeps the marker; only what is displayed
// drops it and shows a "You" tag instead.
const AUTHOR_MARKER = /^\s*\[chris\]\s*/i;

export function authorMarkerSplit(title) {
  const value = String(title || '');
  const mine = AUTHOR_MARKER.test(value);
  return { mine, title: mine ? value.replace(AUTHOR_MARKER, '').trim() || value.trim() : value };
}

export function confirmLabelFor(item, title) {
  return item?.status === 'claimed' && authorMarkerSplit(title).mine ? 'Confirm' : 'Verify';
}

// What is left in a section, in the words the board uses for it. "Waiting" is
// an item that needs the author's OK, "to do" is everything else not finished,
// and finished is verified or dropped. The checklist heading and the heading in
// the board document print this same copy.
export function sectionCounts(items) {
  let waiting = 0;
  let todo = 0;
  let done = 0;
  for (const item of items) {
    const status = String(item?.status || 'open');
    if (status === 'shipped' || status === 'dropped') done += 1;
    else if (status === 'claimed') waiting += 1;
    else todo += 1;
  }
  const parts = [];
  if (waiting) parts.push(`${waiting} waiting for your OK`);
  if (todo) parts.push(`${todo} to do`);
  if (done) parts.push(waiting || todo ? `${done} done` : `All ${done} done`);
  return { waiting, todo, done, copy: parts.join(' · ') };
}

export function buildBoardOutline(html, ledger) {
  const source = String(html || '');
  const anchored = scanBoardItems(source);
  const sections = documentSections(source, anchored);
  const ledgerItems = ledger?.items || {};
  const natural = new Map(sections.map(section => [section.key, []]));
  const titles = new Map();
  const naturalSection = new Map();
  for (const entry of anchored) {
    const item = ledgerItems[entry.slug];
    if (!item || item.orphaned || titles.has(entry.slug)) continue;
    let owner = sections[0];
    for (const section of sections) if (section.position < entry.start) owner = section;
    titles.set(entry.slug, boardItemTitle(entry.body, entry.slug));
    naturalSection.set(entry.slug, owner.key);
    natural.get(owner.key).push(entry.slug);
  }

  // A layout list only counts for a section that still exists and an item that
  // is still tracked. The first list naming an item decides where it shows.
  const lists = layoutLists(ledger);
  const placed = new Map();
  const ordered = new Map(sections.map(section => [section.key, []]));
  for (const section of sections) {
    for (const slug of lists[section.key] || []) {
      if (!titles.has(slug) || placed.has(slug)) continue;
      placed.set(slug, section.key);
      ordered.get(section.key).push(slug);
    }
  }
  for (const section of sections) {
    for (const slug of natural.get(section.key)) {
      if (placed.has(slug)) continue;
      placed.set(slug, section.key);
      ordered.get(section.key).push(slug);
    }
  }

  const outlineSections = [];
  const outlineItems = {};
  let sectionNumber = 0;
  for (const section of sections) {
    const slugs = ordered.get(section.key);
    if (!slugs.length) continue;
    sectionNumber += 1;
    const counts = sectionCounts(slugs.map(slug => ledgerItems[slug]));
    outlineSections.push({ key: section.key, title: section.title, number: sectionNumber, items: slugs, counts: { waiting: counts.waiting, todo: counts.todo, done: counts.done }, count_copy: counts.copy });
    slugs.forEach((slug, index) => {
      const title = titles.get(slug);
      const marker = authorMarkerSplit(title);
      outlineItems[slug] = {
        slug,
        title,
        display_title: marker.title,
        mine: marker.mine,
        number: `${sectionNumber}.${index + 1}`,
        section: section.key,
        section_title: section.title,
        natural_section: naturalSection.get(slug),
        confirm_label: confirmLabelFor(ledgerItems[slug], title),
      };
    });
  }
  return { summary: firstSummary(source, anchored), sections: outlineSections, items: outlineItems };
}

export const boardOutlineInternals = Object.freeze({ LEAD_SECTION_KEY, plainText });
