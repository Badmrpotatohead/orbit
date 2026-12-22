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

const item = (queueRowId, status, extra = {}) => ({
  id: `orbit-${queueRowId}`,
  queueRowId,
  project: 'orbit',
  promptNumber: queueRowId,
  status,
  ...extra,
});

const render = (section, status) => context.renderSectionHeader(
  section,
  [{ item: item(1, status), renderKey: 'queue:1' }],
  `fingerprint-${section}`,
);

const heading = html => html.match(/<span style="color:[^>]+>([^<]+)<\/span>/)?.[1];

test('section headings follow the statuses that reach each reducer section', () => {
  const pendingApproval = item(101, 'pending_approval');
  const approvedWaiting = item(102, 'pending');
  const dependencyBlocked = item(103, 'waiting', { dependsOn: '100' });

  assert.equal(context.OrbitPipelineStore.derivePresentation(pendingApproval).section, 'approval');
  assert.equal(context.OrbitPipelineStore.derivePresentation(approvedWaiting).section, 'launchpad');
  assert.equal(context.OrbitPipelineStore.derivePresentation(dependencyBlocked).section, 'waiting');
  assert.equal(heading(render('approval', 'pending_approval')), 'Launchpad');
  assert.equal(heading(render('launchpad', 'pending')), 'Queued');
  assert.equal(heading(render('waiting', 'waiting')), 'Waiting');
});

test('Approval is gone from dividers and Launchpad actions stay on that divider', () => {
  const sections = [
    ['approval', 'pending_approval'],
    ['launchpad', 'pending'],
    ['waiting', 'waiting'],
    ['running', 'running'],
    ['verifying', 'verifying'],
    ['needs-attention', 'needs_input'],
  ];
  const dividers = sections.map(([section, status]) => render(section, status));
  const launchpadDivider = dividers[0];
  const otherDividers = dividers.slice(1).join('\n');

  assert.doesNotMatch(dividers.join('\n'), />Approval<\/span>/);
  assert.match(launchpadDivider, /New Prompt/);
  assert.match(launchpadDivider, /Approve all/);
  assert.doesNotMatch(otherDividers, /New Prompt|Approve all/);
});
