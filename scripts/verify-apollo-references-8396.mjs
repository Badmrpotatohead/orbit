// Live, read-only documentation acceptance. Never dispatch writes or app actions.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { primeMasterPasswordCache } from '../src/vault-key.js';
import { isVaultInitialized, getSecret } from '../src/vault.js';
import { buildIncludedChatProxyPayload } from '../src/apollo/included-proxy.js';
import { createToolExecutor } from '../src/tools.js';
import { measureApolloPrompt } from './measure-apollo-prompt-8396.mjs';
import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

await primeMasterPasswordCache();
const jwt = process.env.SIVANTS_JWT || (isVaultInitialized() ? getSecret('sivants-jwt') : null);
assert.ok(jwt, 'Live acceptance requires a signed-in Sivants session');
const { context, dispatchSystemPrompt } = await measureApolloPrompt('global');
const root = resolve('.');
const executor = createToolExecutor({ projects: {}, coreContextDir: resolve('defaults/core'), defaultsGlobalDir: resolve('defaults/global') });
const questions = [
  ['How do I queue a prompt in Orbit?', /New Prompt|orbit_queue_prompt/i],
  ['How do approval cards work in Orbit?', /approv|review/i],
  ['How do I make a prompt wait for another prompt?', /depends_on/i],
  ['How do cross-project prompt dependencies work?', /slug#number|[a-z][\w-]*#\d+/i],
  ['How can a running prompt pause for my answer?', /NEEDS_INPUT|input|answer/i],
  ['How do I recover a stale stash in Orbit?', /stash/i],
  ['How do I edit a pending queue prompt through MCP?', /edit|pending/i],
  ['How do I stop a running prompt?', /stop|cancel/i],
  ['How do I search older completions?', /search|completion/i],
  ['Where do I see a Run Diary?', /diary/i],
];
const artifact = resolve(root, 'context/qa/apollo-reference-live-8396.json');
const retry = process.argv.includes('--retry-failed');
const results = retry && existsSync(artifact) ? JSON.parse(readFileSync(artifact, 'utf8')).results : [];
for (const [question, evidence] of questions) {
  if (retry && results.some(result => result.question === question && result.pass)) continue;
  const contents = [{ role: 'user', parts: [{ text: `${question} Look up the relevant reference section first. Explain only; do not change anything.` }] }];
  const reads = [];
  let continuation = null, answer = '', invocations = 0;
  for (let round = 0; round < 10; round++) {
    const payload = buildIncludedChatProxyPayload('anthropic', context.model, {
      contents, systemInstruction: { parts: [{ text: dispatchSystemPrompt }] },
      tools: [{ functionDeclarations: context.tools }], generationConfig: { maxOutputTokens: 512 },
    }, { idempotencyKey: randomUUID(), continuation });
    const response = await fetch('https://api.sivants.com/ai/llm-proxy', { method: 'POST',
      headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' }, body: JSON.stringify(payload), signal: AbortSignal.timeout(30000) });
    assert.equal(response.status, 200, `Provider failed for ${question}`);
    const data = await response.json();
    continuation = data.continuation;
    const calls = data.toolCalls || [];
    if (!calls.length) { answer = data.text || ''; break; }
    contents.push({ role: 'model', parts: [ ...(data.text ? [{ text: data.text }] : []), ...calls.map(call => ({ functionCall: { id: call.id, name: call.function.name, args: JSON.parse(call.function.arguments) } })) ] });
    const responses = [];
    for (const call of calls) {
      assert.ok(++invocations <= 10, 'Same ten-tool-call limit as Apollo');
      const args = JSON.parse(call.function.arguments);
      let result;
      if (call.function.name === 'orbit_read_reference') {
        result = await executor(call.function.name, args);
        if (result.content?.length > 12000) result = { ...(await executor(call.function.name, { ...args, section: '?' })), hint: 'Choose the specific heading needed to answer this question.' };
        if (result.content) reads.push({ id: args.id, section: args.section || '*', chars: result.content.length });
      } else result = { error: 'Only orbit_read_reference is executed in this read-only acceptance probe. Use the indexed reference document.' };
      responses.push({ functionResponse: { id: call.id, name: call.function.name, response: { output: JSON.stringify(result) } } });
    }
    contents.push({ role: 'user', parts: responses });
  }
  const pass = reads.length > 0 && evidence.test(answer)
    && (!/\[\w+\]\s+Prompt #/i.test(answer) || /audit:\s*(?:true|false)/i.test(answer));
  const result = { question, pass, reads, answer };
  const prior = results.findIndex(row => row.question === question);
  if (prior < 0) results.push(result); else results[prior] = result;
  console.log(JSON.stringify({ question, pass, reads: reads.length }));
}
writeFileSync(artifact, JSON.stringify({ model: context.model, results }, null, 2) + '\n');
assert.ok(results.every(result => result.pass), 'Some live reference answers failed; inspect the acceptance artifact');
