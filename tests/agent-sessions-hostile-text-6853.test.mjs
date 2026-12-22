import test from 'node:test';
import assert from 'node:assert/strict';

import {
  HOSTILE_CORPUS,
  HOSTILE_TEXT_LIMITS,
  assertNoActiveMarkup,
  boundText,
  containBidiControls,
  copyOriginalText,
  escapeControlSequences,
  normalizeLinkDestination,
  sanitizeForDisplay,
  sanitizePath,
  sanitizeSearchResult,
  sanitizeTitle,
  _hostileTextControlNamesForTests,
} from '../src/agent-sessions/hostile-text.js';

// Named single-character constants built the same way the module itself
// builds its corpus fixtures: String.fromCodePoint, never a pasted-in raw
// byte or a \u escape literal, so this file stays plain ASCII and trivially
// greppable/diffable.
const ESC = String.fromCodePoint(0x1b);
const BEL = String.fromCodePoint(0x07);
const NUL = String.fromCodePoint(0x00);
const CR = String.fromCodePoint(0x0d);
const DEL = String.fromCodePoint(0x7f);
const C1_CSI = String.fromCodePoint(0x9b);
const RLO = String.fromCodePoint(0x202e);
const PDF = String.fromCodePoint(0x202c);
const ZWJ = String.fromCodePoint(0x200d);
const ZWSP = String.fromCodePoint(0x200b);
const BOM = String.fromCodePoint(0xfeff);
const CYRILLIC_A = String.fromCodePoint(0x0430);

// ─── HOSTILE_CORPUS: the shared oracle gates every entry ──────────────────────
//
// Each fixture's mustNotAppearInOutput is checked against whichever function
// actually owns defusing that fixture's threat class (see the corpus comment
// in hostile-text.js): sanitizeForDisplay for control/bidi/size-class
// fixtures, normalizeLinkDestination for link-scheme fixtures (a rejected
// scheme returns normalized: null; an allowed-but-homograph host is
// punycoded), and assertNoActiveMarkup for bare markup fixtures that
// sanitizeForDisplay intentionally leaves untouched (see the module's file
// banner for why entity-encoding <, > there would be wrong).

test('every HOSTILE_CORPUS entry is defused by the applicable gate', () => {
  assert.ok(HOSTILE_CORPUS.length >= 17, 'corpus should cover at least the 17 required fixture classes');

  for (const fixture of HOSTILE_CORPUS) {
    assert.equal(typeof fixture.name, 'string');
    assert.equal(typeof fixture.input, 'string');
    assert.equal(typeof fixture.mustNotAppearInOutput, 'string');

    const displayed = sanitizeForDisplay(fixture.input, { kind: 'text' });
    if (!displayed.includes(fixture.mustNotAppearInOutput)) {
      continue; // sanitizeForDisplay alone defused this fixture
    }

    const link = normalizeLinkDestination(fixture.input);
    const linkSafe = !String(link.normalized).includes(fixture.mustNotAppearInOutput);
    const markupSafe = assertNoActiveMarkup(fixture.input) === false;

    assert.ok(
      linkSafe || markupSafe,
      `${fixture.name}: marker ${JSON.stringify(fixture.mustNotAppearInOutput)} survived `
        + 'sanitizeForDisplay, normalizeLinkDestination, and assertNoActiveMarkup',
    );
  }
});

test('sanitizeForDisplay never leaves a raw control or bidi byte in its output, for every corpus fixture', () => {
  const RAW_CONTROL_OR_BIDI = new RegExp(
    '[\\u0000-\\u0008\\u000B-\\u001F\\u007F-\\u009F\\u200B-\\u200F\\u202A-\\u202E\\u2060\\u2066-\\u2069\\uFEFF]',
  );
  for (const fixture of HOSTILE_CORPUS) {
    const displayed = sanitizeForDisplay(fixture.input, { kind: 'text' });
    assert.equal(
      RAW_CONTROL_OR_BIDI.test(displayed),
      false,
      `${fixture.name}: sanitizeForDisplay output still contains a raw control/bidi byte`,
    );
  }
});

