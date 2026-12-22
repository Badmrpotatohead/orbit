import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import vm from 'node:vm';
import { parse } from 'acorn';
import { JSDOM } from 'jsdom';
const project = 'effort-fixture';
const root = join(dirname(fileURLToPath(import.meta.url)), '..', '.orbit', 'tmp', `effort-8150-${randomUUID()}`);
mkdirSync(root, { recursive: true });
process.env.ORBIT_CONFIG_DIR = root;
process.env.ORBIT_DISABLE_TEST_APPROVAL_STAMP = '1';
const config = { projects: { [project]: { path: root, settings: { dispatchWithoutHumanApproval: true }, completion_log: 'COMPLETION_LOG.md' } },
  settings: { requireQueueApproval: true, requirePromptReview: false },
  modelTiers: { low: { model: 'gpt-6.1-sol', provider: 'openai', effort: 'high' }, high: { model: 'claude-opus-5', provider: 'anthropic', effort: 'medium' } } };
writeFileSync(join(root, 'config.json'), JSON.stringify(config));
writeFileSync(join(root, 'COMPLETION_LOG.md'), '# Fixture\n');
const queue = await import('../src/queue.js');
await queue.initQueue();
const { resolvePromptRoutingPlan, mergePromptEffortOverride, routingMetadata } = await import('../src/prompt-routing-plan.js');
const { MODEL_REGISTRY, MODEL_REGISTRY_VIEWS } = await import('../src/model-registry.js');
config.curatedModels = MODEL_REGISTRY_VIEWS.curatedModels;
const { resolveDispatchApproval, buildDispatchEligibility } = await import('../src/dispatch-approval-authority.js');
const { createNativeApprovalService } = await import('../src/native-approval-authority.js');
const { nativeConfigAuthority } = await import('../src/config.js');
const native = createNativeApprovalService({ db: queue.getDb(), configAuthority: nativeConfigAuthority, confirmNative: async () => true });
const { rowToItem, boundQueueRowWorkingMemory } = await import('../src/queue-all-builder.js');
after(() => { queue.getDb().close(); rmSync(root, { recursive: true, force: true }); });
let number = 815000;
function row(status = 'pending_approval', override = null, tier = 'low') {
  const content = `[Orbit] Prompt #${++number} — Fixture\ncomplexity: ${tier}\n\nDo the work.`;
  const id = queue.enqueue(project, content, override ? { effortOverride: override } : {}, status);
  queue.getDb().prepare('UPDATE prompts SET prompt_number = ? WHERE id = ?').run(String(number), id);
  return queue.getById(id);
}
function update(entry, patch) { return queue.updatePromptEffort({ id: entry.id, config, actor: 'fixture', ...patch }); }

test('shared plan resolves coordinator, project tiers, validated substitution and operator-column provenance', () => {
  const cfg = structuredClone(config);
  cfg.projects[project].settings = { complexityTierOverride: true, tierModel_low: 'gpt-6-luna' };
  let plan = resolvePromptRoutingPlan({ project, content: 'complexity: low', model: 'gpt-5.6-sol', metadata: { modelColumnSource: { source: 'tier', model: 'gpt-5.6-sol' } } }, cfg);
  assert.equal(plan.model, 'gpt-6-luna');
  assert.equal(plan.provider, 'openai');
  const missing = structuredClone(cfg);
  delete missing.modelTiers.high;
  assert.equal(resolvePromptRoutingPlan({ content: 'complexity: high' }, missing).allowed, false);
  const runnerCfg = structuredClone(config);
  runnerCfg.routingEnvironment = { deepseekRunner: ' API ' };
  assert.equal(resolvePromptRoutingPlan({ content: 'complexity: low', model: 'deepseek-v4-pro' }, runnerCfg).harness, 'deepseek');
  assert.equal(plan.harness, 'codex');
  plan = resolvePromptRoutingPlan({ project, content: 'coordinator: true\ncomplexity: low' }, cfg);
  assert.equal(plan.tierKey, 'high');
  assert.equal(plan.model, 'claude-opus-5');
  cfg.modelTiers.low = { provider: 'google', model: 'unsafe-model', fallbackModel: 'gpt-6-sol', effort: 'high' };
  cfg.projects[project].settings = {};
  plan = resolvePromptRoutingPlan({ project, content: 'complexity: low' }, cfg);
  assert.equal(plan.model, 'gpt-6-sol');
  assert.equal(plan.provider, 'openai');
  assert.equal(plan.validation.substituted, true);
  plan = resolvePromptRoutingPlan({ project, content: 'complexity: high', model: 'gpt-6-luna' }, cfg);
  assert.equal(plan.model, 'gpt-6-luna');
  assert.equal(plan.provider, 'openai');
});

