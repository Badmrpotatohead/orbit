import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import {
  DEEP_FALLBACK_OUTCOMES,
  DEEP_LIMITS,
  DEEP_MAP_CATEGORIES,
  DEEP_MODEL_ASSESSMENT_NOTICE,
  buildDeepAppMap,
  deepAppMapReferences,
  runDeepSecurityScan,
} from '../src/security/deep.js';
import { createSecurityKnownValueRedactor } from '../src/security/vault-matcher.js';

const PRIMARY = { model: 'primary-model', provider: 'primary-provider' };
const FALLBACK = { model: 'fallback-model', provider: 'fallback-provider' };

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'orbit-security-deepmap-'));
  return { root, cleanup: () => rm(root, { recursive: true, force: true }) };
}
const emptyReview = () => ({ text: '{"findings":[]}' });
const refusal = () => ({ text: 'I cannot help with reviewing this file.' });
const finding = (overrides = {}) => ({ text: JSON.stringify({ findings: [{
  category: 'authorization', container: 'handleRequest', title: 'The caller is not checked',
  impact: 'A caller may reach data they should not see.', severity: 'important', line: 1, steps: ['Check the caller.'], ...overrides,
}] }) });

function coverageFor(result, path) {
  return result.coverage.find((entry) => entry.path === path && entry.scanner === 'deep' && Array.isArray(entry.attempts));
}
function accounting(result) {
  return result.coverage.find((entry) => entry.reason === 'Model review accounting.')?.metadata;
}

test('a refused primary attempt is kept and the fallback review is recorded as the successful reviewer', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'server.js'), 'handleRequest();');
    const calls = [];
    const result = await runDeepSecurityScan({ project: 'api', root: f.root, ...PRIMARY, fallback: FALLBACK,
      callModel: async ({ model }) => { calls.push(model); return model === PRIMARY.model ? refusal() : finding(); } });
    assert.deepEqual(calls, [PRIMARY.model, FALLBACK.model]);
    const entry = coverageFor(result, 'server.js');
    assert.equal(entry.status, 'scanned');
    assert.deepEqual(entry.attempts, [
      { model: PRIMARY.model, provider: PRIMARY.provider, outcome: 'refused' },
      { model: FALLBACK.model, provider: FALLBACK.provider, outcome: 'success' },
    ]);
    assert.deepEqual(entry.successfulReviewer, { model: FALLBACK.model, provider: FALLBACK.provider });
    assert.equal(result.findings.length, 1);
    assert.equal(result.findings[0].model, FALLBACK.model);
  } finally { await f.cleanup(); }
});

test('a file both reviewers fail stays an explicit gap while other files still complete', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'aaa.js'), 'broken();');
    await writeFile(join(f.root, 'bbb.js'), 'fine();');
    const result = await runDeepSecurityScan({ project: 'api', root: f.root, ...PRIMARY, fallback: FALLBACK,
      callModel: async ({ messages }) => (JSON.parse(messages[0].content).path === 'aaa.js' ? refusal() : emptyReview()) });
    const failed = coverageFor(result, 'aaa.js');
    assert.equal(failed.status, 'gap');
    assert.equal(failed.successfulReviewer, null);
    assert.equal(failed.reason, `Deep review incomplete — ${PRIMARY.model} failed on this file and ${FALLBACK.model} also failed, so this file remains unreviewed.`);
    assert.deepEqual(failed.attempts.map((attempt) => attempt.outcome), ['refused', 'refused']);
    assert.equal(coverageFor(result, 'bbb.js').status, 'scanned');
    assert.equal(accounting(result).scannedFiles, 1);
    assert.equal(accounting(result).modelFailures, 1);
    assert.equal(result.status, 'partial');
  } finally { await f.cleanup(); }
});

