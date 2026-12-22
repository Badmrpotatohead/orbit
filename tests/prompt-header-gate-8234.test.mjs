import test from 'node:test';
import vm from 'node:vm';
import { parse } from 'acorn';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(tmpdir(), `orbit-header-gate-${randomUUID()}`);
const configDir = join(root, 'orbit-config');
const projectRoot = join(root, 'project');
const project = '__header_gate_8234__';
mkdirSync(configDir, { recursive: true });
mkdirSync(join(projectRoot, 'context', 'audits'), { recursive: true });
process.env.ORBIT_CONFIG_DIR = configDir;
writeFileSync(join(configDir, 'config.json'), JSON.stringify({
  projectsRoot: root,
  settings: { requireQueueApproval: false, requirePromptReview: false },
  projects: { [project]: { path: projectRoot, completion_log: 'COMPLETION_LOG.md' } },
}, null, 2));

const queue = await import('../src/queue.js');
const { applyPromptNumberToContent } = await import('../src/prompt-numbering.js');
const { mountMcpServer } = await import('../src/mcp-server.js');
await queue.initQueue();
queue.configurePromptNumberBlockLeases({
  localNodeId: '69290000-0000-4000-8000-000000000001',
  authorityNodeId: '69290000-0000-4000-8000-000000000001',
  authorityReady: true,
});

const config = {
  settings: { requireQueueApproval: false, requirePromptReview: false },
  projects: { [project]: { path: projectRoot, completion_log: 'COMPLETION_LOG.md' } },
};

function noopApp() {
  return { get() {}, post() {}, use() {}, delete() {} };
}

const { executeMcpTool } = mountMcpServer({
  app: noopApp(), config, pkg: { version: '0.0.0-test' }, _qaRegistry: {}, _internalServerToken: 'test-token',
  broadcastDeployEvent: () => {}, spawnClaudeCode: () => {}, activeCodeProcesses: new Map(), killProcessTree: () => {},
  _kickOffMemtracePreflight: () => {}, getSpawnEnv: () => ({}), getRemoteMcpDevBypassStatus: () => ({ active: false }),
  _getOnboardingUrls: () => ({ orbitUrl: 'http://localhost:4853' }), _getMcpDiscoveryUrls: () => ({ protectedResourceUrl: 'http://localhost:4853/.well-known/oauth-protected-resource' }),
  shouldEscalateLowPromptReview: () => false, _isPromptLabelTaken: () => false, _isPromptNumberTaken: () => false,
  _findAvailablePromptSuffix: () => null, memtraceProxy: null, callSivants: async () => ({}), callGeminiReview: async () => ({}),
  callReviewFallback: async () => ({}), computePrimaryIsDeepSeek: () => false, parseComplexityLevel: content => /complexity: (\w+)/.exec(content)?.[1],
  getLocalNodeName: () => 'test-node', isLocalhost: () => true, enrichWithColor: value => value, getProjectColor: () => null,
  applyPromptNumberToContent, detectClaudeFailure: () => null,
  runOauthDebugTest: async () => ({}), getClaudePath: () => null, getCachedOauthSecret: () => null,
  normalizePromptReviewSettings: settings => settings || {}, promptReviewTierForComplexity: () => 'low', LOW_PROMPT_REVIEW_ESCALATION_NOTE: '',
  getNextPromptNumber: () => 1, reserveNextPromptNumber: () => 1, executeShellExec: async () => ({}), setQueuePauseState: () => {},
  deployFns: {}, notifyFns: {}, requireDestructiveOpApproval: async () => ({ approved: false }), uiActionQueue: new Map(),
});

const { createToolExecutor } = await import('../src/tools.js');
const { mountQueueRoutes } = await import('../src/routes/queue.js');
const { queuePrompt } = await import('../src/prompt.js');
const { validatePromptHeader, repairPromptHeader, buildGeneratedPromptHeader } = await import('../src/prompt-contract.js');
const { buildSubtaskQueueContent } = queue;
const { buildFrontierTriagePrompt } = await import('../src/evidence-incomplete-auto-triage.js');
const { buildPluginPromptContent } = await import('../src/plugins/plugin-queue.js');
const { renderReferenceDeltaFleetBackfillPrompt } = await import('../src/reference-delta.js');

