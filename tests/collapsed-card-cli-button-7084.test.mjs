import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const root = path.resolve(import.meta.dirname, '..');
const pipelineSource = fs.readFileSync(path.join(root, 'src/modules/pipeline.js'), 'utf8');

test('#7084 — _fullPromptToggleHtml renders CLI button alongside prompt toggle', () => {
  // Check that _fullPromptToggleHtml defines both the toggle button and the CLI button
  assert.match(
    pipelineSource,
    /const _fullPromptToggleHtml = !isCardCollapsed[\s\S]*?rpPipelineToggleFullPrompt[\s\S]*?rpPipelineOpenCli/,
    '_fullPromptToggleHtml must include both rpPipelineToggleFullPrompt and rpPipelineOpenCli',
  );

  assert.match(
    pipelineSource,
    /rpPipelineOpenCli\('\$\{esc\(item\.id\)\}', '\$\{esc\(item\.project\)\}', \$\{item\.queueRowId \|\| 'null'\}, \{ userInitiated: true \}\)/,
    'CLI button in toggle bar must call rpPipelineOpenCli with correct prompt metadata',
  );

  assert.match(
    pipelineSource,
    /<span class="material-symbols-outlined" style="font-size:0\.75rem">terminal<\/span>\s*CLI/,
    'CLI button in toggle bar must render the terminal icon and CLI label',
  );
});

test('#7084 — _fullPromptSectionHtml only renders the Copy button in its header', () => {
  const sectionStart = pipelineSource.indexOf('const _fullPromptSectionHtml =');
  const sectionEnd = pipelineSource.indexOf('const _displaySummaryText', sectionStart);
  assert.notEqual(sectionStart, -1, '_fullPromptSectionHtml definition must exist');
  assert.notEqual(sectionEnd, -1, '_fullPromptSectionHtml must have a bounded definition');

  const sectionSource = pipelineSource.slice(sectionStart, sectionEnd);
  assert.match(sectionSource, /rpPipelineCopy\('\$\{esc\(item\.id\)\}'\)/, 'full prompt header must retain the Copy button');
  assert.doesNotMatch(
    sectionSource,
    /rpPipelineOpenCli|terminal<\/span>\s*CLI/,
    '_fullPromptSectionHtml must not contain a duplicate CLI button',
  );
});

test('#7084 — clicking CLI button on card does not toggle card expansion', () => {
  const dom = new JSDOM(`
    <article class="rp-pipeline-card" data-rp-card-toggle="queue:11541" tabindex="0" role="button"
      aria-expanded="false" aria-controls="rp-pl-expand-orbit-11541">
      <div class="card-body">
        <div style="display:flex;align-items:center;gap:6px;justify-content:flex-start" onclick="event.stopPropagation()">
          <button type="button" class="pd-queue-copy-btn" onclick="event.stopPropagation(); window.togglePrompt()" aria-expanded="false" title="View full prompt">
            <span class="material-symbols-outlined" style="font-size:0.75rem">article</span> View full prompt
          </button>
          <button type="button" class="pd-queue-copy-btn" id="cli-btn" onclick="event.stopPropagation(); window.openCli()" title="Open in project CLI tab">
            <span class="material-symbols-outlined" style="font-size:0.75rem">terminal</span> CLI
          </button>
        </div>
      </div>
    </article>
  `, { runScripts: 'dangerously' });

  const toggles = [];
  const cliCalls = [];

  dom.window.openCli = () => cliCalls.push('cli');
  dom.window.togglePrompt = () => toggles.push('toggle-prompt');
  dom.window.rpPipelineToggleExpand = (key) => toggles.push(`card-surface:${key}`);

  const start = pipelineSource.indexOf('const _RP_PIPELINE_CARD_INTERACTIVE_SELECTOR');
  const end = pipelineSource.indexOf('function rpPipelineToggleExpand(', start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  dom.window.eval(pipelineSource.slice(start, end));

  const cliBtn = dom.window.document.getElementById('cli-btn');
  cliBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true, button: 0 }));

  assert.deepEqual(cliCalls, ['cli'], 'CLI action handler must be called');
  assert.deepEqual(toggles, [], 'Card surface expansion toggle must not be called when clicking CLI button');
});
