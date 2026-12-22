// #4029 — verify DeepSeek proxy timeout → flash-lite fallback for BOTH
// apollo_review and integrity_triage, plus honest error classification.
// Run: node scripts/test-deepseek-fallback-4029.mjs
import { __sivantsDispatcherTest } from '../src/server.js';

const {
  classifyDeepseekProxyFetchError,
  getDeepseekProxySignal,
  DeepseekUnavailableError,
  DEEPSEEK_PROXY_TIMEOUT_MS,
  callSivantsWithDeps,
} = __sivantsDispatcherTest;

let failures = 0;
const ok = (name, cond) => { console.log(`${cond ? 'PASS' : 'FAIL'} — ${name}`); if (!cond) failures++; };

// 1. Honest error classification: timeout vs unreachable, never "offline".
const timeoutErr = Object.assign(new Error('aborted'), { name: 'TimeoutError' });
const classedTimeout = classifyDeepseekProxyFetchError(timeoutErr);
ok('timeout classified as deepseek_timeout', classedTimeout.code === 'deepseek_timeout');
ok('timeout message is honest (provider not responding)',
  /timed out/i.test(classedTimeout.message) && !/Orbit server.*offline/i.test(classedTimeout.message));

const netErr = Object.assign(new Error('fetch failed'), { name: 'TypeError' });
const classedNet = classifyDeepseekProxyFetchError(netErr);
ok('network error classified as deepseek_unreachable', classedNet.code === 'deepseek_unreachable');
ok('network message never claims Orbit offline', !/Orbit server.*offline/i.test(classedNet.message));

// 2. Independent timeout signal exists and is shorter than the upstream 30s.
ok('proxy timeout is 20s and < upstream 30s', DEEPSEEK_PROXY_TIMEOUT_MS === 20_000 && DEEPSEEK_PROXY_TIMEOUT_MS < 30_000);
const sig = getDeepseekProxySignal(undefined);
ok('proxy signal exists with no caller signal', sig && typeof sig.aborted === 'boolean');

// 3+4. Fallback to flash-lite for BOTH review and reconcile when DeepSeek times out.
const deps = {
  loadConfigFn: () => ({
    settings: { sivantsDeepseekDispatcherEnabled: true },
    sivants_models: {},
    orbit_ai: { high_tier_model: 'deepseek-v4-pro', low_tier_model: 'gemini-3.1-flash-lite' },
  }),
  deepseekEnabledFn: () => true,
  resolveProviderFn: (m) => (m === 'deepseek-v4-pro' ? 'deepseek' : 'google'),
  // Simulate the DeepSeek proxy timing out independently.
  callDeepseekApiFn: async () => {
    throw new DeepseekUnavailableError('DeepSeek upstream timed out (provider not responding)', { code: 'deepseek_timeout' });
  },
  // Stand in for the Gemini fallback dispatch.
  callGeminiApiFn: async (model) => ({
    candidates: [{ content: { role: 'model', parts: [{ text: `ok from ${model}` }] } }],
    usageMetadata: {},
  }),
  recordApiUsageFn: () => {},
  logFn: () => {},
  pricing: { 'deepseek-v4-pro': { input: 1, output: 1 }, 'gemini-3.1-flash-lite': { input: 1, output: 1 } },
  defaultModel: 'gemini-3.1-flash-lite',
};

for (const callType of ['apollo_review', 'integrity_triage']) {
  const res = await callSivantsWithDeps(callType, {
    contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
    generationConfig: { maxOutputTokens: 256 },
  }, { callType, deepseekFallbackModel: 'gemini-3.1-flash-lite' }, deps);
  const fb = res?._sivantsFallback;
  ok(`${callType}: fell back from deepseek`, fb?.fromProvider === 'deepseek');
  ok(`${callType}: fallback model is flash-lite`, fb?.model === 'gemini-3.1-flash-lite');
  ok(`${callType}: produced usable text`, !!res?.candidates?.[0]?.content?.parts?.[0]?.text);
}

// 5. Normal DeepSeek call (no timeout) is unaffected — no fallback marker.
const happyDeps = {
  ...deps,
  callDeepseekApiFn: async () => ({ choices: [{ message: { content: 'normal deepseek reply' } }], usage: {} }),
};
const happy = await callSivantsWithDeps('apollo_review', {
  contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
  generationConfig: { maxOutputTokens: 256 },
}, { callType: 'apollo_review', deepseekFallbackModel: 'gemini-3.1-flash-lite' }, happyDeps);
ok('normal deepseek call has no fallback marker', !happy?._sivantsFallback);
ok('normal deepseek call returns deepseek provider', happy?._sivantsProvider === 'deepseek');

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