const localTool = createToolExecutor(config, { kickOffMemtracePreflight() {} });
const routes = new Map();
const app = Object.fromEntries(['get', 'post', 'put', 'patch', 'delete', 'use'].map(method => [method,
  (path, ...handlers) => { if (method === 'post') routes.set(path, handlers.at(-1)); }]));
mountQueueRoutes({ app, config, activeCodeProcesses: new Map(), _pipelineDismissedIds: new Set(),
  requireLocalhost() {}, requireLocalhostOrToken() {}, getExecutionSlotStatus: () => ({}),
  broadcastDeployEvent() {}, spawnClaudeCode() {}, _kickOffMemtracePreflight() {},
  getLocalNodeName: () => 'fixture', shouldEscalateLowPromptReview: () => false,
  normalizePromptReviewSettings: () => ({ enabled: false }),
  queuePromptWithAtomicNumber: (slug, content, status, model, metadata) => queuePrompt(slug, content, config, status, model, metadata),
});

async function rest(content) {
  let status = 200, body;
  const res = { status(value) { status = value; return this; }, json(value) { body = value; return this; } };
  await routes.get('/prompt/:project')({ params: { project }, body: { content } }, res);
  return { status, ...body };
}

function snapshot() {
  const db = queue.getDb();
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all()
    .map(row => row.name).filter(name => /number|^prompts$|^sqlite_sequence$/.test(name));
  return JSON.stringify([readFileSync(join(configDir, 'config.json'), 'utf8'),
    tables.map(name => [name, db.prepare(`SELECT * FROM "${name}"`).all()])]);
}

const valid = '[Orbit] Prompt #NEXT — Header fixture\ncomplexity: low\naudit: false\n\nDo the task.';
const cases = [
  ['title', 'complexity: medium\n\nImplement the change.'],
  ['complexity', '[Orbit] Prompt #NEXT — Header fixture\naudit: false\n\nDo the task.'],
  ['audit', '[Orbit] Prompt #NEXT — Header fixture\ncomplexity: low\n\nDo the task.'],
];

