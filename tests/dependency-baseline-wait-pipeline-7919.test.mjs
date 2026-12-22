import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');

function renderNeedsAttentionActions(item) {
  const start = source.indexOf('function _rpNeedsAttentionActionsHtml(');
  const end = source.indexOf('\nfunction _rpNeedsAttentionPanelHtml(', start);
  assert.ok(start >= 0 && end > start, 'Needs Attention actions must remain discoverable');
  const context = vm.createContext({
    esc: (value) => String(value),
    escJsAttr: (value) => String(value).replaceAll("'", '&#39;'),
    _rpActionPolicy: () => ({ allowed: true }),
  });
  context.globalThis = context;
  vm.runInContext(`${source.slice(start, end)}; this.renderActions = _rpNeedsAttentionActionsHtml;`, context, {
    filename: 'needs-attention-dependency-baseline-actions.js',
  });
  return context.renderActions(item);
}

test('dependency-baseline waits render Recheck dependency on the card and pinned strip only', () => {
  const dependencyWait = renderNeedsAttentionActions({
    queueRowId: 7919,
    project: 'orbit',
    status: 'waiting',
    metadata: { dependencyBaselineWait: { code: 'DEPENDENCY_BASELINE_BLOCKED' } },
  });
  assert.match(dependencyWait, />Recheck dependency</);
  assert.match(dependencyWait, /rpPipelineRetryFailedPrompt\(7919\)/);
  assert.match(source, /_rpPipelineSectionForItem\(item\) === 'needs-attention'[\s\S]{0,150}actionBtns = _rpNeedsAttentionActionsHtml\(item\)/,
    'the same action renderer is used by a full Needs Attention card');

  const ordinaryWait = renderNeedsAttentionActions({
    queueRowId: 7920,
    project: 'orbit',
    status: 'waiting',
    metadata: { prelaunchDeferral: { reason: 'depends_on' } },
  });
  assert.doesNotMatch(ordinaryWait, /Recheck dependency|rpPipelineRetryFailedPrompt/);
});