// ─── escapeControlSequences ─────────────────────────────────────────────────

test('escapeControlSequences escapes CSI, OSC+BEL, DCS, and bare C0/C1 controls visibly', () => {
  assert.equal(escapeControlSequences(`${ESC}[31mDANGER${ESC}[0m`), '<ESC>[31mDANGER<ESC>[0m');
  assert.equal(escapeControlSequences(`${ESC}]0;title${BEL}`), '<ESC>]0;title<BEL>');
  assert.equal(escapeControlSequences(`${NUL}`), '<NUL>');
  assert.equal(escapeControlSequences(`${DEL}`), '<DEL>');
  assert.equal(escapeControlSequences(`${C1_CSI}`), '<CSI>');
  // \n and \t are preserved as real characters, not escaped.
  assert.equal(escapeControlSequences('a\nb\tc'), 'a\nb\tc');
  // A bare CR (the "CR-only overwrite" attack) is not exempted.
  assert.equal(escapeControlSequences(`x${CR}y`), 'x<CR>y');
});

test('escapeControlSequences covers every C0 and C1 code point exhaustively', () => {
  const { c0, c1 } = _hostileTextControlNamesForTests();
  for (let code = 0x00; code <= 0x1f; code += 1) {
    if (code === 0x09 || code === 0x0a) continue; // \t \n preserved
    const ch = String.fromCodePoint(code);
    const escaped = escapeControlSequences(ch);
    assert.notEqual(escaped, ch, `C0 0x${code.toString(16)} was not escaped`);
    if (c0[code]) assert.equal(escaped, `<${c0[code]}>`);
  }
  assert.equal(escapeControlSequences(String.fromCodePoint(0x7f)), '<DEL>');
  for (let code = 0x80; code <= 0x9f; code += 1) {
    const ch = String.fromCodePoint(code);
    const escaped = escapeControlSequences(ch);
    assert.notEqual(escaped, ch, `C1 0x${code.toString(16)} was not escaped`);
    if (c1[code]) assert.equal(escaped, `<${c1[code]}>`);
  }
});

// ─── containBidiControls ────────────────────────────────────────────────────

test('containBidiControls replaces Trojan-Source overrides and invisible/format characters with visible markers', () => {
  assert.equal(containBidiControls(`invoice_${RLO}txt.exe${PDF}`), 'invoice_<U+202E>txt.exe<U+202C>');
  assert.equal(containBidiControls(`wor${ZWJ}ld`), 'wor<U+200D>ld');
  assert.equal(containBidiControls(`a${ZWSP}b`), 'a<U+200B>b');
  assert.equal(containBidiControls(`a${BOM}b`), 'a<U+FEFF>b');
  // Ordinary text is left untouched.
  assert.equal(containBidiControls('hello world'), 'hello world');
});

// ─── boundText / sanitizeForDisplay bounds ─────────────────────────────────

test('boundText truncates with an explicit, visible suffix and never silently', () => {
  // A limit comfortably larger than the suffix's own overhead (~35-45 chars)
  // so truncation leaves real content behind, matching how every real
  // HOSTILE_TEXT_LIMITS value (smallest: maxTitleChars 200) is used.
  const input = 'x'.repeat(300);
  const limit = 100;
  const bounded = boundText(input, limit);
  assert.notEqual(bounded, input);
  assert.ok(bounded.includes('truncated'));
  assert.ok(bounded.startsWith('xxxx'));
  assert.ok(bounded.length <= limit, 'total output (content + suffix) must respect the limit');
});

test('boundText is a no-op under the limit and falls back to maxTextChars for a bad limit', () => {
  assert.equal(boundText('short', 100), 'short');
  assert.equal(boundText('short', -5), 'short');
  assert.equal(boundText('short', NaN), 'short');
});

