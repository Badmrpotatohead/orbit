// View Log dead-click on the Errors feed filter (2026-07-20).
//
// "clicking view log on a prompt now isn't showing me anything... it worked from
// the completions tab, clicking it in the errors tab does nothing."
//
// openCompletionAgentLog's third parameter is a NUMERIC queue row id (it runs
// Number()/Number.isFinite on it). The card templates passed
// `item.queueRowId ?? item.id`, and rows with no queueRowId — completion-log
// overlays and other synthetic entries — fall back to item.id, a STRING like
// "done-imagestudio-612b", interpolated UNQUOTED into the onclick:
//
//     openCompletionAgentLog('imagestudio', '612b', done-imagestudio-612b)
//
// That is not valid JavaScript, so the handler threw at parse time and the click
// did nothing at all — no modal, no error the user could see. Those rows cluster
// in the Errors filter, which is exactly why Completions worked and Errors did not.
//
// Measured live: under the Errors filter, 2 of 45 View Log buttons failed to
// parse; after the fix, 0 of 25, and clicking a previously-dead button opens the
// modal with no JS errors.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const src = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'modules', 'pipeline.js'),
  'utf8',
);

function extractFunction(name) {
  const start = src.indexOf(`function ${name}(`);
  assert.notEqual(start, -1, `${name} not found`);
  const braceStart = src.indexOf('{', start);
  let depth = 0;
  for (let i = braceStart; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  assert.fail(`unbalanced braces in ${name}`);
}

const argFn = new Function(`${extractFunction('_rpViewLogQueueRowArg')}; return _rpViewLogQueueRowArg;`)();

test('a string row id never reaches the onclick as a bare identifier', () => {
  // The exact shape from the bug report.
  assert.equal(argFn({ queueRowId: null, id: 'done-imagestudio-612b' }), 'null');
  assert.equal(argFn({ id: 'done-orbit-projection-5551' }), 'null');
  assert.equal(argFn({ queueRowId: undefined, id: 'done-orbit-q9750' }), 'null');
});

test('a real numeric queue row id is preserved', () => {
  assert.equal(argFn({ queueRowId: 9748, id: 'done-sivants-api-q9748' }), '9748');
  assert.equal(argFn({ queueRowId: '9592' }), '9592');
});

test('junk and non-positive ids degrade to null rather than emitting garbage', () => {
  assert.equal(argFn({ queueRowId: 0 }), 'null');
  assert.equal(argFn({ queueRowId: -3 }), 'null');
  assert.equal(argFn({ queueRowId: NaN }), 'null');
  assert.equal(argFn({ queueRowId: 'abc' }), 'null');
  assert.equal(argFn({}), 'null');
  assert.equal(argFn(null), 'null');
});

test('the emitted value is always a valid JavaScript expression', () => {
  // The original defect was a SYNTAX error in the attribute, so assert parseability
  // directly for every shape a row can take.
  const shapes = [
    { queueRowId: null, id: 'done-imagestudio-612b' },
    { id: "weird'quote" },
    { id: 'has spaces and-dashes' },
    { queueRowId: 9748 },
    {},
  ];
  for (const shape of shapes) {
    const emitted = argFn(shape);
    assert.doesNotThrow(() => new Function(`return [${emitted}];`),
      `emitted value must parse: ${emitted}`);
    const [value] = new Function(`return [${emitted}];`)();
    assert.ok(value === null || typeof value === 'number',
      'must resolve to a number or null, never a string or identifier');
  }
});

test('both card templates use the helper, not the raw fallback', () => {
  assert.ok(!/\$\{item\.queueRowId \?\? item\.id\}\)"/.test(src),
    'the raw `queueRowId ?? id` interpolation must be gone from the onclick');
  // Count template interpolations only — the function declaration itself also
  // contains the bare call text.
  const uses = src.match(/\$\{_rpViewLogQueueRowArg\(item\)\}/g) || [];
  assert.ok(uses.length >= 2, 'all View Log buttons must use the helper');
});
