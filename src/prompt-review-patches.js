export const REVIEW_PATCH_ANCHOR_NOT_FOUND = 'anchor_not_found';
export const REVIEW_PATCH_DUPLICATE_ANCHOR = 'duplicate_anchor';
export const REVIEW_PATCH_INVALID = 'invalid_patch';

export const REVIEW_PATCH_USER_MESSAGES = {
  [REVIEW_PATCH_INVALID]: 'Could not apply this suggested patch because it was incomplete. Please edit manually.',
};

function displayAnchor(anchor) {
  const maximumLength = 200;
  return JSON.stringify(anchor.length > maximumLength ? `${anchor.slice(0, maximumLength - 1)}…` : anchor);
}

function anchorNotFoundMessage(anchor) {
  return `Could not apply this suggested patch because the matching text was not found, even after whitespace-normalized matching. Searched for: ${displayAnchor(anchor)}. Please edit manually.`;
}

function duplicateAnchorMessage(matchCount) {
  return `This patch matched ${matchCount} places, so Orbit did not change the prompt automatically.`;
}

function findExactMatches(text, needle) {
  const matches = [];
  let offset = 0;
  while (needle && offset <= text.length) {
    const start = text.indexOf(needle, offset);
    if (start === -1) break;
    matches.push({ start, end: start + needle.length, normalized: false });
    offset = start + 1;
  }
  return matches;
}

function normalizeWhitespaceWithOffsets(text) {
  const characters = [];
  let normalized = '';
  for (let index = 0; index < text.length;) {
    if (/\s/.test(text[index])) {
      const start = index;
      while (index < text.length && /\s/.test(text[index])) index += 1;
      normalized += ' ';
      characters.push({ start, end: index });
    } else {
      normalized += text[index];
      characters.push({ start: index, end: index + 1 });
      index += 1;
    }
  }
  return { normalized, characters };
}

function findWhitespaceNormalizedMatches(text, anchor) {
  const source = normalizeWhitespaceWithOffsets(text);
  const normalizedAnchor = normalizeWhitespaceWithOffsets(anchor).normalized;
  const matches = [];
  let offset = 0;
  while (normalizedAnchor && offset <= source.normalized.length) {
    const index = source.normalized.indexOf(normalizedAnchor, offset);
    if (index === -1) break;
    const firstCharacter = source.characters[index];
    const lastCharacter = source.characters[index + normalizedAnchor.length - 1];
    matches.push({ start: firstCharacter.start, end: lastCharacter.end, normalized: true });
    offset = index + 1;
  }
  return matches;
}

/**
 * Best-effort "what was this patch aiming at?" for an anchor that cannot be
 * placed. Purely local string work — no model call — because an unplaceable
 * patch must never cost a second review round just to explain itself.
 *
 * An anchor is unplaceable precisely because Orbit does not know where it
 * belongs, so it equally cannot know what the text would sit beside or
 * contradict. Nothing here is ever auto-inserted; the nearest passage exists so
 * the operator can see whether the patch is a rewrite of something real (a
 * prefix matches) or entirely new prose (nothing matches), which is the case
 * that can silently contradict what the prompt already says.
 */
function nearestAnchorContext(text, anchor) {
  const source = String(text || '');
  const needle = String(anchor || '');
  if (!source || needle.length < 12) return null;
  // Longest leading prefix of the anchor that appears in the prompt. Stepping
  // down in chunks keeps this linear enough for prompt-sized inputs.
  let best = 0;
  for (let length = needle.length; length >= 12; length -= Math.max(1, Math.floor(length / 12))) {
    if (source.includes(needle.slice(0, length))) { best = length; break; }
  }
  if (!best) return null;
  const index = source.indexOf(needle.slice(0, best));
  if (index === -1) return null;
  const lineStart = source.lastIndexOf('\n', index) + 1;
  const lineEndRaw = source.indexOf('\n', index);
  const lineEnd = lineEndRaw === -1 ? source.length : lineEndRaw;
  return {
    matchedPrefixLength: best,
    anchorLength: needle.length,
    line: source.slice(0, index).split('\n').length,
    passage: source.slice(lineStart, lineEnd).trim().slice(0, 400),
    // A prefix that covers most of the anchor means the reviewer was rewriting
    // real text; a short one means it largely invented the quote.
    looksLikeRewrite: best / needle.length >= 0.5,
  };
}

function locateAnchor(text, anchor) {
  const exactMatches = findExactMatches(text, anchor);
  if (exactMatches.length > 0) return exactMatches;
  return findWhitespaceNormalizedMatches(text, anchor);
}

function rewrapReplacement(replacement, matchedText) {
  // For a single-line replacement over a wrapped anchor, retain the first line's
  // indent and wrap at the original widest line. Explicit replacement newlines win.
  if (!matchedText.includes('\n') || /\r?\n/.test(replacement)) return replacement;
  const lines = matchedText.split(/\r?\n/);
  const firstIndent = (lines[0].match(/^\s*/) || [''])[0];
  const continuationIndent = (lines[1]?.match(/^\s*/) || [firstIndent])[0];
  const width = Math.max(...lines.map((line) => line.length));
  const words = replacement.trim().split(/\s+/).filter(Boolean);
  const output = [];
  let line = firstIndent;
  for (const word of words) {
    const separator = line.trim() ? ' ' : '';
    if (line.trim() && line.length + separator.length + word.length > width) {
      output.push(line);
      line = `${continuationIndent}${word}`;
    } else {
      line += `${separator}${word}`;
    }
  }
  return output.length > 0 ? [...output, line].join('\n') : replacement;
}

