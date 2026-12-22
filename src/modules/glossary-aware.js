// ============================================================
// Orbit Glossary - GlossaryAware browser compatibility shim
// ============================================================
//
// dashboard.html loads classic scripts from src/modules/. The source
// GlossaryAware implementation under src/glossary/ is ES module test
// source, so this file provides a classic-script browser surface.

(function () {
  'use strict';

  if (typeof window === 'undefined') return;

  const PARAGRAPH_BREAK = /\n\n+/g;

  function segmentText(text, matcher, options) {
    if (typeof text !== 'string' || !text) return [];
    if (!matcher || typeof matcher.scan !== 'function') {
      return [{ kind: 'text', text: text, start: 0, end: text.length }];
    }

    options = options || {};
    const streaming = !!options.streaming;
    const streamingDone = !!options.streamingDone;

    let scanLimit = text.length;
    if (streaming && !streamingDone) {
      scanLimit = lastSafeBoundary(text);
      if (scanLimit <= 0) {
        return [{ kind: 'text', text: text, start: 0, end: text.length, unscanned: true }];
      }
    }

    const scanText = scanLimit < text.length ? text.slice(0, scanLimit) : text;
    const matches = matcher.scan(scanText);
    const segments = [];
    let cursor = 0;

    matches.forEach(function (m) {
      if (m.start > cursor) {
        segments.push({
          kind: 'text',
          text: scanText.slice(cursor, m.start),
          start: cursor,
          end: m.start,
        });
      }
      segments.push({
        kind: 'term',
        text: m.matchText,
        entry: m.entry,
        start: m.start,
        end: m.end,
      });
      cursor = m.end;
    });

    if (cursor < scanText.length) {
      segments.push({
        kind: 'text',
        text: scanText.slice(cursor),
        start: cursor,
        end: scanText.length,
      });
    }

    if (scanLimit < text.length) {
      segments.push({
        kind: 'text',
        text: text.slice(scanLimit),
        start: scanLimit,
        end: text.length,
        unscanned: true,
      });
    }

    return segments;
  }

  function lastSafeBoundary(text) {
    if (typeof text !== 'string' || !text) return 0;

    const pbMatches = Array.from(text.matchAll(PARAGRAPH_BREAK));
    if (pbMatches.length > 0) {
      const last = pbMatches[pbMatches.length - 1];
      return last.index + last[0].length;
    }

    const fenceCount = countOccurrences(text, '```');
    if (fenceCount > 0 && fenceCount % 2 === 0) {
      const lastFenceEnd = text.lastIndexOf('```');
      if (lastFenceEnd >= 0) {
        let end = lastFenceEnd + 3;
        while (end < text.length && (text[end] === '\n' || text[end] === '\r')) end++;
        return end;
      }
    }

    if (text.endsWith('\n')) return text.length;
    return 0;
  }

  function endsAtBoundary(text) {
    return lastSafeBoundary(text) === (text || '').length;
  }

  function contentHash(text) {
    const s = String(text == null ? '' : text);
    const n = s.length;
    if (n === 0) return '0:0:0';
    let sum = 0;
    const step = Math.max(1, Math.floor(n / 4096));
    for (let i = 0; i < n; i += step) sum = (sum * 31 + s.charCodeAt(i)) | 0;
    const head = s.slice(0, 32).replace(/\s+/g, ' ');
    const tail = s.slice(Math.max(0, n - 32)).replace(/\s+/g, ' ');
    return n + ':' + sum + ':' + head + ':' + tail;
  }

  function countOccurrences(haystack, needle) {
    let count = 0;
    let idx = haystack.indexOf(needle);
    while (idx !== -1) {
      count++;
      idx = haystack.indexOf(needle, idx + needle.length);
    }
    return count;
  }

  window.OrbitGlossaryAware = {
    segmentText: segmentText,
    lastSafeBoundary: lastSafeBoundary,
    endsAtBoundary: endsAtBoundary,
    contentHash: contentHash,
  };

  if (typeof window.glossaryAwareWrap === 'function') return;

  let fallbackWalker = null;
  window.glossaryAwareWrap = function glossaryAwareWrap(rootEl, options) {
    const G = window.OrbitGlossary;
    if (!G || typeof G.createGlossaryWalker !== 'function') return false;
    if (!fallbackWalker) {
      fallbackWalker = G.createGlossaryWalker({
        matcher: G.getMatcher(),
        isExcludedElement: G.isExcludedElement,
        endsAtBoundary: G.endsAtBoundary || endsAtBoundary,
        contentHash: G.contentHash || contentHash,
        wireSpan: function (span, entry) {
          if (!span || !entry) return;
          span.addEventListener('click', function (ev) {
            ev.preventDefault();
            ev.stopPropagation();
            if (typeof window.openGlossaryModal === 'function') {
              window.openGlossaryModal(entry.slug || entry.term);
            }
          });
        },
      });
    }
    return fallbackWalker.glossaryAwareWrap(rootEl, options);
  };
})();
