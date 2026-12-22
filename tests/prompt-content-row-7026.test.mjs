import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const fixtureRoot = join(tmpdir(), `orbit-prompt-content-7026-${randomUUID()}`);
const configDir = join(fixtureRoot, '.orbit');
mkdirSync(configDir, { recursive: true });
process.env.ORBIT_CONFIG_DIR = configDir;
writeFileSync(join(configDir, 'config.json'), JSON.stringify({
  projectsRoot: fixtureRoot,
  projects: { 'content-fixture': { path: fixtureRoot, completion_log: 'COMPLETION_LOG.md' } },
}));

const queue = await import('../src/queue.js');
await queue.initQueue();
const { mountQueueRoutes } = await import('../src/routes/queue.js');
const dashboardSource = await readFile(join(projectRoot, 'src/dashboard.html'), 'utf8');

function extractFunction(source, name) {
  const match = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(source);
  assert.ok(match, `${name} must exist`);
  const start = match.index;
  const paramsStart = source.indexOf('(', start);
  let paramsDepth = 1;
  let paramsEnd = paramsStart + 1;
  while (paramsDepth > 0 && paramsEnd < source.length) {
    if (source[paramsEnd] === '(') paramsDepth++;
    else if (source[paramsEnd] === ')') paramsDepth--;
    paramsEnd++;
  }
  const open = source.indexOf('{', paramsEnd);
  let depth = 1;
  let index = open + 1;
  while (depth > 0 && index < source.length) {
    if (source[index] === '{') depth++;
    else if (source[index] === '}') depth--;
    index++;
  }
  assert.equal(depth, 0, `${name} must have a complete body`);
  return source.slice(start, index);
}

let contentHandler;
const app = {
  get(path, ...callbacks) {
    if (path === '/queue/:project/:id/content') contentHandler = callbacks.at(-1);
  },
  post() {}, patch() {}, put() {}, delete() {},
};

mountQueueRoutes({
  app,
  config: { projects: { 'content-fixture': { path: fixtureRoot, completion_log: 'COMPLETION_LOG.md' } }, settings: {}, modelTiers: {} },
  requireLocalhost() {}, requireLocalhostOrToken() {}, requireLocalhostOrTokenOrSivantsJwt() {},
  activeCodeProcesses: new Map(), _pipelineDismissedIds: new Set(),
  broadcastDeployEvent() {}, spawnClaudeCode() {}, markDashboardReady() {},
  shouldEscalateLowPromptReview() { return false; },
  getExecutionSlotStatus() {
    return {
      available: true, constraint: null,
      project: { occupied: 0, limit: 3, available: true },
      global: { occupied: 0, limit: 4, available: true },
    };
  },
});

function invokeContent(project, id) {
  let statusCode = 200;
  let body;
  contentHandler({ params: { project, id: String(id) } }, {
    status(code) { statusCode = code; return this; },
    json(value) { body = value; return this; },
  });
  return { statusCode, body };
}

test('#7026 row-content endpoint returns only the selected row content for every pipeline status', () => {
  assert.equal(typeof contentHandler, 'function', 'row-content route must be registered');
  for (const status of ['pending', 'held', 'running', 'completed']) {
    const content = `[Orbit] Prompt #7026 — ${status} fixture\n\nOnly this body is returned.`;
    const id = queue.enqueue('content-fixture', content, null, status);
    const result = invokeContent('content-fixture', id);
    assert.equal(result.statusCode, 200, status);
    assert.deepEqual(result.body, { id, content }, status);
  }
  const missing = invokeContent('content-fixture', 999999);
  assert.equal(missing.statusCode, 404);
});

test('#7026 expanded-card content uses one narrow request and caps timeout retries without a pipeline rerender', async () => {
  const promptSection = { innerHTML: '' };
  const expandElement = { classList: { contains: name => name === 'open' } };
  const scheduled = [];
  const requests = [];
  let pipelineRenders = 0;
  const context = vm.createContext({
    console,
    Promise,
    Error,
    Number,
    String,
    Math,
    Map,
    Set,
    setTimeout(fn, delay) {
      scheduled.push({ fn, delay });
      return scheduled.length;
    },
    clearTimeout() {},
    esc: value => String(value ?? ''),
    escJsAttr: value => String(value ?? ''),
    _rpRetryLabel: attempt => `Retrying in ${attempt}s`,
    _rpRetryDelayMs: attempt => Number(attempt) * 1_000,
    _rpPromptContentLoading: new Set(),
    _rpPromptContentRetryTimers: new Map(),
    _rpPipelineData: [{ id: 'card-7026', project: 'content-fixture', queueRowId: 7026, content: '' }],
    _rpCachedPromptContent: () => '',
    _rpRememberPromptContent: () => {},
    rpPipelineRender() { pipelineRenders++; },
    safeFetch: async (url, timeoutMs, options) => {
      requests.push({ url, timeoutMs, options });
      return { ok: false, status: 0, errorType: 'timeout', error: 'Request timed out.' };
    },
    document: {
      getElementById(id) {
        if (id === 'rp-pl-prompt-section-card-7026') return promptSection;
        if (id === 'rp-pl-expand-card-7026') return expandElement;
        return null;
      },
    },
  });
  vm.runInContext([
    'var _RP_PROMPT_CONTENT_MAX_ATTEMPTS = 5;',
    extractFunction(dashboardSource, '_rpFetchPromptContentOnce'),
    extractFunction(dashboardSource, '_rpPromptContentFailureNote'),
    extractFunction(dashboardSource, '_rpPromptContentRetryHtml'),
    extractFunction(dashboardSource, '_rpClearPromptContentRetry'),
    extractFunction(dashboardSource, '_rpFetchPromptContent'),
  ].join('\n'), context);

  const settle = async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await new Promise(resolve => setImmediate(resolve));
  };
  context._rpFetchPromptContent('card-7026');
  for (let retry = 0; retry < 4; retry++) {
    await settle();
    assert.equal(scheduled.length, 1, `attempt ${retry + 1} schedules one bounded retry`);
    const next = scheduled.shift();
    next.fn();
  }
  await settle();

  assert.equal(requests.length, 5, 'initial request plus four exponential retries is the cap');
  assert.deepEqual([...new Set(requests.map(request => request.url))], ['/queue/content-fixture/7026/content']);
  assert.equal(requests.every(request => request.timeoutMs === 5_000 && request.options.returnResponse === true), true);
  assert.equal(scheduled.length, 0, 'the fifth failed request does not schedule a hot-loop retry');
  assert.equal(pipelineRenders, 0, 'content retry state stays in the expanded card section');
  assert.match(promptSection.innerHTML, /Server slow\. Automatic retries are paused\./);
  assert.match(promptSection.innerHTML, />Retry</);
});

test('#7026 hover prefetch requests projection metadata without prompt bodies', () => {
  assert.match(dashboardSource, /safeFetch\(`\/queue\/\$\{encodeURIComponent\(project\)\}\?omitContent=true`, 4_000\)/);
  assert.doesNotMatch(dashboardSource, /if \(fresh\.content\)\s+item\.content/);
});
