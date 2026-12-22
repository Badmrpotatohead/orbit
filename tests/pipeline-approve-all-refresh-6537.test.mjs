import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const dashboardSource = fs.readFileSync(path.join(root, 'src/dashboard.html'), 'utf8');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');

function extractFunction(source, declaration, nextDeclaration) {
  const start = source.indexOf(declaration);
  const end = source.indexOf(`\n${nextDeclaration}`, start);
  assert.ok(start >= 0 && end > start, `${declaration} must remain discoverable`);
  return source.slice(start, end);
}

test('approve-all settles cards from responses without a batch redraw', () => {
  const approveAll = extractFunction(
    dashboardSource,
    'async function pipelineApproveAllQueued()',
    'function _apolloHighSkippedCards',
  );

  assert.match(approveAll, /const responseBody = await res\.json\(\)/);
  assert.match(approveAll, /serverItem: \{[\s\S]*?\.\.\.\(responseBody\.entry \|\| \{\}\)/);
  assert.match(approveAll, /skipPipelineRefresh: true/);
  assert.doesNotMatch(approveAll, /rpPipelineRefresh\(/, 'a post-batch redraw can create a second scroll-time layout shift');
  assert.equal(
    (approveAll.match(/_rpCompleteOptimisticAction\(/g) || []).length,
    1,
    'approve-all must not start a refresh for every item',
  );
});

test('a forced refresh requested during another refresh is retained', () => {
  assert.match(dashboardSource, /var _rpPipelineRefreshQueuedOptions = null;/);
  const wrapperStart = dashboardSource.indexOf('window.rpPipelineRefresh = async function()');
  const wrapperEnd = dashboardSource.indexOf('\n  };\n})();', wrapperStart);
  assert.ok(wrapperStart >= 0 && wrapperEnd > wrapperStart, 'pipeline refresh wrapper must remain discoverable');
  const wrapper = dashboardSource.slice(wrapperStart, wrapperEnd);
  assert.match(wrapper, /if \(options && options\.force === true\) _rpPipelineRefreshQueuedOptions = \{ \.\.\.options \};/);
  assert.match(wrapper, /setTimeout\(\(\) => \{ void window\.rpPipelineRefresh\(queuedOptions\); \}, 0\);/);
});

test('newly approved pending rows use their queue transition time', () => {
  assert.match(
    pipelineSource,
    /const queueTime = item\.status === 'pending'[\s\S]*?item\.updatedAt \|\| item\.updated_at[\s\S]*?item\.createdAt/,
  );
  assert.match(pipelineSource, /timeStr = `queued \$\{rpPipelineRelativeTime\(queueTime\)\}`/);
});
