import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { mountSwarmRoutes } from '../src/routes/swarms.js';

test('HTTP callers and MCP-style supplied receipts cannot start or extend a swarm', async () => {
  const routes = new Map(); let started = 0; let extended = 0;
  const app = { get: (path, ...handlers) => routes.set(`GET ${path}`, handlers.at(-1)), post: (path, ...handlers) => routes.set(`POST ${path}`, handlers.at(-1)) };
  mountSwarmRoutes({ app, requireLocalhost: (_req, _res, next) => next(), verifyProof: () => false,
    runtime: { service: { start: () => { started++; }, extend: () => { extended++; } } } });
  for (const action of ['start', 'extend']) {
    const response = { code: 200, status(code) { this.code = code; return this; }, json(body) { this.body = body; return this; } };
    await routes.get(`POST /api/swarms/:id/${action}`)({ params: { id: 'forged' }, headers: {}, body: { confirmationReceiptId: 'fake', digest: 'fake' } }, response);
    assert.equal(response.code, 403); assert.match(response.body.error, /native confirmation/);
  }
  assert.equal(started, 0); assert.equal(extended, 0);
});

test('Swarm panel statically renders both themes using existing Settings primitives and native owner actions', async () => {
  const source = readFileSync(new URL('../src/modules/swarm-panel.js', import.meta.url), 'utf8');
  const settings = readFileSync(new URL('../src/modules/settings.js', import.meta.url), 'utf8');
  const esc = value => String(value ?? '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  for (const theme of ['light', 'dark']) {
    const calls = [];
    const context = { console, theme, setInterval: () => {}, document: { getElementById: () => null },
      _st2Row: (title, helper, control) => `<div class="st2-row">${esc(title)} ${esc(helper)} ${control}</div>`,
      _st2RowGroup: rows => `<div class="sr-card st2-row-group">${rows.join('')}</div>`,
      _st2SectionLabel: text => `<h2>${esc(text)}</h2>`, _st2NumField: (_key, value) => `<input value="${value}">`,
      orbit: { swarm: { request: payload => { calls.push(payload); return Promise.resolve({}); } } },
      fetch: async () => ({ ok: true, json: async () => ({ swarms: [] }) }),
    }; context.window = context; vm.createContext(context); vm.runInContext(source, context);
    const api = context.OrbitSwarmPanel;
    const s = { id: '22222222-2222-4222-8222-222222222222', state: 'proposed', threadCode: '1234',
      plan: { goal: '<script>bad</script>', members: [], queueMembers: [], guardrails: { wallClockMs: 600000, totalTokens: 1000, spendUsd: 10 } },
      runtime: { members: [{ id: 'member-1', agentId: 'codex', modelId: 'model', nodeId: 'remote', project: 'fixture', role: 'review', workspaceRoot: '/fixture', state: 'failed', tokens: null, spendUsd: 0, error: 'CLI unavailable' }] },
      disclosures: [{ memberId: 'member-1', text: 'Unmetered tokens: wall-clock limit applies' }], spendDisclosure: 'Orbit-metered only', lastNotes: [{ body: 'parser ready' }], noProgressAlert: true };
    api.state.swarms = [s]; const html = api.html();
    assert.match(html, /Approve and start swarm/); assert.match(html, /remote/); assert.match(html, /CLI unavailable/);
    assert.match(html, /Unmetered/); assert.match(html, /parser ready/); assert.match(html, /No progress alert/);
    assert.doesNotMatch(html, /<script>/); assert.match(html, /st2-row-group/);
    s.state = 'running'; assert.match(api.html(), /Stop swarm/); assert.match(api.html(), /Extend limits/);
    s.state = 'stopped'; s.runtime.summary = { durationMs: 5000, notesExchanged: 3 }; assert.match(api.html(), /Swarm summary/);
    api.state.swarms = [s]; await api.action(s.id, 'stop'); assert.equal(calls[0].action, 'stop');
  }
  assert.doesNotMatch(source, /#[\da-f]{3,8}\b|rgba?\(/i);
  assert.match(settings, /var\(--color-border\)/);
  assert.match(source, /global\.orbit\.swarm\.request/);
  assert.doesNotMatch(source, /confirmationReceiptId/);
});