for (const [path, submit] of [
  ['MCP', content => executeMcpTool('orbit_queue_prompt', { project, content })],
  ['tools.js', content => localTool('orbit_queue_prompt', { project, content })],
  ['REST', rest],
  ['prompt API', content => queuePrompt(project, content, config, 'pending_approval')],
]) {
  for (const [part, malformed] of cases) test(`${path}: reject missing ${part} without row/number; corrected resubmission succeeds`, async () => {
    const before = snapshot();
    const rejected = await submit(malformed);
    const error = rejected.content?.[0]?.text || rejected.error;
    assert.match(error, new RegExp(`Missing parts: .*${part}`));
    assert.match(error, /line 1: \[Project\] Prompt #NEXT — Title/);
    assert.match(error, /line 2: complexity: medium/);
    assert.match(error, /line 3: audit: false/);
    assert.match(error, /resubmit/);
    assert.equal(snapshot(), before);
    const corrected = `${validatePromptHeader(malformed).exampleHeader}\n\nDo the task.`;
    const accepted = await submit(corrected);
    assert.equal(accepted.isError, undefined, accepted.content?.[0]?.text);
    assert.equal(accepted.error, undefined, accepted.error);
    assert.notEqual(snapshot(), before);
  });
}

test('well-formed headers retain optional depends_on/model tags and suffix labels', () => {
  for (const number of ['NEXT', '42', '42a']) {
    const content = valid.replace('#NEXT', `#${number}`).replace('\n\n', '\ndepends_on: #12\nmodel: custom-model\n\n');
    assert.equal(validatePromptHeader(content).valid, true);
    assert.equal(repairPromptHeader(content), content);
  }
  for (const complexity of ['low', 'medium', 'high', 'ludicrous', 'local']) {
    assert.equal(validatePromptHeader(valid.replace('complexity: low', `complexity: ${complexity}`)).valid, true);
  }
});

test('misordered, invalid and prose-only tags reject with a reusable example', () => {
  for (const content of [valid.replace('complexity: low', 'complexity: extreme'), valid.replace('audit: false', 'audit: maybe'),
    valid.split('\n').reverse().join('\n'), `Do the task.\n${'\n'.repeat(10)}${valid}`]) {
    const check = validatePromptHeader(content);
    assert.equal(check.valid, false);
    assert.equal(validatePromptHeader(check.exampleHeader).valid, true);
  }
});

test('internal producers emit the same header with no bypass', () => {
  for (const content of [
    buildSubtaskQueueContent('Update a component', { complexity: 'low', coordinatorId: 1 }),
    buildSubtaskQueueContent('Update a component', { model: 'custom-model' }),
    buildFrontierTriagePrompt({ project, queueRowId: 1, promptNumber: 1 }),
    buildPluginPromptContent({ projectName: 'Orbit', pluginName: 'Fixture', title: 'Fix issue', body: 'Task' }),
    renderReferenceDeltaFleetBackfillPrompt({ projectName: 'Orbit', slug: 'orbit' }),
    buildGeneratedPromptHeader('Legacy retry body', { project, title: 'Retry' }),
  ]) assert.equal(validatePromptHeader(content).valid, true, content);
  const windowsPrompt = valid.replaceAll('\n', '\r\n');
  assert.equal(buildGeneratedPromptHeader(windowsPrompt), windowsPrompt, 'valid approved text stays byte-identical');
  const legacyRetry = buildGeneratedPromptHeader('Legacy body', { project: 'Orbit', title: 'Retry', promptNumber: '42a' });
  assert.equal(legacyRetry.split('\n')[0], '[Orbit] Prompt #42a — Retry');
});

test('audit-fix attribution stays after the header and is idempotent', async () => {
  const { addAuditAttributionAfterHeader } = await import('../src/audit-attribution.js');
  const tagged = addAuditAttributionAfterHeader(valid, '123');
  assert.equal(validatePromptHeader(tagged).valid, true);
  assert.equal(tagged.split('\n')[3], '<!-- from Audit #123 -->');
  assert.equal(addAuditAttributionAfterHeader(tagged, '123'), tagged);
});

test('a valid approved retry retains its header and inherited approval', async () => {
  const { createNativeApprovalService } = await import('../src/native-approval-authority.js');
  const source = await queuePrompt(project, valid, config, 'pending_approval');
  assert.equal(source.success, true, source.error);
  const native = createNativeApprovalService({ db: queue.getDb(), confirmNative: async () => true });
  const prepared = native.prepare({ action: 'approve', project, rowIds: [source.id] });
  const approval = await native.execute(prepared);
  assert.equal(approval.ok, true, JSON.stringify(approval));
  queue.getDb().prepare("UPDATE prompts SET status='failed', verdict='failed' WHERE id=?").run(source.id);
  const retry = queue.createRetrySuccessor(source.id, { project });
  assert.equal(retry.ok, true, JSON.stringify(retry));
  const row = queue.getById(retry.successor.id);
  assert.equal(validatePromptHeader(row.content).valid, true, row.content);
  assert.equal(queue.resolveVerdict(row), null);
  assert.equal(row.status, 'pending');
});

test('server workspace/API/sandbox policy and atomic owner validate before allocation', () => {
  const server = readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
  const atomic = server.slice(server.indexOf('  async function queuePromptWithAtomicNumber('), server.indexOf('  async function queuePromptWithReviewPolicy('));
  assert.ok(atomic.indexOf('validatePromptHeader(content)') < atomic.indexOf('waitForPromptNumberBlockForAllocation('));
  assert.match(server, /queuePromptWithReviewPolicy\([^]*?normalizeQueueRoutingRequest\(\{ content, complexity, model \}\)/);
  const mcp = readFileSync(new URL('../src/mcp-server.js', import.meta.url), 'utf8');
  assert.doesNotMatch(mcp, /const _hasComplexity|promptMentionsAudit/);
});

// Non-interactive DOM harness: exercises the real modal callbacks without a live browser.
class Element {
  constructor(tag, doc) { this.tagName = tag; this.doc = doc; this.children = []; this.listeners = {}; this.value = ''; }
  append(...children) { for (const child of children) { child.parent = this; this.children.push(child); } }
  setAttribute(name, value) { this[name] = value; }
  addEventListener(name, handler) { this.listeners[name] = handler; }
  remove() { this.parent.children = this.parent.children.filter(child => child !== this); }
  showModal() { this.open = true; }
  close() { this.open = false; }
  focus() { this.doc.activeElement = this; }
  descendants() { return this.children.flatMap(child => [child, ...child.descendants()]); }
  querySelector(selector) { return this.descendants().find(child => selector.split(', ').includes(child.tagName)); }
  click() { this.listeners.click?.({ preventDefault() {} }); }
}
function documentHarness() {
  const doc = { activeElement: { focus() {} } };
  doc.createElement = tag => new Element(tag, doc);
  doc.body = new Element('body', doc);
  return doc;
}
const { completePromptHeader } = await import('../src/modules/prompt-header-modal.js');
for (const theme of ['light', 'dark']) for (const missing of [['audit'], ['complexity'], ['title'], ['title', 'complexity', 'audit']]) {
  test(`static modal ${theme}: ${missing.join(', ')} only; last answer submits automatically`, async () => {
    const doc = documentHarness();
    const lines = valid.split('\n');
    const original = lines.filter((_, index) => !missing.includes(['title', 'complexity', 'audit'][index])).join('\n');
    let submissions = 0;
    const submission = completePromptHeader(original, 'Orbit', { document: doc }).then(content => {
      if (content !== null) { assert.equal(validatePromptHeader(content).valid, true, content); submissions++; }
      return content;
    });
    const dialog = doc.body.children[0];
    assert.equal(dialog.open, true);
    assert.deepEqual(dialog.children.filter(child => child.tagName === 'fieldset').map(section => section.children[0].textContent),
      missing.map(part => ({ title: 'Title', complexity: 'Complexity', audit: 'Audit' })[part]));
    for (const part of missing) {
      const all = dialog.descendants();
      if (part === 'title') all.find(child => child.tagName === 'input').value = 'Header fixture';
      const label = { title: 'Use title', complexity: 'low', audit: 'Audit: false' }[part];
      all.find(child => child.textContent === label).click();
    }
    const completed = await submission;
    assert.equal(submissions, 1);
    assert.equal(completed.split('\n')[2], 'audit: false');
    assert.equal(doc.body.children.length, 0);
    const css = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');
    const tokens = readFileSync(new URL('../src/theme-tokens.css', import.meta.url), 'utf8');
    const modalCSS = css.slice(0, css.indexOf('  html {'));
    for (const token of modalCSS.matchAll(/var\((--[\w-]+)\)/g)) assert.ok(tokens.includes(`${token[1]}:`), token[1]);
    assert.match(tokens, /:root\.dark/);
  });
}

test('Cancel and Escape preserve the exact original draft after partial answers', async () => {
  for (const action of ['cancel', 'escape']) {
    const doc = documentHarness();
    const original = '  Draft body\r\n\r\n';
    const result = completePromptHeader(original, 'Orbit', { document: doc });
    const dialog = doc.body.children[0];
    dialog.descendants().find(child => child.textContent === 'Audit: true').click();
    if (action === 'cancel') dialog.descendants().find(child => child.textContent === 'Cancel').click();
    else dialog.listeners.cancel({ preventDefault() {} });
    assert.equal(await result, null);
    assert.equal(original, '  Draft body\r\n\r\n');
  }
});

test('real dashboard composer: one Audit: false click inserts line 3 and makes one submission; Cancel makes none', async () => {
  const html = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const start = html.indexOf('async function pdQueueSubmitPrompt(');
  const source = html.slice(start, html.indexOf('async function _pdQueuePauseMessageAtApproval(', start));
  for (const action of ['Audit: false', 'Cancel']) {
    const doc = documentHarness();
    const draft = valid.replace('audit: false\n', '');
    const textarea = { value: draft };
    doc.getElementById = id => id === 'pd-queue-new-ta-test' ? textarea : null;
    const requests = [], toasts = [];
    const context = {
      document: doc, _pdQueueSubmitAttempts: new Map(),
      window: { completePromptHeader: (content, project) => completePromptHeader(content, project, { document: doc }),
        OrbitSelectedWorkspace: { isCurrent: () => true, key: () => 'test' } },
      _nodePickerResolveSelection: () => ({ isLocal: true }),
      fetch: async (url, options) => { requests.push({ url, body: JSON.parse(options.body) }); return { ok: true, json: async () => ({ id: 1 }) }; },
      showToast: text => toasts.push(text), pdKeyWinId: id => id, refreshPipeline() {}, rpPipelineRefresh() {},
    };
    vm.runInNewContext(`${source}\nglobalThis.submit = pdQueueSubmitPrompt;`, context);
    const submission = context.submit('test', 'orbit');
    assert.equal(requests.length, 0);
    assert.equal(toasts.length, 0);
    doc.body.children[0].descendants().find(child => child.textContent === action).click();
    await submission;
    if (action === 'Cancel') {
      assert.equal(requests.length, 0);
      assert.equal(textarea.value, draft);
    } else {
      assert.equal(requests.length, 1);
      assert.equal(requests[0].body.content.split('\n')[2], 'audit: false');
      assert.equal(validatePromptHeader(requests[0].body.content).valid, true);
    }
  }
});

test('dashboard inline scripts and static harness parse without opening a browser', () => {
  for (const file of ['../src/dashboard.html', './fixtures/prompt-header-harness-8234.html']) {
    const html = readFileSync(new URL(file, import.meta.url), 'utf8');
    let count = 0;
    for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      if (/\bsrc\s*=/.test(match[1]) || /type=["'](?:application\/json|importmap)/.test(match[1])) continue;
      parse(match[2], { ecmaVersion: 'latest', sourceType: /type=["']module/.test(match[1]) ? 'module' : 'script', allowReturnOutsideFunction: true });
      count++;
    }
    assert.ok(count > 0, file);
  }
});

test('New Prompt retains all five modal complexity answers and the local tier', () => {
  const html = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  const source = html.slice(html.indexOf('function _npTierKeyForComplexity('), html.indexOf('const _NP_QUEUE_PROMPT_LABEL'));
  const select = html.slice(html.indexOf('<select id="np-complexity"')).split('</select>')[0];
  for (const tier of ['low', 'medium', 'high', 'ludicrous', 'local']) {
    assert.ok(select.includes(`value="${tier}"`), tier);
    const model = { value: '', options: [{ value: `${tier}-model` }] };
    const complexity = { value: 'medium' };
    const fields = { 'np-content': { value: valid.replace('complexity: low', `complexity: ${tier}`) },
      'np-complexity': complexity, 'np-model': model,
      'np-project': { options: [{ value: 'orbit', textContent: 'Orbit' }], dataset: {} } };
    const context = { document: { getElementById: id => fields[id] },
      state: { modelTiers: { [tier]: { model: `${tier}-model` } } },
      isModelHidden: () => false, _npCoordinatorAmbiguityState: null };
    vm.runInNewContext(`${source}\nnpAutoParse();`, context);
    assert.equal(complexity.value, tier);
    assert.equal(model.value, `${tier}-model`);
  }
});

test.after(() => { try { queue.getDb().close(); } catch {} try { rmSync(root, { recursive: true, force: true }); } catch {} });

