import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createApolloHarness, user, modelResponse } from './helpers/apollo-agent-harness.mjs';

test('audited chat executes a real file read then fails covered-result reinjection', async t => {
  let audited;
  try { audited = execFileSync('git', ['show', 'e6fb3e5a7e751a4b2b76df5ef8f232e648532841:src/chat.js'], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); }
  catch (error) {
    if (/invalid object name|bad object|exists on disk, but not in/.test(String(error.stderr))) { t.skip('Baseline requires the audited commit in local history.'); return; }
    throw error;
  }
  const imports = audited.replace(/(from\s+['"])(\.\.?\/[^'"]+)(['"])/g, (_match, prefix, path, suffix) => prefix + pathToFileURL(resolve('src', path)).href + suffix);
  // Only import resolution changes; the audited agentic loop runs unchanged.
  const { mountChatRoutes } = await import(`data:text/javascript;base64,${Buffer.from(imports).toString('base64')}`);
  const fixture = await createApolloHarness({ mount: mountChatRoutes, callProvider: async () => modelResponse([{ functionCall: { name: 'orbit_read_file', args: { project: 'fixture', path: 'answer.cjs' } } }]) });
  const fetch = globalThis.fetch;
  globalThis.fetch = (url, init) => fetch(String(url).endsWith('/api/apollo/tool-call') ? `${fixture.base}/api/apollo/tool-call` : url, init);
  try {
    const response = await fixture.turn([user('inspect fixture addition')]);
    assert.equal(fixture.calls.length, 1);
    assert.match(JSON.stringify(response.events.find(e => e.type === 'tool_result')), /a - b/);
    assert.equal(response.terminal.type, 'error'); assert.match(response.terminal.message, /undefined.*content|content.*undefined/);
  } finally { globalThis.fetch = fetch; await fixture.close(); }
});
