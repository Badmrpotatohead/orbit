import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

test('desktop and PWA cards render retry controls and post the selected model id', () => {
  const desktop = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const mobile = readFileSync(new URL('../orbit-mobile/src/components/Pipeline.tsx', import.meta.url), 'utf8');
  const mobileApi = readFileSync(new URL('../orbit-mobile/src/services/api.ts', import.meta.url), 'utf8');
  const mobileMapper = readFileSync(new URL('../orbit-mobile/src/services/queueEntryMapper.js', import.meta.url), 'utf8');

  assert.match(desktop, /function pdQueueRetryOnModel\(/);
  assert.match(desktop, /openModal\(`Retry #\$\{String\(promptNumber\)/);
  assert.match(desktop, /id="pd-retry-model-select"/);
  assert.match(desktop, /id="pd-retry-model-cancel"/);
  assert.match(desktop, /id="pd-retry-model-confirm"/);
  assert.match(desktop, /body: JSON\.stringify\(\{ model: selectedModel \}\)/);
  assert.match(desktop, /failed provider is listed last/);
  assert.match(pipeline, /data-retry-on-model/);
  assert.match(pipeline, /pdQueueRetryOnModel\(/);
  assert.match(mobile, /data-retry-on-model/);
  assert.match(mobile, /Retry on…/);
  assert.match(mobile, /handleRetry\(entry, model\)/);
  assert.match(mobile, /data-retry-model-picker/);
  assert.match(mobileApi, /retryEntry: \(id: string, model\?: string \| null\)/);
  assert.match(mobileApi, /JSON\.stringify\(\{ model: model\.trim\(\) \}\)/);
  assert.match(mobileMapper, /retryFailureClass: item\.retryFailureClass \?\? item\.retry_failure_class \?\? null/);
});

test('desktop retry picker uses the shared modal and preserves retry behavior', () => {
  const desktop = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const start = desktop.indexOf('function pdQueueRetryOnModel(');
  const end = desktop.indexOf('\nfunction _pdRetryRefusalText', start);
  assert.ok(start >= 0 && end > start, 'retry picker function is bounded in the dashboard source');

  const dom = new JSDOM(`<!doctype html><body>
    <div id="modal" class="hidden">
      <div data-shared-modal-backdrop></div>
      <div data-shared-modal-surface style="background:var(--parchment-surface)">
        <h2 id="modal-title"></h2><div id="modal-body"></div>
      </div>
    </div>
  </body>`);
  const { document } = dom.window;
  const retryCalls = [];
  const context = vm.createContext({
    document,
    window: dom.window,
    ORBIT_MODEL_REGISTRY: {
      openai: [{ id: 'gpt-5.6-sol', selectable: true }],
      anthropic: [{ id: 'claude-sonnet-5', selectable: true }],
      google: [
        { id: 'gemini-4-argon', selectable: true },
        { id: 'gemini-4-carbon', selectable: true },
        { id: 'gemini-4-hydrogen', selectable: true },
        { id: 'gemini-4-neon', selectable: true },
      ],
    },
    MODEL_TIER_MODELS: {
      openai: ['gpt-5.6-sol'],
      anthropic: ['claude-sonnet-5'],
      google: ['gemini-4-argon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon'],
    },
    _rpPipelineData: [],
    pdFindQueueRow: () => ({ promptNumber: '7665', retryFailureClass: { failedProvider: 'openai' } }),
    getModelListForProvider: provider => ({
      openai: ['gpt-5.6-sol'],
      google: ['gemini-3.8-flash'],
      anthropic: ['claude-sonnet-5'],
    }[provider] || []),
    _orbitModelDisplayName: model => ({ 'gpt-5.6-sol': 'GPT 5.6 Sol', 'claude-sonnet-5': 'Claude Sonnet 5' }[model] || model),
    esc: value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    openModal: (title, body) => {
      document.getElementById('modal-title').textContent = title;
      document.getElementById('modal-body').innerHTML = body;
      document.getElementById('modal').classList.remove('hidden');
    },
    closeModal: () => document.getElementById('modal').classList.add('hidden'),
    pdQueueRetryItem: (...args) => retryCalls.push(args),
  });
  vm.runInContext(`${desktop.slice(start, end)}; this.pdQueueRetryOnModel = pdQueueRetryOnModel;`, context);

  context.pdQueueRetryOnModel('orbit', 42, 'queue');
  assert.equal(document.getElementById('modal-title').textContent, 'Retry #7665 on another model');
  const surface = document.querySelector('[data-shared-modal-surface]');
  assert.equal(surface.style.background, 'var(--parchment-surface)');
  assert.notEqual(surface.style.background, 'transparent');
  const groups = [...document.querySelectorAll('#pd-retry-model-select optgroup')];
  assert.deepEqual(groups.map(group => group.label), ['Anthropic', 'Google', 'OpenAI']);
  assert.equal(groups.at(-1).label, 'OpenAI', 'the failed provider is listed last');
  assert.equal(document.querySelector('#pd-retry-model-select option').textContent, 'Claude Sonnet 5');
  const googleOptions = [...document.querySelectorAll('#pd-retry-model-select optgroup[label="Google"] option')].map(option => option.value);
  assert.deepEqual(googleOptions, [
    'gemini-3.8-flash',
    'gemini-4-argon',
    'gemini-4-carbon',
    'gemini-4-hydrogen',
    'gemini-4-neon',
  ], 'retry options combine stale discovery with current selectable registry models');

  document.getElementById('pd-retry-model-cancel').click();
  assert.deepEqual(retryCalls, [], 'Cancel closes without retrying');

  context.pdQueueRetryOnModel('orbit', 42, 'queue');
  const select = document.getElementById('pd-retry-model-select');
  select.value = 'gpt-5.6-sol';
  document.getElementById('pd-retry-model-confirm').click();
  assert.deepEqual(retryCalls, [['orbit', 42, 'queue', 'gpt-5.6-sol']]);
  assert.ok(document.getElementById('modal').classList.contains('hidden'), 'confirm closes the shared modal');
});
