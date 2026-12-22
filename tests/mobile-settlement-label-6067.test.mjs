// #6067 — "Shipped" must not appear while a row is still settling.
//
// The mobile verdict resolver had a legacy fallback that read `report_status`
// straight off the row. A completion report latches the moment the agent finishes,
// but the row then spends the whole settlement window (evidence gate, commit
// verification, worktree integration, slot return, completion-log write) in
// `finalizing`. That fallback turned "the agent said Shipped" into "this shipped",
// which is exactly the claim the dependent-release gate was still refusing to make.
//
// verdict.ts is erasable-syntax TypeScript. The sanctioned Electron runner uses
// Node 20, so the shared loader falls back to transpilation when native type
// stripping is unavailable while still exercising the real resolver.
import test from 'node:test';
import assert from 'node:assert/strict';
import { importErasableTs } from './helpers/load-ts.mjs';

const { resolveMobileVerdict, SETTLING_LABEL } = await importErasableTs(
  new URL('../orbit-mobile/src/components/mobile/verdict.ts', import.meta.url)
);

test('a latched Shipped report on a finalizing row is not a Shipped verdict', () => {
  const resolved = resolveMobileVerdict({ status: 'finalizing', report_status: 'Shipped' });
  assert.equal(resolved.verdict, null);
  assert.equal(resolved.status, null);
  assert.equal(resolved.settling, true);
  assert.equal(resolved.label, SETTLING_LABEL);
  assert.doesNotMatch(resolved.label, /shipped/i);
});

test('the same suppression holds for every settlement status', () => {
  for (const status of ['finalizing', 'finalizing_blocked', 'verifying', 'pending_gate2', 'pending_gate2_with_failures']) {
    const resolved = resolveMobileVerdict({ status, reportStatus: 'Shipped' });
    assert.equal(resolved.verdict, null, `${status} must not resolve a verdict`);
    assert.equal(resolved.label, SETTLING_LABEL, `${status} must read as integrating`);
  }
});

test('a running row with a latched report is withheld but is not labelled integrating', () => {
  const resolved = resolveMobileVerdict({ status: 'running', report_status: 'Shipped' });
  assert.equal(resolved.verdict, null);
  assert.equal(resolved.settling, false);
  assert.equal(resolved.label, null);
});

test('the row own canonical verdict still wins — this gate withholds, it never promotes', () => {
  const resolved = resolveMobileVerdict({ status: 'completed', verdict: 'shipped' });
  assert.equal(resolved.verdict, 'shipped');
  assert.equal(resolved.status, 'completed');
  assert.equal(resolved.label, 'Shipped');
  assert.equal(resolved.settling, false);
});

test('a terminal row with only a legacy report status still resolves', () => {
  const resolved = resolveMobileVerdict({ status: 'completed' });
  assert.equal(resolved.verdict, 'shipped');
  assert.equal(resolved.label, 'Shipped');
});

test('partial and failed outcomes are unaffected by the settlement guard', () => {
  assert.equal(resolveMobileVerdict({ status: 'partial' }).label, 'Partial');
  assert.equal(resolveMobileVerdict({ status: 'failed' }).label, 'Failed');
});

test('a finalizing queue row paired with a terminal completion entry reads from the entry', () => {
  // The completion record is the durable terminal write; a stale queue row that
  // has not caught up must not erase it.
  const resolved = resolveMobileVerdict({ status: 'finalizing' }, { verdict: 'shipped' });
  assert.equal(resolved.verdict, 'shipped');
  assert.equal(resolved.label, 'Shipped');
});