test('boundText slices by code point, never splitting a surrogate pair', () => {
  const emoji = '\u{1F600}'.repeat(150); // 150 astral code points, 300 UTF-16 code units
  const limit = 100; // comfortably above the suffix's own overhead, and below 150
  const bounded = boundText(emoji, limit);
  const markerIndex = bounded.indexOf(' … [truncated');
  assert.ok(markerIndex > 0, 'must contain the visible truncation marker');
  const kept = bounded.slice(0, markerIndex);
  assert.ok(kept.length > 0, 'some content should survive at this limit');
  assert.equal(kept.length % 2, 0, 'kept portion must be whole surrogate pairs (even UTF-16 length)');
  assert.equal(Array.from(kept).length * 2, kept.length, 'every kept code point is a full 2-unit pair, never a lone half');
  // boundText's `limit` bounds Unicode CODE POINTS, not UTF-16 units -- an
  // astral character is 1 code point but 2 UTF-16 units, so this checks
  // Array.from(...).length (code points), not the raw .length (UTF-16 units).
  assert.ok(Array.from(bounded).length <= limit, 'total output (content + suffix), in code points, must respect the limit');
});

test('sanitizeForDisplay bounds an oversized single line with a visible marker', () => {
  const fixture = HOSTILE_CORPUS.find((f) => f.name === 'oversized-single-line');
  const displayed = sanitizeForDisplay(fixture.input, { kind: 'text' });
  assert.ok(displayed.includes('truncated'));
  assert.ok(displayed.length < fixture.input.length);
});

test('sanitizeForDisplay bounds oversized total text and drops trailing content visibly', () => {
  const fixture = HOSTILE_CORPUS.find((f) => f.name === 'oversized-total-text');
  const displayed = sanitizeForDisplay(fixture.input, { kind: 'text' });
  assert.ok(!displayed.includes('END-MARKER-SHOULD-BE-TRUNCATED-AWAY'));
  assert.ok(displayed.includes('truncated'));
});

test('sanitizeForDisplay respects per-kind default limits for title/path/search', () => {
  const longTitle = 'T'.repeat(HOSTILE_TEXT_LIMITS.maxTitleChars + 50);
  assert.ok(sanitizeTitle(longTitle).includes('truncated'));
  assert.ok(sanitizeTitle('short title').length > 0 && !sanitizeTitle('short title').includes('truncated'));

  const longPath = 'P'.repeat(HOSTILE_TEXT_LIMITS.maxPathChars + 50);
  assert.ok(sanitizePath(longPath).includes('truncated'));

  const longSearch = 'S'.repeat(HOSTILE_TEXT_LIMITS.maxSearchResultChars + 50);
  assert.ok(sanitizeSearchResult(longSearch).includes('truncated'));
});

// ─── normalizeLinkDestination: scheme allow/deny table ─────────────────────

test('normalizeLinkDestination allow/deny table covers every required scheme', () => {
  const cases = [
    ['http://example.com/path', true, 'http'],
    ['https://example.com/path', true, 'https'],
    ['mailto:someone@example.com', true, 'mailto'],
    ['file:///C:/Users/example/file.txt', true, 'file'],
    ['javascript:alert(1)', false, 'javascript'],
    ['data:text/html,<script>alert(1)</script>', false, 'data'],
    ['vbscript:msgbox(1)', false, 'vbscript'],
    ['blob:https://example.com/uuid', false, 'blob'],
    ['ftp://example.com/file', false, 'ftp'],
    ['custom-app-scheme://payload', false, 'custom-app-scheme'],
    ['not a url at all', false, null],
    ['', false, null],
  ];
  for (const [href, expectedOk, expectedScheme] of cases) {
    const result = normalizeLinkDestination(href);
    assert.equal(result.ok, expectedOk, `${href}: ok mismatch`);
    assert.equal(result.scheme, expectedScheme, `${href}: scheme mismatch`);
    if (!expectedOk) assert.equal(result.normalized, null, `${href}: rejected link must not normalize`);
  }
});

