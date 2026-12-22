import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const css = readFileSync(new URL('../src/dashboard.css', import.meta.url), 'utf8');

function functionSource(name) {
  const match = new RegExp(`function\\s+${name}\\s*\\(`).exec(dashboard);
  assert.ok(match, `${name} must exist`);
  const bodyStart = dashboard.indexOf('{', match.index);
  let depth = 0;
  for (let index = bodyStart; index < dashboard.length; index += 1) {
    if (dashboard[index] === '{') depth += 1;
    if (dashboard[index] === '}' && --depth === 0) return dashboard.slice(match.index, index + 1);
  }
  assert.fail(`could not bound ${name}`);
}

function rendererContext() {
  const model = {
    ITEM_KINDS: { USER: 'user', PROSE: 'prose', TOOL: 'tool', ASK: 'ask', NOTICE: 'notice', SEPARATOR: 'separator' },
    toolCardLabel: item => item.name || 'Tool call',
    toolCardArgs: (item, maxLength = 180) => {
      const value = JSON.stringify(item.input);
      return value.length > maxLength ? value.slice(0, maxLength - 1) + '…' : value;
    },
    toolCardElapsedMs: item => item.elapsedMs ?? null,
    toolCardStatus: item => item.result ? (item.result.isError ? 'failed' : 'ok') : 'pending',
    toolRawText: item => `input:\n${JSON.stringify(item.input, null, 2)}\noutput:\n${item.result?.content || ''}`,
  };
  const context = vm.createContext({
    _apolloAgentSessionState: { chrome: { surface: { title: 'Agent Session' } } },
    _apolloAgentSessionConvModel: () => model,
    _apolloAgentSessionEscape: value => String(value ?? '')
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;'),
  });
  vm.runInContext([
    functionSource('_apolloAgentSessionToolCardHtml'),
    functionSource('_apolloAgentSessionSettledAskRowHtml'),
    functionSource('_apolloAgentSessionAskCardHtml'),
    functionSource('_apolloAgentSessionCanGroupAskTool'),
    functionSource('_apolloAgentSessionAskToolGroupHtml'),
    functionSource('_apolloAgentSessionConvItemHtml'),
    functionSource('_apolloAgentSessionConvItemsHtml'),
  ].join('\n'), context);
  return { context, model };
}

function ask(status = 'pending') {
  return {
    id: 'ask-item',
    kind: 'ask',
    status,
    expanded: false,
    ask: {
      requestId: 'req-1',
      displayName: 'Orbit Queue List',
      description: 'List the queue',
      input: { project: 'orbit', command: 'queue list' },
      toolUseId: 'toolu-1',
    },
  };
}

function tool(over = {}) {
  return {
    id: 'tool-item',
    kind: 'tool',
    name: 'Orbit Queue List',
    input: { project: 'orbit', command: 'queue list', padding: 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ' },
    result: { isError: false, content: '3 queued prompts' },
    toolUseId: 'toolu-1',
    elapsedMs: 5500,
    expanded: false,
    ...over,
  };
}

test('#7337 — pending asks stay full while settled asks are one-line disclosures', () => {
  const { context } = rendererContext();
  const pending = context._apolloAgentSessionAskCardHtml(ask());
  assert.match(pending, /Agent Session is asking permission/);
  assert.match(pending, />Allow</);
  assert.match(pending, />No</);
  assert.match(pending, /apollo-as-ask-subject/);

  const settled = context._apolloAgentSessionAskCardHtml(ask('allow'));
  assert.match(settled, /apollo-as-settled-row/);
  assert.match(settled, /Allowed Orbit Queue List/);
  assert.match(settled, /asked by the agent/);
  assert.doesNotMatch(settled, /apollo-as-ask-subject/);

  const superseded = context._apolloAgentSessionAskCardHtml(ask('superseded'));
  assert.match(superseded, /No longer needed/);
});

test('#7337 — a settled ask expands to the recorded subject and tool rows keep a 60-char preview', () => {
  const { context } = rendererContext();
  const settled = ask('deny');
  let html = context._apolloAgentSessionAskCardHtml(settled);
  assert.match(html, /Denied Orbit Queue List/);
  settled.expanded = true;
  html = context._apolloAgentSessionAskCardHtml(settled);
  assert.match(html, /&quot;project&quot;: &quot;orbit&quot;/);

  const { model } = rendererContext();
  const row = tool();
  html = context._apolloAgentSessionToolCardHtml(model, row);
  assert.match(html, /aria-expanded="false"/);
  assert.match(html, /5\.5s/);
  assert.doesNotMatch(html, /3 queued prompts/);
  row.expanded = true;
  html = context._apolloAgentSessionToolCardHtml(model, row);
  assert.match(html, /3 queued prompts/);
});

test('#7337 — adjacent settled ask and matching tool call share one compact line', () => {
  const { context, model } = rendererContext();
  const html = context._apolloAgentSessionConvItemsHtml(model, [ask('allow'), tool()]);
  assert.equal((html.match(/apollo-as-settled-row/g) || []).length, 1);
  assert.match(html, /Orbit Queue List · allowed · 5\.5s/);
  assert.equal((html.match(/apollo-as-tool/g) || []).length, 0);
});

test('#7337 — three independent tool calls remain three compact rows', () => {
  const { context, model } = rendererContext();
  const html = context._apolloAgentSessionConvItemsHtml(model, [
    tool({ id: 'tool-1', toolUseId: 'toolu-1' }),
    tool({ id: 'tool-2', toolUseId: 'toolu-2' }),
    tool({ id: 'tool-3', toolUseId: 'toolu-3' }),
  ]);
  assert.equal((html.match(/class="apollo-tool-summary"/g) || []).length, 3);
});

test('#7337 — compact rows remain one line in the Apollo/mobile layout', () => {
  assert.match(css, /\.apollo-as-tool \.apollo-tool-summary \{ white-space: nowrap; overflow: hidden; \}/);
  assert.match(css, /\.apollo-as-settled-row \{[\s\S]*?white-space: nowrap/);
  assert.match(css, /\.apollo-as-tool-args \{[\s\S]*?text-overflow: ellipsis/);
});
