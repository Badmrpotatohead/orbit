// ============================================================
// Orbit Glossary — DOM walker (#1853c)
// ============================================================
//
// Pure-logic factory that returns a `glossaryAwareWrap` function.
// Extracted from src/modules/glossary-ui.js so the walker is
// testable in JSDOM without the rest of the UI module's
// classic-script setup.
//
// Per glossary-system-spec-v1.md §"Excluded content regions":
//
//   Highlighting MUST NOT be applied to:
//     - <code>, <pre>           (code samples)
//     - <input>, <textarea>     (user-editable fields)
//     - <a>                     (links)
//     - file paths / git refs   (handled by the matcher)
//     - already-wrapped subtrees
//     - elements opting out via data-no-glossary
//
// All dependencies are injected so the walker can be exercised
// against a JSDOM document in tests, and against the real renderer
// document in production. The factory closes over a fresh WeakMap
// so each walker instance has its own cache.

const TEXT_NODE_MIN_LENGTH = 2;

/**
 * @typedef {Object} WalkerDeps
 * @property {{scan:(text:string)=>Array<{start:number,end:number,matchText:string,term:string,entry:any}>}} matcher
 * @property {(tagName:string)=>boolean} isExcludedElement
 * @property {(text:string)=>boolean} endsAtBoundary
 * @property {(text:string)=>string} contentHash
 * @property {(span:Element, entry:any)=>void} [wireSpan]
 *   Optional callback to attach popover/click handlers to a freshly
 *   wrapped span. In production this is the popover wiring from
 *   glossary-ui.js. In tests it can be a spy or no-op.
 * @property {Document} [doc]
 *   The Document to read globals from. Defaults to the runtime
 *   `document` global. Tests pass JSDOM's document explicitly.
 * @property {{SHOW_TEXT:number, FILTER_REJECT:number, FILTER_ACCEPT:number}} [nodeFilter]
 *   The NodeFilter constants. Defaults to the runtime `NodeFilter`.
 */

/**
 * Build a glossaryAwareWrap function with its own WeakMap cache.
 * @param {WalkerDeps} deps
 */
export function createGlossaryWalker(deps) {
  if (!deps || !deps.matcher) {
    throw new TypeError('createGlossaryWalker: matcher is required');
  }
  const matcher = deps.matcher;
  const isExcludedElement = deps.isExcludedElement || (() => false);
  const endsAtBoundary = deps.endsAtBoundary || (() => true);
  const contentHash = deps.contentHash || ((s) => String((s || '').length));
  const wireSpan = typeof deps.wireSpan === 'function' ? deps.wireSpan : null;

  // Resolve `document` and `NodeFilter` lazily so the same walker
  // instance can be created at module load and used later (in tests)
  // when JSDOM globals have been installed.
  const getDoc = () =>
    deps.doc ||
    (typeof document !== 'undefined' ? document : null);
  const getNodeFilter = () =>
    deps.nodeFilter ||
    (typeof NodeFilter !== 'undefined' ? NodeFilter : null);

  /** @type {WeakMap<Element, string>} */
  const cache = new WeakMap();

  function ancestorIsExcluded(node, root) {
    let el = node.parentElement;
    while (el && el !== root) {
      const tag = el.tagName;
      if (isExcludedElement(tag)) return true;
      if (el.classList && el.classList.contains('orbit-gloss-term')) return true;
      if (el.dataset && (el.dataset.noGlossary != null || el.dataset.glossSlug != null)) return true;
      el = el.parentElement;
    }
    return false;
  }

  function wrapTextNode(textNode, matches, doc) {
    const value = textNode.nodeValue;
    const frag = doc.createDocumentFragment();
    let cursor = 0;
    for (const m of matches) {
      if (m.start > cursor) {
        frag.appendChild(doc.createTextNode(value.slice(cursor, m.start)));
      }
      const span = doc.createElement('span');
      span.className = 'orbit-gloss-term';
      span.dataset.glossSlug = (m.entry && m.entry.slug) || '';
      span.textContent = m.matchText;
      if (wireSpan) wireSpan(span, m.entry);
      frag.appendChild(span);
      cursor = m.end;
    }
    if (cursor < value.length) {
      frag.appendChild(doc.createTextNode(value.slice(cursor)));
    }
    textNode.parentNode.replaceChild(frag, textNode);
  }

  /**
   * @param {Element} rootEl
   * @param {{streaming?:boolean, streamingDone?:boolean}} [options]
   * @returns {boolean} true when at least one text node was wrapped
   */
  function glossaryAwareWrap(rootEl, options) {
    if (!rootEl || rootEl.nodeType !== 1) return false;

    const opts = options || {};
    const streaming = !!opts.streaming;
    const streamingDone = !!opts.streamingDone;

    // Streaming gate: bail out if mid-paragraph and the stream is live.
    if (streaming && !streamingDone) {
      const textForBoundary = rootEl.textContent || '';
      if (!endsAtBoundary(textForBoundary)) return false;
    }

    // Content-hash cache: skip if hash matches the last scan.
    const hash = contentHash(rootEl.textContent || '');
    if (cache.get(rootEl) === hash) return false;

    const doc = getDoc();
    const NF = getNodeFilter();
    if (!doc || !NF) return false;

    const treeWalker = doc.createTreeWalker(rootEl, NF.SHOW_TEXT, {
      acceptNode(node) {
        if (!node || !node.nodeValue) return NF.FILTER_REJECT;
        if (node.nodeValue.length < TEXT_NODE_MIN_LENGTH) return NF.FILTER_REJECT;
        if (ancestorIsExcluded(node, rootEl)) return NF.FILTER_REJECT;
        return NF.FILTER_ACCEPT;
      },
    });

    /** @type {Text[]} */
    const textNodes = [];
    let n;
    while ((n = treeWalker.nextNode())) textNodes.push(n);

    let wrappedAny = false;
    for (const textNode of textNodes) {
      const matches = matcher.scan(textNode.nodeValue);
      if (matches && matches.length > 0) {
        wrapTextNode(textNode, matches, doc);
        wrappedAny = true;
      }
    }

    cache.set(rootEl, hash);
    return wrappedAny;
  }

  // Test-only accessors. The cache is a WeakMap; tests that need to
  // observe entries pass the same rootEl twice or call hasCacheEntry.
  function hasCacheEntry(rootEl) {
    return cache.has(rootEl);
  }

  return { glossaryAwareWrap, hasCacheEntry };
}