test('override wins; stale model levels clamp, family levels fall back with warnings, default sends no flag', () => {
  const entry = { project, content: 'complexity: low', metadata: { effortOverride: { effort: 'ultra', ultracode: true } } };
  let plan = resolvePromptRoutingPlan(entry, config);
  assert.equal(plan.appliedEffort, 'ultra');
  assert.equal(plan.effortSource, 'override');
  assert.equal(plan.ultracodeSource, 'tier');
  assert.match(plan.warnings.join(' '), /Ultracode.*unavailable/);
  plan = resolvePromptRoutingPlan(entry, config, { model: 'gpt-6-luna' });
  assert.equal(plan.appliedEffort, 'max');
  assert.equal(plan.effortSource, 'override');
  assert.match(plan.staleLabel, /using max/);
  plan = resolvePromptRoutingPlan(entry, config, { provider: 'anthropic', model: 'claude-opus-5', harness: 'claude' });
  assert.equal(plan.appliedEffort, 'high');
  assert.equal(plan.effortSource, 'tier');
  assert.equal(plan.appliedUltracode, true);
  assert.match(plan.warnings.join(' '), /Ultra.*unavailable/);
  plan = resolvePromptRoutingPlan({ ...entry, metadata: { effortOverride: { effort: 'xhigh' } } }, config,
    { provider: 'anthropic', model: 'claude-opus-4-6', harness: 'claude' });
  assert.equal(plan.appliedEffort, 'max');
  assert.match(plan.staleLabel, /using max/);
  assert.equal(resolvePromptRoutingPlan({ ...entry, metadata: { effortOverride: { effort: 'default' } } }, config).appliedEffort, null);
  const google = resolvePromptRoutingPlan({ ...entry, metadata: { effortOverride: { effort: 'max' } } }, config,
    { provider: 'google', model: 'gemini-3.5-flash', harness: 'antigravity' });
  assert.equal(google.effortSource, 'tier');
  assert.equal(google.appliedEffort, 'high');
  assert.match(google.staleLabel, /Max is unavailable/);
});

test('approved and reviewed prompt stays approved, reviewed and byte-identical; SQL merges fields and reset clears only override', async () => {
  const entry = row('pending_approval', { effort: 'xhigh', ultracode: true }, 'high');
  const db = queue.getDb();
  db.prepare("UPDATE prompts SET review_status='done', review_verdict='APPROVE', review_text='Reviewed.', review_ack=1 WHERE id=?").run(entry.id);
  const grant = await native.execute(native.prepare({ action: 'approve', project, rowIds: [entry.id] }));
  assert.equal(grant.ok, true, JSON.stringify(grant));
  const before = db.prepare('SELECT * FROM prompts WHERE id=?').get(entry.id);
  const receiptCount = db.prepare('SELECT COUNT(*) n FROM queue_approval_receipts WHERE queue_row_id=?').get(entry.id).n;
  assert.equal(update(entry, { effort: 'default' }).applied, true);
  const afterRow = db.prepare('SELECT * FROM prompts WHERE id=?').get(entry.id);
  for (const key of ['status', 'content', 'review_status', 'review_verdict', 'review_text', 'review_ack', 'approval_receipt_id', 'approval_subject_hash']) assert.equal(afterRow[key], before[key], key);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM queue_approval_receipts WHERE queue_row_id=?').get(entry.id).n, receiptCount);
  assert.equal(buildDispatchEligibility(resolveDispatchApproval(afterRow, { db, projectPolicy: { enabled: true } })).eligible, true);
  assert.equal(routingMetadata(afterRow.metadata).effortOverride.ultracode, true);
  assert.equal(update(entry, { effort: null }).effortPlan.effortSource, 'tier');
  assert.equal(routingMetadata(queue.getById(entry.id).metadata).effortOverride.ultracode, true);
  assert.equal(update(entry, { reset: true }).applied, true);
  assert.equal(Object.hasOwn(routingMetadata(queue.getById(entry.id).metadata), 'effortOverride'), false);
});

