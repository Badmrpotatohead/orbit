// The Launchpad divider owns the New Prompt button. The reducer used to delete a
// section's header whenever it held zero items, so clearing the Launchpad removed the
// only way to add a prompt. These lock in that the header survives at zero, that
// Approve all does not render as a live "(0)" control, and that every other section is
// still removed when empty.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const root = process.cwd();
const pipelineSource = readFileSync(join(root, 'src/modules/pipeline.js'), 'utf8');
const contractSource = readFileSync(join(root, 'src/modules/pipeline-item-contract.js'), 'utf8');
const storeSource = readFileSync(join(root, 'src/modules/pipeline-store.js'), 'utf8');

const headerStart = pipelineSource.indexOf('function _rpPipelineSectionHeaderHtml(');
const headerEnd = pipelineSource.indexOf('\n// The sole DOM writer for each migrated section.', headerStart);
assert.ok(headerStart >= 0 && headerEnd > headerStart, 'section header renderer must remain discoverable');

const context = vm.createContext({
  console,
  _rpDensityMode: 'advanced',
  _rpPipelineSectionCollapseControlHtml: () => '',
  esc: value => String(value),
});
context.globalThis = context;
vm.runInContext(contractSource, context, { filename: 'pipeline-item-contract.js' });
vm.runInContext(storeSource, context, { filename: 'pipeline-store.js' });
vm.runInContext(
  `${pipelineSource.slice(headerStart, headerEnd)}\nthis.renderSectionHeader = _rpPipelineSectionHeaderHtml;`,
  context,
  { filename: 'pipeline-section-header.js' },
);

const model = (queueRowId) => ({
  item: { id: `orbit-${queueRowId}`, queueRowId, project: 'orbit', status: 'pending_approval' },
});

test('the Launchpad header still renders New Prompt with zero items', () => {
  const html = context.renderSectionHeader('approval', [], 'fp-empty');
  assert.match(html, /openNewPromptModal\(\)/, 'New Prompt must survive an empty Launchpad');
  assert.match(html, /data-rp-reducer-header="approval"/);
});

test('Approve all is hidden at zero rather than rendering a dead "(0)" button', () => {
  const html = context.renderSectionHeader('approval', [], 'fp-empty');
  assert.doesNotMatch(html, /rp-approve-all-btn/, 'nothing to approve, so no button');
  assert.doesNotMatch(html, /Approve all \(0\)/);
});

test('Approve all returns once the Launchpad has items', () => {
  const html = context.renderSectionHeader('approval', [model(1), model(2)], 'fp-two');
  assert.match(html, /rp-approve-all-btn/);
  assert.match(html, /Approve all \(2\)/);
  assert.match(html, /openNewPromptModal\(\)/, 'New Prompt stays alongside it');
});

test('the persistent-section set covers the Launchpad and nothing else', () => {
  const declaration = pipelineSource.match(/_RP_PERSISTENT_SECTIONS\s*=\s*new Set\(\[([^\]]*)\]\)/);
  assert.ok(declaration, '_RP_PERSISTENT_SECTIONS must remain discoverable');
  const members = declaration[1].split(',').map(s => s.trim().replace(/['"]/g, '')).filter(Boolean);
  assert.deepEqual(members, ['approval'], 'only the Launchpad is structural');
});

test('the empty-section removal is gated on the persistent set, not removed outright', () => {
  // Guards against a "fix" that stops removing EVERY empty section, which would leave
  // dead Running/Verifying/History dividers behind.
  const guard = /if \(models\.length === 0 && !_RP_PERSISTENT_SECTIONS\.has\(section\)\) \{[\s\S]{0,200}?header\.remove\(\);/;
  assert.match(pipelineSource, guard, 'non-persistent sections must still drop their header when empty');
});
