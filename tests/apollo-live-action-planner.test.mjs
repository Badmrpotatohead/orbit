import test from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(import.meta.url);
const { planFromDraft } = req(join(root, 'defaults', 'plugins', 'orbit-apollo-live', 'action-planner.js'));
const projects = [{ slug: 'orbit' }, { slug: 'website' }];
const tools = [
  { name: 'docs.search', readOnly: true },
  { name: 'docs.write', readOnly: false },
];

test('planner maps only exact connected catalog tools with bound project and args', () => {
  const base = { intent: 'research', target: 'docs.search', body: JSON.stringify({ project: 'orbit', args: { q: 'risk' } }) };
  assert.deepEqual(planFromDraft(base, { tools, projects }), { operation: 'connected.read' });
  assert.deepEqual(planFromDraft({ ...base, target: 'Docs.Search' }, { tools, projects }).operation, null);
  assert.equal(planFromDraft({ ...base, body: JSON.stringify({ project: 'unknown', args: {} }) }, { tools, projects }).operation, null);
  assert.equal(planFromDraft({ ...base, body: '{bad' }, { tools, projects }).operation, null);
  assert.equal(planFromDraft({ ...base, target: 'docs.write' }, { tools, projects }).operation, null);
  assert.deepEqual(planFromDraft({ ...base, target: 'docs.write', intent: 'outward' }, { tools, projects }), { operation: 'connected.write' });
});

test('planner recognizes only explicit project listing and bounded context markdown paths', () => {
  assert.deepEqual(planFromDraft({ intent: 'answer', sourceText: 'Apollo, list my projects?', target: '', body: '' }, { projects }), { operation: 'project.list' });
  assert.deepEqual(planFromDraft({ intent: 'answer', sourceText: 'Hey Apollo, list my projects?', target: '', body: '' }, { projects }), { operation: 'project.list' });
  assert.equal(planFromDraft({ intent: 'answer', sourceText: 'Hey Apollo, list my projects and delete them', target: '', body: '' }, { projects }).operation, null);
  assert.equal(planFromDraft({ intent: 'answer', sourceText: 'Tell me about our projects', target: '', body: '' }, { projects }).operation, null);
  assert.deepEqual(planFromDraft({ intent: 'research', target: 'orbit', body: 'notes.md' }, { projects }), { operation: 'context.read' });
  for (const body of ['context/notes.md', '../secret.md', '/root/private.md', 'notes.txt', 'C:\\secret.md']) {
    assert.equal(planFromDraft({ intent: 'research', target: 'orbit', body }, { projects }).operation, null);
  }
});

test('queue planning needs outward intent, explicit research language, registered project and bounded summary', () => {
  const draft = { intent: 'outward', sourceText: 'Please research this issue', target: 'orbit', summary: 'Investigate the issue', body: 'Detailed brief' };
  assert.deepEqual(planFromDraft(draft, { projects }), { operation: 'queue.create' });
  assert.equal(planFromDraft({ ...draft, intent: 'research' }, { projects }).operation, null);
  assert.equal(planFromDraft({ ...draft, target: 'unknown' }, { projects }).operation, null);
  assert.equal(planFromDraft({ ...draft, summary: 'x'.repeat(161) }, { projects }).operation, null);
  assert.equal(planFromDraft({ ...draft, sourceText: 'Please send this message' }, { projects }).operation, null);
  assert.equal(planFromDraft({ ...draft, intent: 'clarify' }, { projects }).operation, null);
});