test('conditional write loses to a launcher claim; claimed rows report applied:false', () => {
  const entry = row('queued');
  const db = queue.getDb();
  const prepare = db.prepare.bind(db);
  db.prepare = sql => {
    const stmt = prepare(sql);
    if (sql.startsWith('UPDATE prompts SET metadata =')) {
      prepare("UPDATE prompts SET status='launching' WHERE id=?").run(entry.id);
    }
    return stmt;
  };
  try {
    const result = update(entry, { effort: 'ultra' });
    assert.equal(result.applied, false);
    assert.equal(result.statusCode, 409);
    assert.equal(routingMetadata(queue.getById(entry.id).metadata).effortOverride, undefined);
  } finally { db.prepare = prepare; }
  assert.equal(update(entry, { effort: 'high' }).statusCode, 409);
});

test('per-field validation is atomic; null objects, false ultracode and default effort retain independent values', () => {
  const entry = row('retrying', null, 'high');
  queue.getDb().prepare("UPDATE prompts SET metadata='{\"effortOverride\":null,\"retained\":true}' WHERE id=?").run(entry.id);
  assert.equal(update(entry, { ultracode: true }).applied, true);
  assert.equal(update(entry, { effort: 'low' }).applied, true);
  assert.equal(update(entry, { ultracode: null }).applied, true);
  const before = queue.getById(entry.id).metadata;
  assert.equal(update(entry, { effort: 'ultra', ultracode: false }).ok, false);
  assert.deepEqual(queue.getById(entry.id).metadata, before);
  assert.equal(update(entry, { ultracode: false }).effortPlan.appliedUltracode, false);
  const saved = routingMetadata(queue.getById(entry.id).metadata);
  assert.equal(saved.effortOverride.effort, 'low');
  assert.equal(saved.retained, true);
});

test('queue projection retains override and model-column provenance after working-memory trim; follows changed tiers', () => {
  const entry = row('waiting', { effort: 'ultra' });
  entry.model = 'claude-opus-5';
  entry.metadata = { effortOverride: { effort: 'ultra' }, modelColumnSource: { source: 'tier', model: entry.model } };
  boundQueueRowWorkingMemory(entry, { idle: true });
  const item = rowToItem(entry, null, config, Date.now());
  assert.equal(item.effortPlan.appliedEffort, 'ultra');
  assert.equal(item.effortPlan.model, 'gpt-6.1-sol');
  const inheriting = row('waiting');
  const cfg = structuredClone(config);
  assert.equal(rowToItem(inheriting, null, cfg, Date.now()).effortPlan.tierLabel, 'Tier (High)');
  cfg.modelTiers.low.effort = 'max';
  assert.equal(rowToItem(inheriting, null, cfg, Date.now()).effortPlan.tierLabel, 'Tier (Max)');
});

test('same-row retry, fresh successor and quota fallback retain the override and revalidate model-family changes', () => {
  const entry = row('pending', { effort: 'ultra', ultracode: false });
  queue.getDb().prepare("UPDATE prompts SET status='failed' WHERE id=?").run(entry.id);
  const fresh = queue.createRetrySuccessor(entry.id, { reason: 'effort-test' });
  assert.equal(fresh.ok, true, JSON.stringify(fresh));
  const successor = queue.getById(fresh.newId || fresh.successor?.id);
  assert.equal(routingMetadata(successor.metadata).effortOverride.effort, 'ultra');
  queue.getDb().prepare("UPDATE prompts SET status='failed' WHERE id=?").run(successor.id);
  const same = queue.retrySameRowNoWork(successor.id, { reason: 'effort-test' });
  assert.equal(same.ok, true, JSON.stringify(same));
  assert.equal(routingMetadata(queue.getById(successor.id).metadata).effortOverride.effort, 'ultra');
  const failed = row('pending', { effort: 'ultra', ultracode: false });
  queue.getDb().prepare("UPDATE prompts SET status='failed' WHERE id=?").run(failed.id);
  const fallback = queue.enqueueFallback(queue.getById(failed.id), 'claude-opus-5');
  assert.equal(fallback.ok, true, JSON.stringify(fallback));
  const fallbackRow = queue.getById(fallback.newId);
  assert.equal(routingMetadata(fallbackRow.metadata).effortOverride.effort, 'ultra');
  const plan = resolvePromptRoutingPlan(fallbackRow, config);
  assert.equal(plan.provider, 'anthropic');
  assert.equal(plan.appliedEffort, 'high');
  assert.equal(plan.effortSource, 'tier');
  assert.ok(plan.warnings.length);
  assert.ok(queue.RETRY_CHILD_METADATA_ALLOWLIST.includes('effortOverride'));
  const source = readFileSync(new URL('../src/queue.js', import.meta.url), 'utf8');
  const start = source.indexOf('export const RETRY_CHILD_METADATA_ALLOWLIST');
  const end = source.indexOf('function _createAndSettleDispositionRetryChild', start);
  const buildChild = Function('_metadataObject', '_depsFromRow',
    source.slice(start, end).replace('export const', 'const') + ';return _buildDispositionRetryChildMetadata;')(
      entry => routingMetadata(entry.metadata), () => []);
  assert.deepEqual(buildChild(entry).effortOverride, routingMetadata(entry.metadata).effortOverride);
});