test('normalizeLinkDestination rejects embedded control characters before URL parsing, closing the tab-smuggling bypass', () => {
  const smuggled = `java${String.fromCodePoint(0x09)}script:alert(1)`;
  const result = normalizeLinkDestination(smuggled);
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'control-characters');
  // Confirms the underlying WHATWG URL parser really would have silently
  // stripped the tab and reconstituted a live javascript: URL, which is
  // exactly why this module rejects control bytes up front instead of
  // relying on the parser to reject them.
  assert.equal(new URL(smuggled).href, 'javascript:alert(1)');
});

test('normalizeLinkDestination rejects NUL and other embedded control bytes', () => {
  assert.equal(normalizeLinkDestination(`http://example.com/${NUL}path`).ok, false);
  assert.equal(normalizeLinkDestination(`http://example.com/${DEL}path`).ok, false);
  assert.equal(normalizeLinkDestination(`http://example.com/${C1_CSI}path`).ok, false);
});

test('normalizeLinkDestination punycodes a homograph host instead of displaying the deceptive Unicode form', () => {
  const result = normalizeLinkDestination(`http://${CYRILLIC_A}pple.com/login`);
  assert.equal(result.ok, true);
  assert.ok(!result.normalized.includes(CYRILLIC_A), 'the look-alike Cyrillic byte must not survive into the displayed destination');
  assert.ok(result.normalized.startsWith('http://xn--'), 'IDN host should be shown in its ASCII punycode form');
});

test('normalizeLinkDestination is case-insensitive on scheme (bypass via case)', () => {
  const result = normalizeLinkDestination('JavaScript:alert(1)');
  assert.equal(result.ok, false);
  assert.equal(result.scheme, 'javascript');
});

test('normalizeLinkDestination reports mismatch only when the displayed text is itself URL-shaped and differs', () => {
  const spoofed = normalizeLinkDestination('https://evil.example/steal', 'https://real-bank.example/login');
  assert.equal(spoofed.ok, true);
  assert.equal(spoofed.mismatch, true);

  const honest = normalizeLinkDestination('https://real-bank.example/login', 'https://real-bank.example/login');
  assert.equal(honest.mismatch, false);

  const prose = normalizeLinkDestination('https://real-bank.example/login', 'Click here to continue');
  assert.equal(prose.mismatch, false, 'plain prose link text is not itself a spoofing signal');

  const noLinkText = normalizeLinkDestination('https://real-bank.example/login');
  assert.equal(noLinkText.mismatch, false);
});

// ─── copyOriginalText ────────────────────────────────────────────────────────

test('copyOriginalText returns clean text unchanged and reports escaped: false', () => {
  const result = copyOriginalText('ordinary transcript line');
  assert.deepEqual(result, { ok: true, text: 'ordinary transcript line', reason: null, escaped: false });
});

test('copyOriginalText never emits a raw ESC, NUL, or other control byte, across the whole HOSTILE_CORPUS', () => {
  const RAW_CONTROL = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F]/;
  for (const fixture of HOSTILE_CORPUS) {
    const result = copyOriginalText(fixture.input);
    assert.equal(result.ok, true);
    assert.equal(RAW_CONTROL.test(result.text), false, `${fixture.name}: copyOriginalText leaked a raw control byte`);
  }
});

