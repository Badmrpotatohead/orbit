// Explicit live acceptance probe. Uses the signed-in session, never prints secrets
// or response content, and makes exactly two short provider calls when authorized.
import { randomUUID } from 'node:crypto';
import { primeMasterPasswordCache } from '../src/vault-key.js';
import { isVaultInitialized, getSecret } from '../src/vault.js';
import { buildIncludedChatProxyPayload } from '../src/apollo/included-proxy.js';
import { measureApolloPrompt } from './measure-apollo-prompt-8396.mjs';

let jwt = process.env.SIVANTS_JWT;
if (!jwt) {
  try { await primeMasterPasswordCache(); if (isVaultInitialized()) jwt = getSecret('sivants-jwt'); }
  catch { /* A locked worker must not change authentication or request a login. */ }
}
if (!jwt) {
  console.log('NOT-RUN | live second-turn cache read | no active Sivants session available to this worker');
  process.exitCode = 2;
} else {
  const scenario = process.argv.includes('--guided') ? 'guided' : process.argv.includes('--project') ? 'project' : 'global';
  const { context, dispatchSystemPrompt } = await measureApolloPrompt(scenario);
  const contents = [{ role: 'user', parts: [{ text: 'Reply only OK. Do not call tools.' }] }];
  for (const turn of [1, 2]) {
    const payload = buildIncludedChatProxyPayload('anthropic', 'claude-haiku-5-5', {
      contents, systemInstruction: { parts: [{ text: dispatchSystemPrompt }] },
      tools: [{ functionDeclarations: context.tools }], generationConfig: { maxOutputTokens: 32 },
    }, { idempotencyKey: randomUUID() });
    const response = await fetch('https://api.sivants.com/ai/llm-proxy', {
      method: 'POST', headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload), signal: AbortSignal.timeout(30000),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      console.log(JSON.stringify({ turn, status: response.status,
        errorCode: typeof data.error === 'string' && /^[a-z_]+$/.test(data.error) ? data.error : 'undisclosed',
        result: 'live probe rejected; no response body logged' }));
      process.exitCode = 1; break;
    }
    console.log(JSON.stringify({ scenario, turn, usage: data.usage,
      totalInputTokens: Number(data.usage?.inputTokens || 0) + Number(data.usage?.cacheReadInputTokens || 0) + Number(data.usage?.cacheCreationInputTokens || 0) }));
    const total = Number(data.usage?.inputTokens || 0) + Number(data.usage?.cacheReadInputTokens || 0) + Number(data.usage?.cacheCreationInputTokens || 0);
    if ((scenario === 'guided' && total > 8000) || (scenario === 'global' && total > 12000)) process.exitCode = 1;
    if (turn === 2 && !(data.usage?.cacheReadInputTokens > 0)) process.exitCode = 1;
    contents.push({ role: 'model', parts: [{ text: data.text || 'OK' }] }, { role: 'user', parts: [{ text: 'Reply only OK again. Do not call tools.' }] });
  }
}