test('dashboard inline scripts parse and controls render the server plan, gated options, reset and stale actual effort', () => {
  const source = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  let count = 0;
  for (const match of source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (/src=|application\/json|importmap/.test(match[1])) continue;
    parse(match[2], { ecmaVersion: 'latest', sourceType: /type=["']module/.test(match[1]) ? 'module' : 'script' }); count++;
  }
  assert.ok(count > 0);
  const start = source.indexOf('function promptEffortControlsHtml');
  const helperEnd = source.indexOf('\nfunction _modelTierEffortSelectOptions', source.indexOf('function _modelTierEffortOptions', start) + 12);
  const ctx = vm.createContext({ ORBIT_MODEL_REGISTRY: MODEL_REGISTRY, esc: String, Object, String, Number, window: { _activePromptEffortPopoverId: null }, _sbSectionLabel: text => `<section>${text}</section>`, _sbIcon: name => name });
  vm.runInContext(source.slice(start, helperEnd), ctx);
  let html = ctx.promptEffortControlsHtml({ id: 1, status: 'waiting', effortPlan: resolvePromptRoutingPlan({ content: 'complexity: low' }, config) });
  assert.match(html, /<strong[^>]*>High<\/strong>/);
  assert.doesNotMatch(html, /Tier ·/);
  assert.doesNotMatch(html, /<select|<input[^>]*type="checkbox"|window\.confirm|confirm\(/i);
  assert.doesNotMatch(html, /Ultracode/);
  ctx.window._activePromptEffortPopoverId = 'pipeline:1';
  html = ctx.promptEffortControlsHtml({ id: 1, status: 'waiting', effortPlan: resolvePromptRoutingPlan({ content: 'complexity: low' }, config) });
  assert.match(html, /data-prompt-effort-popover="pipeline:1"/);
  assert.match(html, /Default/);
  assert.match(html, /CLI default/);
  assert.match(html, /Extra High/);
  assert.match(html, /class="sb-card-row"/);
  assert.match(html, /position:absolute/);
  ctx.window._activePromptEffortPopoverId = null;
  const cfg = structuredClone(config);
  cfg.modelTiers.low.effort = 'max';
  html = ctx.promptEffortControlsHtml({ id: 1, status: 'waiting', effortPlan: resolvePromptRoutingPlan({ content: 'complexity: low' }, cfg) });
  assert.match(html, /<strong[^>]*>Max<\/strong>/);
  assert.doesNotMatch(html, /Tier ·/);
  ctx.window._activePromptEffortPopoverId = 'pipeline:1';
  html = ctx.promptEffortControlsHtml({ id: 1, status: 'waiting', effortPlan: resolvePromptRoutingPlan({ content: 'complexity: high', metadata: { effortOverride: { effort: 'ultra' } } }, config) });
  assert.match(html, /data-prompt-effort-popover="pipeline:1"/);
  assert.match(html, /Reset to tier/);
  assert.match(html, /Ultra.*unavailable/);
  assert.match(html, /<strong[^>]*>Medium<\/strong>/);
  assert.match(html, /data-saved-value="ultra"/);
  assert.match(html, /data-rp-bypass-lock/);
  assert.match(html, /Coordinator subtasks do not inherit/);
  ctx.window._activePromptEffortPopoverId = null;
  const pendingEffortStatuses = ['pending', 'pending_review', 'pending_approval', 'staged', 'waiting', 'queued', 'retrying'];
  const effortHelper = source.slice(source.indexOf('function promptEffortControlsHtml'), source.indexOf('\nwindow._activePromptEffortPopoverId', source.indexOf('function promptEffortControlsHtml')));
  for (const status of pendingEffortStatuses) assert.ok(effortHelper.includes(`'${status}'`), `effort helper supports ${status}`);
  const pipelineCardRenderer = pipeline.slice(pipeline.indexOf('function _rpCardHtml'), pipeline.indexOf('function rpPipelineCardHtml'));
  assert.match(pipelineCardRenderer, /if \(isCardCollapsed\)[\s\S]*?rpSandboxRunTargetHtml\(item\)[\s\S]{0,200}promptEffortControlsHtml\(item\)/, 'Basic-mode card calls the effort helper');
  assert.match(pipelineCardRenderer, /_sandboxTargetHtml\}\s*\n\s*\$\{typeof promptEffortControlsHtml === 'function' \? promptEffortControlsHtml\(item, 'pipeline', 'pipeline-header'\) : ''\}\s*\n\s*<span[^>]*rp-line[\s\S]{0,160}\$\{_approveEditCancelHtml\}/, 'Advanced pending card places one effort chip between Run in and the divider');
  assert.match(pipelineCardRenderer, /rpSandboxRunTargetHtml\(item\)[\s\S]{0,200}promptEffortControlsHtml\(item\)/, 'Expanded pipeline card calls the effort helper');
  assert.equal((pipelineCardRenderer.match(/promptEffortControlsHtml\(item/g) || []).length, 3, 'Basic, Advanced, and expanded pipeline templates each call the effort helper once');
  const projectQueueItem = source.slice(source.indexOf('function _renderPdQueueItem'), source.indexOf('function renderPdQueueLanesHTML'));
  assert.match(projectQueueItem, /promptEffortControlsHtml\(r, `project-queue-\$\{winId\}`\)/, 'Project Queue card calls the effort helper once');
  assert.equal((projectQueueItem.match(/promptEffortControlsHtml\(r,/g) || []).length, 1);
  const positionHelper = source.slice(source.indexOf('function promptEffortPositionPopover'), source.indexOf('\nfunction promptEffortRefreshOpenViews'));
  assert.match(positionHelper, /document\.body\.appendChild\(popover\)/, 'Popover is moved outside card and list clipping');
  assert.match(positionHelper, /rect\.bottom \+ 4 \+ popHeight <= window\.innerHeight - 8/, 'Popover prefers opening below the chip');
  assert.doesNotMatch(source.slice(source.indexOf('function _renderPdQueueItem'), source.indexOf('function renderPdQueueLanesHTML')), /actionBtns \+= promptEffortControlsHtml/);
  assert.match(source.slice(source.indexOf('function _renderPdQueueItem'), source.indexOf('function renderPdQueueLanesHTML')), /promptEffortControlsHtml\(r, `project-queue-\$\{winId\}`\)/);
});

test('clicking a pipeline effort chip mounts its popover when the effort plan is unchanged', () => {
  const source = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const pipeline = readFileSync(new URL('../src/modules/pipeline.js', import.meta.url), 'utf8');
  const dom = new JSDOM('<body></body>');
  const ctx = vm.createContext({
    ORBIT_MODEL_REGISTRY: MODEL_REGISTRY, esc: String, Object, String, Number,
    window: dom.window, document: dom.window.document,
    requestAnimationFrame: callback => callback(),
    _sbSectionLabel: text => `<section>${text}</section>`, _sbIcon: name => name,
    _rpItemTimestampMs: () => 0,
    _rpPipelineSectionForItem: () => 'queued',
    _rpPipelineSectionIsCollapsed: () => false,
    _rpPipelineCardIsExpanded: () => false,
  });
  const helperStart = source.indexOf('function promptEffortControlsHtml');
  const helperEnd = source.indexOf('\nfunction _modelTierEffortSelectOptions', source.indexOf('function _modelTierEffortOptions', helperStart) + 12);
  vm.runInContext(source.slice(helperStart, helperEnd), ctx);
  const positionStart = source.indexOf('function promptEffortPositionPopover');
  const listenersStart = source.indexOf('\nif (typeof document', source.indexOf('function promptEffortToggle', positionStart));
  vm.runInContext(source.slice(positionStart, listenersStart), ctx);
  const fingerprintStart = pipeline.indexOf('function _rpCardFingerprint(item)');
  const fingerprintEnd = pipeline.indexOf('\nfunction _rpCardFingerprintGate', fingerprintStart);
  vm.runInContext(pipeline.slice(fingerprintStart, fingerprintEnd), ctx);

  const item = { id: 1, queueRowId: 1, status: 'pending_approval', effortPlan: resolvePromptRoutingPlan({ content: 'complexity: low' }, config) };
  const unchangedPlan = item.effortPlan;
  const card = dom.window.document.createElement('article');
  dom.window.document.body.appendChild(card);
  const renderCard = () => {
    const fingerprint = ctx._rpCardFingerprint(item);
    if (card.dataset.fingerprint === fingerprint) return;
    card.dataset.fingerprint = fingerprint;
    card.innerHTML = ctx.promptEffortControlsHtml(item);
  };
  ctx.rpPipelineRender = renderCard;
  renderCard();
  const chip = card.querySelector('button[aria-haspopup="dialog"]');
  chip.addEventListener('click', event => {
    event.stopPropagation();
    ctx.promptEffortToggle('pipeline:1');
  });
  chip.click();

  const popover = dom.window.document.querySelector('[data-prompt-effort-popover="pipeline:1"]');
  assert.ok(popover, 'chip click re-renders the unchanged pipeline card with its popover');
  assert.equal(popover.parentElement, dom.window.document.body, 'popover is positioned outside the card');
  assert.match(popover.textContent, /Tier \(High\)/, 'popover names the tier default');
  assert.equal(item.effortPlan, unchangedPlan, 'opening the popover does not change the resolved effort plan');
  assert.match(card.dataset.fingerprint, /effort-open/);
  assert.doesNotMatch(card.querySelector('button[aria-haspopup="dialog"]').textContent, /Tier ·/);
  dom.window.close();
});

test('tier SSE reloads tiers and server plans; failed card saves restore the saved value', async () => {
  const source = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const events = new Map();
  let refreshed = 0;
  const ctx = vm.createContext({
    state: {}, _sseRouter: { on: (name, fn) => events.set(name, fn) },
    safeFetch: async () => ({ low: { effort: 'max' } }),
    refreshPipeline: async () => refreshed++, rpPipelineRefresh: async () => refreshed++,
    document: { querySelectorAll: () => [], addEventListener: () => {} }, window: { addEventListener: () => {} },
    confirmModal: (title, message, label, callback) => { ctx.pendingConfirm = callback; }, showToast: () => {},
    fetch: async () => ({ ok: false, json: async () => ({ applied: false, error: 'claimed' }) }),
  });
  const start = source.indexOf("_sseRouter.on('model-tiers-changed'");
  vm.runInContext(source.slice(start, source.indexOf('\n});', start) + 4), ctx);
  await events.get('model-tiers-changed')();
  assert.equal(ctx.state.modelTiers.low.effort, 'max');
  assert.equal(refreshed, 2);
  const helperStart = source.indexOf('async function promptEffortChanged');
  vm.runInContext(source.slice(helperStart, source.indexOf('\nfunction _modelTierEffortOptions', helperStart)), ctx);
  ctx.window._promptEffortClosePopover = () => {};
  const ultraButton = { disabled: false, dataset: { savedValue: 'tier' } };
  await ctx.promptEffortChanged(1, 'effort', 'ultra', ultraButton);
  assert.equal(typeof ctx.pendingConfirm, 'function');
  ctx.pendingConfirm();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(ultraButton.disabled, false);
  const ultracodeSwitch = { disabled: false, dataset: { savedChecked: 'false' }, setAttribute() {}, classList: { toggle() {} } };
  await ctx.promptEffortChanged(1, 'ultracode', true, ultracodeSwitch);
  ctx.pendingConfirm();
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(ultracodeSwitch.disabled, false);
});
