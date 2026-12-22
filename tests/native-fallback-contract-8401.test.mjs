import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
const config = mkdtempSync(join(tmpdir(), 'orbit-native-fallback-8401-'));
writeFileSync(join(config, 'config.json'), JSON.stringify({ projectsRoot: config, projects: {}, settings: {} }));
process.env.ORBIT_CONFIG_DIR = config;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
const queue = await import('../src/queue.js');
const { nativeVerificationForRow } = await import('../src/native-verification-contract.js');
const nativeInput = row => ({ row, projectConfig: { gitPublish: { mode: 'push-upstream', branch: 'master' } }, runner: 'codex', platform: 'darwin', executionBoundary: 'workspace-only' });
await queue.initQueue();
const db = queue.getDb();
test.after(() => { db.close(); rmSync(config, { recursive: true, force: true }); });
function source(metadata, baseline = 'fixture-existing-snapshot') {
  const project = `native-fallback-${randomUUID()}`;
  const id = queue.enqueue(project, '[Orbit] Prompt #8401 — native fallback\ncomplexity: high\npublication: review-only\npublication_branch: codex/native-fixture', metadata, 'failed', 'gpt-5.6-terra');
  db.prepare('UPDATE prompts SET initial_snapshot_id=? WHERE id=?').run(baseline, id);
  const row = queue.getById(id);
  assert.deepEqual(row.metadata.nativeVerification, metadata.nativeVerification, 'source fixture must retain its actual required profile');
  return row;
}
for (const nativeVerification of [{ version: 1, kind: 'postgres16-firebase-auth' }, { version: 2, kind: 'postgres16-firebase-auth-http-browser' }]) {
  test(`#8401 native fallback retains exact existing v${nativeVerification.version} task scope without runtime/approval reuse`, () => {
    const parent = source({ nativeVerification, effortOverride: 'high', agentHarness: { nativeVerification: { socketDir: '/old' } }, canonicalRunIdentity: { runToken: 'old' } });
    const out = queue.enqueueFallback(parent, 'gpt-5.6-luna', { nativeVerification: { version: 1, kind: 'postgres16' } });
    assert.equal(out.ok, true, out.error);
    const child = queue.getById(out.newId);
    assert.deepEqual(child.metadata.nativeVerification, nativeVerification);
    assert.deepEqual(nativeVerificationForRow(nativeInput(child)), nativeVerification);
    assert.throws(() => nativeVerificationForRow({ ...nativeInput(child), runner: 'claude' }), /Native verification requires/);
    assert.equal(child.initial_snapshot_id, parent.initial_snapshot_id);
    assert.equal(child.metadata.agentHarness, undefined);
    assert.equal(child.metadata.canonicalRunIdentity, undefined);
    assert.equal(child.approval_receipt_id, null);
    assert.equal(child.status, 'pending_approval');
    assert.equal(child.metadata.effortOverride, 'high');
    assert.equal(queue.enqueueFallback(parent, 'gpt-5.6-luna').newId, child.id);
  });
}
test('#8401 pre-baseline native setup refusal creates no doomed child and preserves normal retry evidence', () => {
  const parent = source({ nativeVerification: { version: 1, kind: 'postgres16-firebase-auth' } }, null);
  const out = queue.enqueueFallback(parent, 'gpt-5.6-luna');
  assert.equal(out.ok, false);
  assert.match(out.error, /starting-state snapshot.*normal retry/i);
  const after = queue.getById(parent.id);
  assert.equal(after.status, 'failed');
  assert.equal(after.replaced_by_queue_id, null);
  assert.equal(after.metadata.fallback_to, undefined);
  assert.equal(db.prepare('SELECT count(*) n FROM prompts WHERE fallback_from=?').get(parent.id).n, 0);
});
test('#8401 diagnostics cannot introduce a new native profile to an ordinary fallback', () => {
  const parent = source({}, null);
  const out = queue.enqueueFallback(parent, 'gpt-5.6-luna', { nativeVerification: { version: 2, kind: 'postgres16-firebase-auth-http-browser' } });
  assert.equal(out.ok, true, out.error);
  assert.equal(queue.getById(out.newId).metadata.nativeVerification, undefined);
});
test('#8401 malformed required profile is retained for the normal native guard, never silently downgraded', () => {
  const parent = source({ nativeVerification: { version: 99, kind: 'invalid' } });
  const out = queue.enqueueFallback(parent, 'gpt-5.6-luna');
  assert.equal(out.ok, true, out.error);
  const child = queue.getById(out.newId);
  assert.deepEqual(child.metadata.nativeVerification, parent.metadata.nativeVerification);
  assert.throws(() => nativeVerificationForRow(nativeInput(child)), /Native verification requires/);
});
test('#8401 transactional current source capability wins over stale caller metadata', () => {
  const parent = source({ nativeVerification: { version: 1, kind: 'postgres16-firebase-auth' } });
  const stale = { ...parent, metadata: JSON.stringify({ nativeVerification: { version: 2, kind: 'postgres16-firebase-auth-http-browser' } }) };
  const out = queue.enqueueFallback(stale, 'gpt-5.6-luna');
  assert.equal(out.ok, true, out.error);
  assert.deepEqual(queue.getById(out.newId).metadata.nativeVerification, parent.metadata.nativeVerification);
});