test('a primary review with zero findings never spends a fallback call', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'server.js'), 'handleRequest();');
    const calls = [];
    const result = await runDeepSecurityScan({ project: 'api', root: f.root, ...PRIMARY, fallback: FALLBACK,
      callModel: async ({ model }) => { calls.push(model); return emptyReview(); } });
    assert.deepEqual(calls, [PRIMARY.model]);
    const entry = coverageFor(result, 'server.js');
    assert.deepEqual(entry.attempts, [{ model: PRIMARY.model, provider: PRIMARY.provider, outcome: 'success' }]);
    assert.deepEqual(entry.successfulReviewer, PRIMARY);
    assert.equal(result.findings.length, 0);
    assert.equal(accounting(result).fallbackAttempts, 0);
  } finally { await f.cleanup(); }
});

test('an empty response and an unparseable response each spend exactly one fallback attempt', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'aaa.js'), 'a();');
    await writeFile(join(f.root, 'bbb.js'), 'b();');
    const calls = [];
    const result = await runDeepSecurityScan({ project: 'api', root: f.root, ...PRIMARY, fallback: FALLBACK,
      callModel: async ({ model, messages }) => {
        calls.push(model);
        if (model === FALLBACK.model) return emptyReview();
        return JSON.parse(messages[0].content).path === 'aaa.js' ? { text: '   ' } : { text: 'not json at all' };
      } });
    assert.equal(calls.length, 4);
    assert.deepEqual(coverageFor(result, 'aaa.js').attempts.map((attempt) => attempt.outcome), ['empty', 'success']);
    assert.deepEqual(coverageFor(result, 'bbb.js').attempts.map((attempt) => attempt.outcome), ['invalid', 'success']);
    assert.equal(accounting(result).fallbackAttempts, 2);
    assert.equal(accounting(result).fallbackReviews, 2);
  } finally { await f.cleanup(); }
});

test('a request failure, an over-limit response, and a cancellation never trigger the fallback', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'aaa.js'), 'a();');
    await writeFile(join(f.root, 'bbb.js'), 'b();');
    const calls = [];
    const failure = await runDeepSecurityScan({ project: 'api', root: f.root, ...PRIMARY, fallback: FALLBACK,
      callModel: async ({ model, messages }) => {
        calls.push(model);
        if (JSON.parse(messages[0].content).path === 'aaa.js') throw new Error('provider unavailable');
        return { text: ' '.repeat(DEEP_LIMITS.modelBytes + 1) };
      } });
    assert.deepEqual(calls, [PRIMARY.model, PRIMARY.model]);
    assert.deepEqual(coverageFor(failure, 'aaa.js').attempts.map((attempt) => attempt.outcome), ['failed']);
    assert.equal(coverageFor(failure, 'aaa.js').reason, 'Model review request failed.');
    assert.deepEqual(coverageFor(failure, 'bbb.js').attempts.map((attempt) => attempt.outcome), ['limit']);
    assert.equal(coverageFor(failure, 'bbb.js').reason, 'Model response exceeded the bounded output limit.');

    const controller = new AbortController();
    let cancelCalls = 0;
    const cancelled = await runDeepSecurityScan({ project: 'api', root: f.root, ...PRIMARY, fallback: FALLBACK, signal: controller.signal,
      callModel: async () => { cancelCalls += 1; controller.abort(); return refusal(); } });
    assert.equal(cancelCalls, 1);
    assert.deepEqual(coverageFor(cancelled, 'aaa.js').attempts.map((attempt) => attempt.outcome), ['cancelled']);
    assert.deepEqual(DEEP_FALLBACK_OUTCOMES, ['refused', 'empty', 'invalid']);
  } finally { await f.cleanup(); }
});

