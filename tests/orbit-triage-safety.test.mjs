import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
const require = createRequire(import.meta.url);
const { canPoll, allowedProjects, refusal, redact, pendingCount, report } = require('../defaults/plugins/orbit-triage/privacy.js');
const manifest = require('../defaults/plugins/orbit-triage/manifest.json');

test('unpaired network gate is closed, including after revoke or upgrade', () => {
  for (const value of [null, undefined, '', ' ']) assert.equal(canPoll(value), false);
  assert.equal(canPoll('fixture'), true);
  for (const state of ['disconnected', 'upgrade', 'unpaired']) assert.equal(canPoll('fixture', state), false);
});
test('deny by default; heartbeat contains only contract fields of allowed projects', () => {
  const projects = [{ slug: 'book', name: 'Book', path: 'D:\\secret', publishMode: 'commit-only', extra: 'private' },
    { slug: 'hidden', name: 'Hidden Project', path: '/private/project' }];
  assert.deepEqual(allowedProjects(projects, []), []);
  assert.deepEqual(allowedProjects(projects, ['book']), [{ slug: 'book', name: 'Book', publishMode: 'commit-only' }]);
  assert.deepEqual(refusal('hidden', projects, ['book']), { reason: 'not_allowed', message: 'Project is not allowed on this install.' });
  assert.equal(refusal('gone', projects, ['gone']).reason, 'unknown_project');
  assert.equal(refusal('book', projects, ['book']), null);
});
test('summary removes paths, assignments, bearer and token strings before the cap', () => {
  for (const secret of ['D:\\Users\\me\\key.txt', 'C:/Users/me/key', '\\\\server\\share\\key', '/Users/me/private',
    'file:///home/me/file', '"/Users/My Name/private file"', '`/home/My Name/private file`', 'API_KEY=secret', 'PASSWORD="with spaces"', "KEY='two words'", 'tok_1234', 'sk-fixture', 'ghp_fixture', 'Bearer private-value', 'exact-vault-value']) {
    const result = redact('Before ' + secret + '\nAfter', ['exact-vault-value']);
    assert.ok(!result.includes(secret), secret);
    assert.ok(result.includes('After'));
  }
  assert.equal(redact('x'.repeat(5000)).length, 4000);
  const projected = report({ id: 1, status: 'running', readbackVersion: 2, content: 'private prompt', path: 'private path',
    reportSummary: 'KEY=secret' }, 1);
  assert.ok(!JSON.stringify(projected).includes('private'));
});
test('pending cap counts only review and human approval rows', () => {
  const rows = [{ phase: 'review' }, { phase: 'approval' }, { status: 'pending_confirmation' }, { status: 'staged-approved' }, { status: 'pending_approval' }, { phase: 'running' }, null];
  assert.equal(pendingCount(rows), 5);
});
test('private manifest exposes only connection tools; approval operation is explicit; privacy helper has no synchronous IO', () => {
  assert.equal(manifest.secretScope, 'private');
  assert.deepEqual(manifest.permissions, ['toasts:write']);
  assert.deepEqual(manifest.mcp.tools, ['orbit_triage_status', 'orbit_triage_connect_project', 'orbit_triage_tickets']);
  assert.deepEqual(manifest.approvalOperations, ['triage_connect_project']);
  assert.deepEqual(manifest.panelTools, ['triage_pair', 'triage_unpair', 'triage_status', 'triage_sync_now', 'triage_set_allowed', 'triage_pause']);
  assert.doesNotMatch(readFileSync(new URL('../defaults/plugins/orbit-triage/privacy.js', import.meta.url), 'utf8'), /\w+Sync\s*\(/);
});
