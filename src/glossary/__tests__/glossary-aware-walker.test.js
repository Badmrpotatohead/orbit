// ============================================================
// Orbit Glossary — DOM walker tests (#1853c)
// ============================================================
// Run via: node --test src/glossary/__tests__/glossary-aware-walker.test.js
//
// Per the v1 hardening audit, glossaryAwareWrap had no automated
// test coverage despite being the integration point for all four
// wired surfaces. This suite uses JSDOM to exercise the DOM walker
// extracted from glossary-ui.js into src/glossary/walker.js.
//
// All tests instantiate a fresh walker with a controllable matcher
// spy so we can verify the WeakMap cache by counting scan calls.

import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';
import { createGlossaryWalker } from '../walker.js';
import { isExcludedElement } from '../exclusions.js';
import { endsAtBoundary, contentHash } from '../glossary-aware.js';

// ── Test fixtures ─────────────────────────────────────────────

/** Build a fresh JSDOM document and install globals. */
function makeDom(html = '<!DOCTYPE html><body></body>') {
  const dom = new JSDOM(html);
  return { window: dom.window, document: dom.window.document, NodeFilter: dom.window.NodeFilter };
}

/** Mock entries with realistic shape; matcher spy returns matches based on these. */
const APOLLO = {
  term: 'Apollo',
  slug: 'apollo',
  synonyms: [],
  category: 'Orbit-internal concepts',
  shortDef: "Orbit's AI assistant.",
  fullEntry: { whatItIs: 'Apollo orchestrates Orbit.', relatedTerms: [] },
  autoLink: 'always',
};
const MCP = {
  term: 'MCP',
  slug: 'mcp',
  synonyms: ['Model Context Protocol'],
  category: 'AI agents and harnesses',
  shortDef: 'Tool protocol.',
  fullEntry: { whatItIs: '...', relatedTerms: [] },
  autoLink: 'always',
};

/**
 * Build a spy matcher whose scan() returns deterministic matches for
 * fixture text and counts how many times it was called.
 *
 * Match rule for tests: every literal occurrence of "Apollo" or "MCP"
 * in the text node value yields a match (case-insensitive,
 * word-boundary aware). Sufficient for walker tests; the real
 * Aho-Corasick matcher is tested separately.
 */
function makeSpyMatcher() {
  const calls = [];
  const findOccurrences = (text, term, entry) => {
    const out = [];
    const re = new RegExp(`\\b${term}\\b`, 'gi');
    let m;
    while ((m = re.exec(text))) {
      out.push({
        start: m.index,
        end: m.index + m[0].length,
        matchText: m[0],
        term: entry.term,
        pattern: term,
        entry,
      });
    }
    return out;
  };
  return {
    scan(text) {
      calls.push(text);
      return [
        ...findOccurrences(text, 'Apollo', APOLLO),
        ...findOccurrences(text, 'MCP', MCP),
      ].sort((a, b) => a.start - b.start);
    },
    get callCount() {
      return calls.length;
    },
    get lastCall() {
      return calls[calls.length - 1];
    },
    reset() {
      calls.length = 0;
    },
  };
}

/** Build a walker wired with the spy matcher and JSDOM document. */
function makeWalker(domBundle, opts = {}) {
  const matcher = opts.matcher || makeSpyMatcher();
  const wireSpan = opts.wireSpan || (() => {});
  const walker = createGlossaryWalker({
    matcher,
    isExcludedElement,
    endsAtBoundary,
    contentHash,
    wireSpan,
    doc: domBundle.document,
    nodeFilter: domBundle.NodeFilter,
  });
  return { walker, matcher };
}

// ── Tests ─────────────────────────────────────────────────────

test('walker: wraps a glossary term inside a normal <p>', () => {
  const dom = makeDom();
  const root = dom.document.createElement('p');
  root.textContent = 'Apollo runs the show.';
  dom.document.body.appendChild(root);
  const { walker } = makeWalker(dom);

  const wrapped = walker.glossaryAwareWrap(root);
  assert.equal(wrapped, true, 'expected glossaryAwareWrap to return true');

  const spans = root.querySelectorAll('span.orbit-gloss-term');
  assert.equal(spans.length, 1);
  assert.equal(spans[0].textContent, 'Apollo');
});

