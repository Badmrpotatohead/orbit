import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
const dashboardCss = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');

function genericCardTemplate() {
  const start = pipeline.indexOf('    return `<div class="${cardClass}"', pipeline.indexOf('    if (isRunning || isCompleted)'));
  const end = pipeline.indexOf('    </div>`;\n  }\n\n  window.rpApplyRecoveryWork', start);
  assert.notEqual(start, -1, 'generic pipeline card template must exist');
  assert.notEqual(end, -1, 'generic pipeline card template must end before recovery handlers');
  return pipeline.slice(start, end);
}

test('generic pipeline cards keep blocked status, actions, and message responsive', () => {
  const template = genericCardTemplate();

  assert.match(template, /title="\$\{esc\(statusTooltip \|\| statusLabel\)\}"/,
    'every generic status chip exposes its complete label on hover');
  assert.match(template, /class="rp-header-actions" style="display:flex;align-items:center;gap:2px;flex-wrap:wrap;min-width:0;max-width:100%;margin-left:auto"/,
    'the existing action group can wrap rather than clipping controls');
  assert.match(template, /white-space:normal;overflow-wrap:anywhere">\$\{esc\(desc\)\}<\/p>/,
    'the generic card message uses the full available line instead of a one-line clip');
  assert.match(template, /max-width:100%;font-size:10px[^`]*overflow-wrap:anywhere/,
    'blocked status detail can wrap within the card');
});

test('pipeline header CSS has no fixed status or action clipping columns', () => {
  const headerCss = dashboardCss.slice(
    dashboardCss.indexOf('  /* Card-header geometry:'),
    dashboardCss.indexOf('  #rp-pipeline-content > [data-rp-freeze-new-bucket]'),
  );

  assert.doesNotMatch(headerCss, /(?:flex:\s*0\s+0\s+112px|width:\s*112px|max-width:\s*112px)/,
    'actions must not be constrained to the former clipping column');
  assert.doesNotMatch(headerCss, /(?:flex:\s*0\s+0\s+84px|width:\s*84px|max-width:\s*84px)/,
    'status chips must not be constrained to the former clipping column');
  assert.match(headerCss, /flex-wrap:\s*wrap;/,
    'the action cluster wraps at narrow widths');
  assert.match(headerCss, /max-width:\s*min\(100%, 18rem\);/,
    'status labels can use available space while retaining an ellipsis boundary');
});