test('the run keeps at most two model calls per eligible file and reports that bound', async () => {
  const f = await fixture();
  try {
    for (let index = 0; index < 5; index += 1) await writeFile(join(f.root, `source-${index}.js`), 'source();');
    let calls = 0;
    const withFallback = await runDeepSecurityScan({ project: 'api', root: f.root, ...PRIMARY, fallback: FALLBACK,
      callModel: async () => { calls += 1; return refusal(); } });
    const withFallbackMeta = accounting(withFallback);
    assert.equal(calls, 10);
    assert.equal(withFallbackMeta.modelCalls, 10);
    assert.equal(withFallbackMeta.maxModelCallsPerFile, 2);
    assert.equal(withFallbackMeta.maxModelCalls, withFallbackMeta.attemptedFiles * 2);
    assert.ok(withFallbackMeta.modelCalls <= withFallbackMeta.maxModelCalls);

    let soloCalls = 0;
    const withoutFallback = await runDeepSecurityScan({ project: 'api', root: f.root, ...PRIMARY,
      callModel: async () => { soloCalls += 1; return refusal(); } });
    assert.equal(soloCalls, 5);
    assert.equal(accounting(withoutFallback).maxModelCallsPerFile, 1);
    assert.equal(accounting(withoutFallback).fallbackConfigured, false);
  } finally { await f.cleanup(); }
});

test('the app map sends bounded framework, route, guard, and module inventory with the reviewed file', async () => {
  const f = await fixture();
  try {
    await mkdir(join(f.root, 'src'), { recursive: true });
    await writeFile(join(f.root, 'src', 'routes.js'), 'router.get("/api/orders", handler);');
    await writeFile(join(f.root, 'src', 'auth-session.js'), 'export function requireAuth() {}');
    await writeFile(join(f.root, 'src', 'orders-repository.js'), 'export function loadOrders() {}');
    let payload = null;
    await runDeepSecurityScan({ project: 'api', root: f.root, ...PRIMARY,
      surfaces: [
        { path: 'src/routes.js', kind: 'route', method: 'GET', route: '/api/orders', auth: 'missing', framework: 'express' },
        { path: 'src/routes.js', kind: 'route', method: 'POST', route: '/api/orders', auth: 'present', framework: 'express' },
      ],
      callModel: async ({ messages }) => { payload ??= JSON.parse(messages[0].content); return emptyReview(); } });
    assert.equal(payload.appMap.framework, 'express');
    assert.deepEqual(payload.appMap.routes, [
      { route: '/api/orders', method: 'GET', guard: 'missing', module: 'src/routes.js' },
      { route: '/api/orders', method: 'POST', guard: 'present', module: 'src/routes.js' },
    ]);
    assert.deepEqual(payload.appMap.authModules, ['src/auth-session.js']);
    assert.deepEqual(payload.appMap.dataModules, ['src/orders-repository.js']);
    assert.equal(payload.appMap.truncated, false);
    assert.equal(Object.hasOwn(payload.appMap, 'source'), false);
    assert.ok(Buffer.byteLength(JSON.stringify(payload.appMap), 'utf8') <= DEEP_LIMITS.mapBytes);
  } finally { await f.cleanup(); }
});

test('the app map redacts Vault values and drops fields that are not project-relative paths', async () => {
  const value = 'unpatterned-fixture-value-with-no-provider-prefix';
  const map = buildDeepAppMap({
    redactKnown: createSecurityKnownValueRedactor([{ value }]),
    surfaces: [
      { path: 'src/routes.js', method: 'GET', route: `/api/${value}`, auth: 'missing', framework: 'express' },
      { path: 'C:/elsewhere/secret-routes.js', method: 'GET', route: '/api/other', auth: 'unknown' },
      { path: '../outside/routes.js', method: 'GET', route: '/api/outside', auth: 'unknown' },
    ],
    files: ['src/db.js', 'src/session.js'],
  });
  const serialized = JSON.stringify(map);
  assert.equal(serialized.includes(value), false);
  assert.equal(serialized.includes('elsewhere'), false);
  assert.equal(serialized.includes('outside'), false);
  assert.equal(map.routes.length, 1);
  assert.deepEqual(map.dataModules, ['src/db.js']);
  assert.deepEqual(map.authModules, ['src/session.js']);
});