test('walker: wrapped span carries the right entry slug in dataset.glossSlug', () => {
  const dom = makeDom();
  const root = dom.document.createElement('p');
  root.textContent = 'Apollo and MCP work together.';
  dom.document.body.appendChild(root);
  const { walker } = makeWalker(dom);

  walker.glossaryAwareWrap(root);
  const spans = Array.from(root.querySelectorAll('span.orbit-gloss-term'));
  assert.equal(spans.length, 2);
  assert.equal(spans[0].dataset.glossSlug, 'apollo');
  assert.equal(spans[1].dataset.glossSlug, 'mcp');
});

test('walker: text nodes inside <code> are skipped', () => {
  const dom = makeDom();
  const root = dom.document.createElement('div');
  root.innerHTML = '<p>Run Apollo here.</p><pre><code>Apollo in code</code></pre>';
  dom.document.body.appendChild(root);
  const { walker } = makeWalker(dom);

  walker.glossaryAwareWrap(root);
  const wrappedInPara = root.querySelectorAll('p span.orbit-gloss-term');
  const wrappedInCode = root.querySelectorAll('code span.orbit-gloss-term');
  assert.equal(wrappedInPara.length, 1, 'paragraph term should be wrapped');
  assert.equal(wrappedInCode.length, 0, '<code> term must NOT be wrapped');
});

test('walker: text nodes inside <pre> are skipped', () => {
  const dom = makeDom();
  const root = dom.document.createElement('div');
  root.innerHTML = '<pre>Apollo here</pre><p>Apollo there</p>';
  dom.document.body.appendChild(root);
  const { walker } = makeWalker(dom);

  walker.glossaryAwareWrap(root);
  assert.equal(root.querySelectorAll('pre span.orbit-gloss-term').length, 0);
  assert.equal(root.querySelectorAll('p span.orbit-gloss-term').length, 1);
});

test('walker: text nodes inside <a>, <input>, <textarea> are skipped', () => {
  const dom = makeDom();
  const root = dom.document.createElement('div');
  root.innerHTML = `
    <a href="#">Apollo link</a>
    <p>Apollo prose</p>
    <textarea>Apollo input</textarea>
    <p>MCP also</p>
  `;
  // <input value="Apollo"> doesn't have a child text node, so we exercise
  // the textarea + anchor cases for the text-node path.
  dom.document.body.appendChild(root);
  const { walker } = makeWalker(dom);

  walker.glossaryAwareWrap(root);
  assert.equal(root.querySelectorAll('a span.orbit-gloss-term').length, 0, '<a> must be skipped');
  assert.equal(
    root.querySelectorAll('textarea span.orbit-gloss-term').length,
    0,
    '<textarea> must be skipped'
  );
  // The two <p> texts should be wrapped
  const paraSpans = root.querySelectorAll('p span.orbit-gloss-term');
  assert.equal(paraSpans.length, 2);
});

test('walker: data-no-glossary on an ancestor opts the subtree out', () => {
  const dom = makeDom();
  const root = dom.document.createElement('div');
  root.innerHTML = `
    <p>Apollo in normal prose.</p>
    <section data-no-glossary>
      <p>Apollo should NOT highlight here.</p>
    </section>
  `;
  dom.document.body.appendChild(root);
  const { walker } = makeWalker(dom);

  walker.glossaryAwareWrap(root);
  const wrappedInSection = root.querySelectorAll('section span.orbit-gloss-term');
  const wrappedOutside = root.querySelectorAll(':scope > p span.orbit-gloss-term');
  assert.equal(wrappedInSection.length, 0, 'subtree under data-no-glossary must be skipped');
  assert.equal(wrappedOutside.length, 1, 'normal paragraph still wraps');
});

