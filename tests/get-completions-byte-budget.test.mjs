// get_completions must fit the BYTE budget, not just cap the row COUNT.
// Regression: imagestudio returned 17187 chars for FOUR entries (~4300 each) because
// note-trimming was gated on count (>50/>200). The transport fallback then dropped
// `entries` entirely (not an identity key), leaving a truthful `total` beside no data.
// Mirrors the fitting logic in mcp-server.js orbit_get_completions.
import test from 'node:test';
import assert from 'node:assert/strict';

const MAX_TOOL_RESULT_CHARS = 10000;
const _RESULT_BUDGET = Math.floor(MAX_TOOL_RESULT_CHARS * 0.9);

const trimEntryNotes = (e, limit) => {
  if (!Number.isFinite(limit)) return e;
  const out = { ...e };
  let touched = false;
  const cut = (s) => {
    if (typeof s !== 'string' || s.length <= limit) return s;
    touched = true;
    return limit === 0 ? undefined : `${s.slice(0, limit)}…`;
  };
  out.notes = cut(out.notes);
  out.displaySummary = cut(out.displaySummary);
  if (out.fieldNotes && typeof out.fieldNotes.text === 'string') {
    const t = cut(out.fieldNotes.text);
    out.fieldNotes = { ...out.fieldNotes, text: t };
    if (t === undefined) delete out.fieldNotes.text;
  }
  if (out.notes === undefined) delete out.notes;
  if (out.displaySummary === undefined) delete out.displaySummary;
  if (touched) out.notesTruncated = true;
  return out;
};
const measure = (list, total, nextNumber) =>
  JSON.stringify({ showing: list.length, total, nextNumber, entries: list }, null, 2).length;

const fitToBudget = (list, { number = null, total = 542, nextNumber = 568 } = {}) => {
  if (number != null || list.length <= 1) return { entries: list, notesLimit: Infinity, dropped: 0 };
  for (const limit of [Infinity, 600, 300, 120, 0]) {
    const trimmed = list.map((e) => trimEntryNotes(e, limit));
    if (measure(trimmed, total, nextNumber) <= _RESULT_BUDGET) return { entries: trimmed, notesLimit: limit, dropped: 0 };
  }
  const trimmed = list.map((e) => trimEntryNotes(e, 0));
  let dropped = 0;
  while (trimmed.length > 1 && measure(trimmed, total, nextNumber) > _RESULT_BUDGET) { trimmed.pop(); dropped += 1; }
  return { entries: trimmed, notesLimit: 0, dropped };
};

// The real imagestudio shape: the SAME long note stored three times.
const bigNote = 'Manual/CLI run: no queue row, so the projection had nothing to attribute. '.repeat(58);
const entry = (n) => ({
  number: String(n),
  description: 'rendered-control probe: stack indicted; seam-mask isolated',
  status: '✅ Shipped',
  commit: '9d11c08f804e3254ef4fd0aa9e7dcf84457fb9b6',
  notes: bigNote,
  displaySummary: bigNote,
  fieldNotes: { text: bigNote, authorType: 'human', source: 'commit-body' },
  changedFiles: Array.from({ length: 26 }, (_, i) => `results/rendered-control-probe-567/file-${i}.png`),
});

test('the regression: four fat entries blew the budget untrimmed', () => {
  const raw = [567, 566, 565, 564].map(entry);
  assert.ok(measure(raw, 542, 568) > MAX_TOOL_RESULT_CHARS, 'precondition: this is the shape that overflowed');
});

test('four fat entries now fit the byte budget', () => {
  const fitted = fitToBudget([567, 566, 565, 564].map(entry));
  const size = measure(fitted.entries, 542, 568);
  assert.ok(size <= _RESULT_BUDGET, `must fit: got ${size}`);
  assert.equal(fitted.entries.length, 4, 'no entry should be dropped — trimming notes is enough');
});

test('all THREE duplicated note copies are trimmed, not just notes', () => {
  const [e] = fitToBudget([567, 566, 565, 564].map(entry)).entries;
  for (const probe of [e.notes, e.displaySummary, e.fieldNotes?.text]) {
    if (probe !== undefined) assert.ok(probe.length < bigNote.length, 'every note copy must shrink');
  }
  assert.equal(e.notesTruncated, true, 'loss must be declared in-band');
});

test('identity fields survive trimming', () => {
  const [e] = fitToBudget([567, 566, 565, 564].map(entry)).entries;
  assert.equal(e.number, '567');
  assert.equal(e.commit, '9d11c08f804e3254ef4fd0aa9e7dcf84457fb9b6');
  assert.equal(e.status, '✅ Shipped');
});

test('a single explicit lookup (number param) is never trimmed', () => {
  const fitted = fitToBudget([entry(567)], { number: '567' });
  assert.equal(fitted.entries[0].notes, bigNote, 'number lookup is the give-me-everything path');
  assert.equal(fitted.notesLimit, Infinity);
});

test('when notes alone cannot save it, entries drop and say so', () => {
  const many = Array.from({ length: 60 }, (_, i) => entry(567 - i));
  const fitted = fitToBudget(many);
  assert.ok(measure(fitted.entries, 542, 568) <= _RESULT_BUDGET, 'must fit');
  assert.ok(fitted.dropped > 0, 'dropping must be reported, not silent');
  assert.ok(fitted.entries.length >= 1, 'never return an empty list — that reads as "no completions"');
});