test('copyOriginalText never emits raw bidi/invisible bytes and reports escaped: true when it had to act', () => {
  const RAW_BIDI = /[\u200B-\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/;
  const result = copyOriginalText(`invoice_${RLO}txt.exe${PDF}`);
  assert.equal(result.ok, true);
  assert.equal(result.escaped, true);
  assert.equal(RAW_BIDI.test(result.text), false);
  assert.ok(result.reason.includes('bidi-or-invisible'));
});

test('copyOriginalText neutralizes active markup for the clipboard without silently dropping it', () => {
  const result = copyOriginalText('<script>alert(document.cookie)</script>');
  assert.equal(result.ok, true);
  assert.equal(result.escaped, true);
  assert.ok(result.reason.includes('active-markup'));
  assert.equal(assertNoActiveMarkup(result.text), true, 'clipboard payload must itself be markup-free');
  assert.ok(result.text.includes('script'), 'defusal must stay visible, not silently delete the word "script"');
});

test('copyOriginalText combines multiple hostile-byte classes and names every reason', () => {
  const result = copyOriginalText(`${ESC}[31m<script>${RLO}bad${PDF}</script>${NUL}`);
  assert.equal(result.ok, true);
  assert.equal(result.escaped, true);
  for (const reason of ['control-bytes', 'bidi-or-invisible', 'active-markup']) {
    assert.ok(result.reason.includes(reason), `expected reason to include ${reason}, got ${result.reason}`);
  }
});

// ─── assertNoActiveMarkup ───────────────────────────────────────────────────

test('assertNoActiveMarkup: positive cases (safe, inert text)', () => {
  assert.equal(assertNoActiveMarkup('hello world'), true);
  assert.equal(assertNoActiveMarkup('cmd < input > output'), true, 'ordinary shell redirects are not markup');
  assert.equal(assertNoActiveMarkup('2 < 3 and 4 > 1'), true);
  assert.equal(assertNoActiveMarkup(''), true);
});

test('assertNoActiveMarkup: negative cases (active markup detected)', () => {
  assert.equal(assertNoActiveMarkup('<script>alert(1)</script>'), false);
  assert.equal(assertNoActiveMarkup('<IFRAME src="x"></iframe>'), false, 'case-insensitive');
  assert.equal(assertNoActiveMarkup('<form action="/steal">'), false);
  assert.equal(assertNoActiveMarkup('<img src=x onerror=alert(1)>'), false);
  assert.equal(assertNoActiveMarkup('<a onclick="steal()">click</a>'), false);
  assert.equal(assertNoActiveMarkup('visit javascript:alert(1) now'), false);
  assert.equal(assertNoActiveMarkup('data:text/html,<b>hi</b>'), false);
});

// ─── Idempotency ─────────────────────────────────────────────────────────────

test('escapeControlSequences is idempotent on hostile input, including every corpus fixture', () => {
  for (const fixture of HOSTILE_CORPUS) {
    const once = escapeControlSequences(fixture.input);
    const twice = escapeControlSequences(once);
    assert.equal(twice, once, `${fixture.name}: escapeControlSequences is not idempotent`);
  }
  // Also directly on raw control bytes, not just already-escaped text.
  const raw = `${ESC}[31m${NUL}${DEL}${C1_CSI}`;
  const once = escapeControlSequences(raw);
  assert.equal(escapeControlSequences(once), once);
});

test('containBidiControls is idempotent on hostile input, including every corpus fixture', () => {
  for (const fixture of HOSTILE_CORPUS) {
    const once = containBidiControls(fixture.input);
    const twice = containBidiControls(once);
    assert.equal(twice, once, `${fixture.name}: containBidiControls is not idempotent`);
  }
  const raw = `${RLO}${PDF}${ZWJ}${ZWSP}${BOM}`;
  const once = containBidiControls(raw);
  assert.equal(containBidiControls(once), once);
});

test('sanitizeForDisplay (the full composed pipeline) is idempotent on every corpus fixture', () => {
  for (const fixture of HOSTILE_CORPUS) {
    const once = sanitizeForDisplay(fixture.input, { kind: 'text' });
    const twice = sanitizeForDisplay(once, { kind: 'text' });
    assert.equal(twice, once, `${fixture.name}: sanitizeForDisplay is not idempotent`);
  }
});

// ─── Non-mutation sanity: HOSTILE_TEXT_LIMITS / HOSTILE_CORPUS are frozen ───

test('HOSTILE_TEXT_LIMITS and HOSTILE_CORPUS are frozen', () => {
  assert.ok(Object.isFrozen(HOSTILE_TEXT_LIMITS));
  assert.ok(Object.isFrozen(HOSTILE_CORPUS));
  for (const fixture of HOSTILE_CORPUS) assert.ok(Object.isFrozen(fixture));
});