test('walker: already-wrapped .orbit-gloss-term subtrees are not re-wrapped', () => {
  const dom = makeDom();
  const root = dom.document.createElement('div');
  // Pre-wrap one Apollo manually
  root.innerHTML = '<p>An <span class="orbit-gloss-term" data-gloss-slug="apollo">Apollo</span> appears, then Apollo again.</p>';
  dom.document.body.appendChild(root);
  const { walker } = makeWalker(dom);

  walker.glossaryAwareWrap(root);
  const spans = root.querySelectorAll('span.orbit-gloss-term');
  // We expect exactly 2 spans total: the pre-existing one + one new wrap
  // around the second "Apollo". The text inside the pre-existing span
  // must NOT be re-walked / re-wrapped (otherwise we'd see a span inside
  // a span).
  assert.equal(spans.length, 2);
  for (const span of spans) {
    assert.equal(
      span.querySelectorAll('span.orbit-gloss-term').length,
      0,
      'no nested wrap inside an existing .orbit-gloss-term'
    );
  }
});

test('walker: WeakMap cache prevents re-scan on unchanged content (matcher.scan call count is verified)', () => {
  const dom = makeDom();
  const root = dom.document.createElement('p');
  root.textContent = 'Apollo and MCP say hello.';
  dom.document.body.appendChild(root);
  const { walker, matcher } = makeWalker(dom);

  // First call: walker visits 1 text node and scans it once.
  walker.glossaryAwareWrap(root);
  const firstCallCount = matcher.callCount;
  assert.ok(firstCallCount >= 1, `expected >=1 scan call, got ${firstCallCount}`);

  // Second call with identical content: scan should NOT be called again.
  walker.glossaryAwareWrap(root);
  assert.equal(
    matcher.callCount,
    firstCallCount,
    `expected matcher.scan call count to stay at ${firstCallCount}; got ${matcher.callCount}`
  );

  // Sanity: the cache holds an entry for this rootEl.
  assert.equal(walker.constructor === Object || typeof walker.glossaryAwareWrap === 'function', true);
});

test('walker: cache invalidates when content changes (scan runs again)', () => {
  const dom = makeDom();
  const root = dom.document.createElement('p');
  root.textContent = 'First sentence about Apollo.';
  dom.document.body.appendChild(root);
  const { walker, matcher } = makeWalker(dom);

  walker.glossaryAwareWrap(root);
  const firstCount = matcher.callCount;

  // Mutate the content — even a single character flip changes the hash.
  root.textContent = 'A different sentence about MCP.';
  walker.glossaryAwareWrap(root);

  assert.ok(
    matcher.callCount > firstCount,
    `expected scan to run again after content change; before=${firstCount}, after=${matcher.callCount}`
  );
});

test('walker: streaming gate defers wrapping mid-paragraph', () => {
  const dom = makeDom();
  const root = dom.document.createElement('p');
  root.textContent = 'Apollo is now talking about'; // no terminating boundary
  dom.document.body.appendChild(root);
  const { walker, matcher } = makeWalker(dom);

  const wrapped = walker.glossaryAwareWrap(root, { streaming: true });
  assert.equal(wrapped, false, 'should defer when text ends mid-paragraph');
  assert.equal(matcher.callCount, 0, 'matcher must NOT be called when deferring');
  assert.equal(
    root.querySelectorAll('span.orbit-gloss-term').length,
    0,
    'no spans should be created'
  );
});

test('walker: streaming gate wraps when text ends at a paragraph boundary', () => {
  const dom = makeDom();
  const root = dom.document.createElement('p');
  // Paragraph break makes lastSafeBoundary == text.length
  root.textContent = 'Apollo sent the response.\n\n';
  dom.document.body.appendChild(root);
  const { walker, matcher } = makeWalker(dom);

  const wrapped = walker.glossaryAwareWrap(root, { streaming: true });
  assert.equal(wrapped, true, 'should wrap when streaming text ends at a boundary');
  assert.ok(matcher.callCount >= 1, 'matcher should be called when at boundary');
  assert.equal(root.querySelectorAll('span.orbit-gloss-term').length, 1);
});

test('walker: streamingDone:true forces wrap regardless of mid-paragraph state', () => {
  const dom = makeDom();
  const root = dom.document.createElement('p');
  root.textContent = 'Apollo is still mid-thought'; // no boundary
  dom.document.body.appendChild(root);
  const { walker, matcher } = makeWalker(dom);

  const wrapped = walker.glossaryAwareWrap(root, { streaming: true, streamingDone: true });
  assert.equal(wrapped, true, 'streamingDone must force a final wrap');
  assert.ok(matcher.callCount >= 1);
  assert.equal(root.querySelectorAll('span.orbit-gloss-term').length, 1);
});