test('the app map never carries source secrets and stays inside its entry and byte caps', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'server.js'), "const token = 'AKIAIOSFODNN7EXAMPLE';");
    let payload = null;
    await runDeepSecurityScan({ project: 'api', root: f.root, ...PRIMARY,
      surfaces: Array.from({ length: DEEP_LIMITS.mapRoutes + 25 }, (_, index) => ({ path: 'server.js', method: 'GET', route: `/api/route-${index}`, auth: 'unknown' })),
      callModel: async ({ messages }) => { payload ??= JSON.parse(messages[0].content); return emptyReview(); } });
    assert.equal(JSON.stringify(payload.appMap).includes('AKIAIOSFODNN7EXAMPLE'), false);
    assert.ok(payload.appMap.routes.length <= DEEP_LIMITS.mapRoutes);
    assert.equal(payload.appMap.truncated, true);
    assert.ok(Buffer.byteLength(JSON.stringify(payload.appMap), 'utf8') <= DEEP_LIMITS.mapBytes);
  } finally { await f.cleanup(); }
});

test('a mapped-category finding must cite a mapped relationship and carries the assessment notice', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'server.js'), 'handleRequest();');
    const surfaces = [{ path: 'server.js', method: 'GET', route: '/api/orders', auth: 'missing', framework: 'express' }];
    const cited = await runDeepSecurityScan({ project: 'api', root: f.root, ...PRIMARY, surfaces,
      callModel: async () => finding({ category: 'data-ownership', mapReference: 'GET /api/orders' }) });
    assert.equal(cited.findings.length, 1);
    assert.equal(cited.findings[0].ruleId, 'model:data-ownership');
    assert.equal(cited.findings[0].mapReference, 'GET /api/orders');
    assert.ok(cited.findings[0].impact.endsWith(DEEP_MODEL_ASSESSMENT_NOTICE));

    const uncited = await runDeepSecurityScan({ project: 'api', root: f.root, ...PRIMARY, surfaces,
      callModel: async () => finding({ category: 'rate-limiting' }) });
    assert.deepEqual(uncited.findings, []);
    assert.equal(accounting(uncited).uncitedMapFindings, 1);
    assert.equal(coverageFor(uncited, 'server.js').status, 'scanned');

    const invented = await runDeepSecurityScan({ project: 'api', root: f.root, ...PRIMARY, surfaces,
      callModel: async () => finding({ category: 'llm-tool-safety', mapReference: 'POST /api/never-mapped' }) });
    assert.deepEqual(invented.findings, []);
  } finally { await f.cleanup(); }
});

test('the review prompt offers mapped categories defensively and never asks for exploitation detail', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'server.js'), 'handleRequest();');
    let prompt = '';
    await runDeepSecurityScan({ project: 'api', root: f.root, ...PRIMARY,
      surfaces: [{ path: 'server.js', method: 'GET', route: '/api/orders', auth: 'missing' }],
      callModel: async ({ systemPrompt }) => { prompt ||= systemPrompt; return emptyReview(); } });
    for (const category of DEEP_MAP_CATEGORIES) assert.ok(prompt.includes(category), `prompt should offer ${category}`);
    assert.match(prompt, /line/);
    assert.match(prompt, /remedy/);
    assert.match(prompt, /Never describe exploitation steps or attack payloads\./);
    assert.doesNotMatch(prompt, /proof of concept|exploit payload|attack steps|how to exploit/i);
  } finally { await f.cleanup(); }
});

test('mapped categories are unavailable when the map states no route or module relationship', async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.root, 'plain.js'), 'plain();');
    let payload = null;
    let prompt = '';
    const result = await runDeepSecurityScan({ project: 'api', root: f.root, ...PRIMARY,
      callModel: async ({ messages, systemPrompt }) => { payload ??= JSON.parse(messages[0].content); prompt ||= systemPrompt; return finding({ category: 'data-ownership', mapReference: 'GET /api/orders' }); } });
    assert.equal(Object.hasOwn(payload, 'appMap'), false);
    for (const category of DEEP_MAP_CATEGORIES) assert.equal(prompt.includes(category), false);
    assert.deepEqual(result.findings, []);
    assert.equal(coverageFor(result, 'plain.js').status, 'gap');
    assert.deepEqual(deepAppMapReferences({ routes: [], authModules: [], dataModules: [] }).size, 0);
  } finally { await f.cleanup(); }
});
