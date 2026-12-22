import test from 'node:test';
import assert from 'node:assert/strict';
import { parseImpactPayload, impactRiskFromPayload } from '../src/memtrace-impact.js';

test('parseImpactPayload flags pending / notFound / unsupported', () => {
  assert.equal(parseImpactPayload({ __pending: true }).state, 'pending');
  assert.equal(parseImpactPayload({ pending: true }).state, 'pending');
  // The daemon returns a _note (no list) when the symbol is not in the graph.
  assert.equal(parseImpactPayload({ _backend: 'memdb', _note: 'Symbol not found in indexed graph.' }).state, 'notFound');
  assert.equal(parseImpactPayload(null).state, 'unsupported');
  assert.equal(parseImpactPayload({ unavailable: true }).state, 'unsupported');
  assert.equal(parseImpactPayload({ ok: false }).state, 'unsupported');
  assert.equal(parseImpactPayload({ some: 'object', with: 'no list or note' }).state, 'unsupported');
});

test('parseImpactPayload extracts impacted symbols + files across shape variants', () => {
  const fromImpacted = parseImpactPayload({
    impacted: [
      { name: 'startServer', file_path: 'src/index.js' },
      { symbol: 'boot', file: 'src/boot.js' },
      'looseName',
    ],
  });
  assert.equal(fromImpacted.state, 'ok');
  assert.equal(fromImpacted.symbols.length, 3);
  assert.deepEqual(fromImpacted.files.sort(), ['src/boot.js', 'src/index.js']);

  // dependents / results / nodes are accepted too
  assert.equal(parseImpactPayload({ dependents: [{ id: 'x', path: 'a.js' }] }).state, 'ok');
  assert.equal(parseImpactPayload([{ name: 'y', file: 'b.js' }]).state, 'ok');
});

test('parseImpactPayload dedupes files and keys per symbol', () => {
  const r = parseImpactPayload({
    impacted: [
      { name: 'a', file_path: 'src/x.js' },
      { name: 'b', file_path: 'src/x.js' },
    ],
  });
  assert.equal(r.files.length, 1, 'same file counted once');
  assert.equal(r.symbols.length, 2, 'distinct symbols kept');
});

test('impactRiskFromPayload reads an explicit daemon risk rating', () => {
  assert.equal(impactRiskFromPayload({ risk: 'high' }), 'high');
  assert.equal(impactRiskFromPayload({ risk_level: 'Medium' }), 'medium');
  assert.equal(impactRiskFromPayload({ overall_risk: 'LOW' }), 'low');
  assert.equal(impactRiskFromPayload({ risk: 'catastrophic' }), null);
  assert.equal(impactRiskFromPayload({}), null);
  assert.equal(impactRiskFromPayload(null), null);
});