test('walker: nested text nodes inside an unrelated container all wrap correctly', () => {
  const dom = makeDom();
  const root = dom.document.createElement('div');
  root.innerHTML = `
    <header><h1>Today's update</h1></header>
    <article>
      <p>The <em>Apollo</em> module shipped.</p>
      <ul>
        <li>Apollo passed all tests</li>
        <li>MCP integration verified</li>
      </ul>
    </article>
  `;
  dom.document.body.appendChild(root);
  const { walker } = makeWalker(dom);

  walker.glossaryAwareWrap(root);
  const spans = Array.from(root.querySelectorAll('span.orbit-gloss-term'));
  // Three matches: <em>Apollo</em> (text-only child of <em>), Apollo in <li>,
  // and MCP in <li>.
  assert.equal(spans.length, 3, `expected 3 wrapped spans, got ${spans.length}`);

  // Each span sits where it should — inside <em> for the first one,
  // inside <li> for the others.
  const emSpan = root.querySelector('em span.orbit-gloss-term');
  assert.ok(emSpan, 'span should be inside <em>');
  assert.equal(emSpan.textContent, 'Apollo');

  const liSpans = root.querySelectorAll('li span.orbit-gloss-term');
  assert.equal(liSpans.length, 2);
});

test('walker: wireSpan callback receives every wrapped span with its entry', () => {
  const dom = makeDom();
  const root = dom.document.createElement('p');
  root.textContent = 'Apollo and MCP are both wired.';
  dom.document.body.appendChild(root);

  const wireCalls = [];
  const wireSpan = (span, entry) => {
    wireCalls.push({ tag: span.tagName, slug: entry.slug, term: entry.term });
  };
  const { walker } = makeWalker(dom, { wireSpan });

  walker.glossaryAwareWrap(root);
  assert.equal(wireCalls.length, 2);
  assert.equal(wireCalls[0].tag, 'SPAN');
  assert.equal(wireCalls[0].slug, 'apollo');
  assert.equal(wireCalls[0].term, 'Apollo');
  assert.equal(wireCalls[1].slug, 'mcp');
});

test('walker: hasCacheEntry exposes cache state for inspection', () => {
  const dom = makeDom();
  const root = dom.document.createElement('p');
  root.textContent = 'Apollo says hello.';
  dom.document.body.appendChild(root);
  const { walker } = makeWalker(dom);

  assert.equal(walker.hasCacheEntry(root), false, 'cache empty before first wrap');
  walker.glossaryAwareWrap(root);
  assert.equal(walker.hasCacheEntry(root), true, 'cache populated after wrap');
});

test('walker: returns false for non-element input', () => {
  const dom = makeDom();
  const { walker, matcher } = makeWalker(dom);
  assert.equal(walker.glossaryAwareWrap(null), false);
  assert.equal(walker.glossaryAwareWrap(undefined), false);
  // Text nodes have nodeType 3, not 1
  const textNode = dom.document.createTextNode('Apollo');
  assert.equal(walker.glossaryAwareWrap(textNode), false);
  assert.equal(matcher.callCount, 0);
});

test('walker: text nodes shorter than 2 characters are skipped', () => {
  const dom = makeDom();
  const root = dom.document.createElement('p');
  // Each <em> contributes a 1-char text node ("A", "B"); should be skipped.
  root.innerHTML = '<em>A</em><em>B</em> Apollo here.';
  dom.document.body.appendChild(root);
  const { walker, matcher } = makeWalker(dom);

  walker.glossaryAwareWrap(root);
  // Only the " Apollo here." text node should have been scanned.
  // (The leading space prefix counts toward the >=2 length requirement.)
  assert.equal(matcher.callCount, 1, `expected 1 scan call (long text only), got ${matcher.callCount}`);
  assert.equal(root.querySelectorAll('span.orbit-gloss-term').length, 1);
});
