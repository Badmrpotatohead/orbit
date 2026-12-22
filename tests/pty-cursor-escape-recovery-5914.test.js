// #5914: agent completion summaries were arriving mangled because the report was
// derived from a rendered terminal's bytes with a regex strip instead of a terminal
// interpretation — a CHA/CUF cursor move encodes real spacing and was being deleted,
// and an escape split across two PTY chunks left a literal parameter+final-byte
// fragment (e.g. "76G") glued into the surrounding words.
//
// Fixtures use \r\n line endings deliberately: a PTY in raw mode does not translate a
// bare \n into a carriage return + linefeed, so a fixture built with only "\n" makes
// every line inherit the previous line's ending column instead of starting at column 1
// — that is a fixture bug, not something these tests are trying to exercise.
import test from 'node:test';
import assert from 'node:assert/strict';

import { recoverStructuredReport, normalizeCompletionReport, looksLikeMangledPtyText } from '../src/completion-report-ingestion.js';

function report({ status = 'Shipped', summary, files = 'none', commit = 'none', notes = 'none' } = {}) {
  return [
    '<completion_report>',
    `STATUS: ${status}`,
    `SUMMARY: ${summary}`,
    `FILES: ${files}`,
    `COMMIT: ${commit}`,
    `NOTES: ${notes}`,
    '</completion_report>',
  ].join('\r\n');
}

// Builds `before` + CHA-to-(a column `gap` past the end of `before`) + `after`, so the
// terminal renders `gap` literal spaces between the two words — mirroring a formatter
// that pads columns via cursor addressing instead of emitting literal spaces.
function withColumnGap(prefixLen, before, after, gap = 2) {
  const col = prefixLen + before.length + gap + 1; // CHA is 1-indexed
  return `${before}\x1b[${col}G${after}`;
}

test('#5914: CHA (cursor-horizontal-absolute) resolves into real spacing, not deletion', async () => {
  const summaryWithCha = withColumnGap('SUMMARY: '.length, 'Ran', 'the 8 diagnostic steps sequentially, then created lane-b-round3.json.');
  const raw = report({ summary: summaryWithCha });

  const parsed = await recoverStructuredReport({ logTailText: raw });
  assert.ok(parsed, 'a report should be recovered');
  assert.equal(parsed.status, 'Shipped');
  assert.match(parsed.summary, /Ran {2}the 8 diagnostic steps sequentially/, 'the CHA gap must render as exactly the spacing it encoded');
  assert.equal(looksLikeMangledPtyText(parsed.summary), false);
  assert.doesNotMatch(parsed.summary, /\d[\d;]*[A-Za-z](?=[a-z])/, 'no leftover escape-parameter fragment');
});

test('#5914: an ESC[2K (erase-in-line) spinner redraw on an earlier line does not corrupt the report', async () => {
  // ESC[2K erases the WHOLE line it's on regardless of cursor position — that's real
  // terminal behavior, and a TUI is expected to fully redraw that line afterward (a
  // spinner frame). It only stays "noise" when it lands on a line the report itself
  // never writes to; putting it mid-report-line would legitimately blank that line,
  // which is not this defect. Two spinner redraw cycles precede the actual report here.
  const spinnerNoise = ['\x1b[2K- Working...', '\x1b[2K\\ Working...', '\x1b[2K'].join('\r\n');
  const raw = `${spinnerNoise}\r\n${report({ summary: 'Added back navigation (on-screen button + browser/Android back-gesture) to every screen.' })}`;

  const parsed = await recoverStructuredReport({ logTailText: raw });
  assert.ok(parsed);
  assert.match(parsed.summary, /^Added back navigation \(on-screen button/);
});

test('#5914: an escape split across two PTY chunks reassembles correctly before rendering', async () => {
  // Simulate the PTY 'data' handler's raw accumulation: ESC lands in chunk 1, the CSI
  // parameters + final byte land in chunk 2. server.js reassembles via simple string
  // concatenation (_completionTail / the accumulator snapshot) BEFORE any regex runs —
  // that reassembled raw text is what recoverStructuredReport must receive.
  const summary = withColumnGap('SUMMARY: '.length, 'it now retains unseen', 'rows, with deletion handled separately.');
  const full = report({ summary });
  const escIndex = summary.indexOf('\x1b');
  const splitAt = full.indexOf(summary) + escIndex + 1; // split between ESC and '['
  const chunk1 = full.slice(0, splitAt);
  const chunk2 = full.slice(splitAt);

  // This mirrors _completionTail = (_completionTail + _rawData) — raw concatenation,
  // no per-chunk stripping.
  const reassembled = chunk1 + chunk2;
  assert.equal(reassembled, full, 'sanity: concatenation reconstructs the original bytes');

  const parsed = await recoverStructuredReport({ logTailText: reassembled });
  assert.ok(parsed, 'a report should be recovered even though the escape was split at capture time');
  assert.doesNotMatch(parsed.summary, /\d[\d;]*[A-Za-z](?=[a-z])/, 'no bare escape-parameter fragment must survive');
  assert.match(parsed.summary, /unseen {2}rows/, 'the CHA gap must render as whitespace, not vanish');
});

test('#5914: text legitimately containing "[" survives extraction unmodified', async () => {
  const summary = 'See [1] for detail; array[0] holds the default and note[key] is unused.';
  const raw = report({ summary });

  const parsed = await recoverStructuredReport({ logTailText: raw });
  assert.ok(parsed);
  assert.equal(parsed.summary, summary);
  assert.equal(looksLikeMangledPtyText(summary), false, 'legitimate bracket text must not be flagged as mangled');
});

test('#5914: normalizeCompletionReport refuses to store a summary with a leftover escape fragment', () => {
  // Even if some path still hands normalizeCompletionReport a naively-stripped,
  // fragment-carrying summary, it must be nulled rather than persisted — better no
  // summary than a mangled one.
  const mangled = normalizeCompletionReport({
    status: 'Shipped',
    summary: 'itnowretainsunseen(76Grows,withdeletionhandledseparately',
    commit: 'abc1234',
  });
  assert.equal(mangled.summary, null);
  assert.equal(mangled.status, 'Shipped', 'status/commit are unaffected by a rejected summary');
});

test('#5914: three concurrent recoveries with distinct cursor-move fixtures do not cross-contaminate', async () => {
  const prefixLen = 'SUMMARY: '.length;
  const fixtures = [
    withColumnGap(prefixLen, 'Alpha', 'branch merged cleanly with no conflicts.'),
    withColumnGap(prefixLen, 'Beta', 'path required a manual review before merge.'),
    withColumnGap(prefixLen, 'Gamma', 'release was rolled back due to a regression.'),
  ];
  const results = await Promise.all(
    fixtures.map((summary) => recoverStructuredReport({ logTailText: report({ summary }) })),
  );

  assert.match(results[0].summary, /Alpha {2}branch merged cleanly/);
  assert.match(results[1].summary, /Beta {2}path required a manual review/);
  assert.match(results[2].summary, /Gamma {2}release was rolled back/);
  for (const r of results) {
    assert.equal(looksLikeMangledPtyText(r.summary), false);
  }
});