export function normalizeReviewPatch(raw, index = 0) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const operation = typeof raw.operation === 'string' && raw.operation.trim()
    ? raw.operation.trim()
    : 'replace_text';
  const anchor = typeof raw.anchor === 'string' ? raw.anchor : '';
  const replacement = typeof raw.replacement === 'string' ? raw.replacement : '';
  if (!anchor) return null;
  if (!['replace_section', 'replace_text', 'insert_after', 'insert_before'].includes(operation)) return null;
  return {
    operation,
    anchor,
    replacement,
    reason: typeof raw.reason === 'string' ? raw.reason : '',
    findingIndex: Number.isInteger(raw.findingIndex) ? raw.findingIndex : index,
  };
}

export function normalizeReviewPatches(rawPatches) {
  if (!Array.isArray(rawPatches)) return [];
  return rawPatches
    .map((patch, index) => normalizeReviewPatch(patch, index))
    .filter(Boolean);
}

export function validateReviewPatches(originalPrompt, patches) {
  const source = typeof originalPrompt === 'string' ? originalPrompt : '';
  const normalized = normalizeReviewPatches(patches);
  const failures = [];

  normalized.forEach((patch, index) => {
    if (!patch.anchor) {
      failures.push({ index, code: REVIEW_PATCH_INVALID, message: REVIEW_PATCH_USER_MESSAGES[REVIEW_PATCH_INVALID], patch });
      return;
    }
    const matches = locateAnchor(source, patch.anchor);
    if (matches.length === 0) {
      failures.push({
        index,
        code: REVIEW_PATCH_ANCHOR_NOT_FOUND,
        message: anchorNotFoundMessage(patch.anchor),
        patch,
        nearest: nearestAnchorContext(source, patch.anchor),
      });
    } else if (matches.length > 1) {
      failures.push({ index, code: REVIEW_PATCH_DUPLICATE_ANCHOR, message: duplicateAnchorMessage(matches.length), patch });
    } else {
      // Resolution data is internal: callers continue to receive only the review patch schema.
      Object.defineProperty(patch, 'match', { value: matches[0], enumerable: false });
    }
  });

  return {
    ok: failures.length === 0,
    patches: normalized,
    failures,
  };
}

/**
 * `partial` applies every patch whose anchor resolves unambiguously and skips
 * the rest, instead of discarding the whole review when one anchor fails.
 *
 * The invariant worth keeping is "never apply a patch we are unsure about" —
 * not "apply all or none". Those were conflated, and the cost is concrete: a
 * HIGH_RISK review on 2026-08-15 carried four patches, three of which resolved
 * cleanly, and the operator got none of them because the fourth was anchored to
 * a sentence the reviewer had paraphrased rather than quoted. Roughly half of
 * all patches attached to OPTIONAL findings fail to anchor, so with several
 * patches per review the all-or-nothing rule discards good revisions most of
 * the time.
 *
 * Default stays all-or-nothing so existing callers and the "without mutation"
 * contract tests are unaffected; the operator-facing apply path opts in.
 */
export function applyReviewPatches(originalPrompt, patches, { partial = false } = {}) {
  const validation = validateReviewPatches(originalPrompt, patches);
  if (!validation.ok && !partial) {
    return {
      ok: false,
      content: originalPrompt,
      patches: validation.patches,
      failures: validation.failures,
    };
  }

  let content = String(originalPrompt || '');
  let offset = 0;
  // Offsets accumulate left-to-right, so the edits must be walked in document
  // order. Patch array order is reviewer-chosen and need not be positional; a
  // later-listed patch that sits earlier in the text would otherwise shift every
  // subsequent slice and corrupt the prompt.
  const applicable = validation.patches
    .filter(patch => patch.match)
    .sort((left, right) => left.match.start - right.match.start);
  for (const patch of applicable) {
    const match = patch.match;
    const start = match.start + offset;
    const end = match.end + offset;
    const matchedText = content.slice(start, end);
    const replacement = patch.operation === 'replace_text' || patch.operation === 'replace_section'
      ? rewrapReplacement(patch.replacement, matchedText)
      : patch.replacement;
    if (patch.operation === 'insert_after') {
      content = `${content.slice(0, end)}${replacement}${content.slice(end)}`;
      offset += replacement.length;
    } else if (patch.operation === 'insert_before') {
      content = `${content.slice(0, start)}${replacement}${content.slice(start)}`;
      offset += replacement.length;
    } else {
      content = `${content.slice(0, start)}${replacement}${content.slice(end)}`;
      offset += replacement.length - (end - start);
    }
  }

  return {
    // `ok` still means "every patch landed", so callers gating on it keep their
    // meaning. Partial callers read appliedCount/failures to report the split.
    ok: validation.failures.length === 0,
    content,
    patches: validation.patches,
    applied: applicable,
    appliedCount: applicable.length,
    skippedCount: validation.failures.length,
    failures: validation.failures,
  };
}
