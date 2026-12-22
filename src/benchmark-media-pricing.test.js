// Unit tests for #7252 media forward-cost projection.
// Run: node --test src/benchmark-media-pricing.test.js

import test from 'node:test';
import assert from 'node:assert/strict';

import { projectMediaCostUSD, invalidateMediaPricingCache } from './benchmark-media-pricing.js';

test('projectMediaCostUSD: flat per-image rate', async () => {
  const priceTable = { 'openai/gpt-image-1': { usdPerUnit: 0.04 } };
  const result = await projectMediaCostUSD(
    { provider: 'openai', model: 'gpt-image-1', mediaKind: 'image' },
    { priceTable },
  );
  assert.deepEqual(result.source, 'rate_card');
  assert.equal(result.usd, 0.04);
});

test('live Image Studio pricing rows support image megapixels and video seconds', async () => {
  const priceTable = { prices: [
    { provider_key: 'flux-schnell', unit: 'megapixels', sivants_price: 0.0034 },
    { engine_key: 'veo', unit: 'seconds', sivants_price: 0.448 },
  ] };
  assert.equal((await projectMediaCostUSD({ provider: 'flux-schnell', model: 'flux-schnell', mediaKind: 'image', resolution: '1024x1024' }, { priceTable })).usd, 0.0068);
  assert.equal((await projectMediaCostUSD({ provider: 'fal', model: 'veo', mediaKind: 'video', durationSec: 4 }, { priceTable })).usd, 1.792);
});

test('projectMediaCostUSD: per-second video rate scales with durationSec', async () => {
  const priceTable = { 'fal/kling-video': { usdPerSecond: 0.5 } };
  const result = await projectMediaCostUSD(
    { provider: 'fal', model: 'kling-video', mediaKind: 'video', durationSec: 6 },
    { priceTable },
  );
  assert.equal(result.source, 'rate_card');
  assert.equal(result.usd, 3);
});

test('projectMediaCostUSD: resolution multiplier applies when the request names a known tier', async () => {
  const priceTable = {
    'fal/kling-video': { usdPerSecond: 0.5, resolutionMultiplier: { '720p': 1, '1080p': 1.5 } },
  };
  const result = await projectMediaCostUSD(
    { provider: 'fal', model: 'kling-video', mediaKind: 'video', durationSec: 4, resolution: '1080p' },
    { priceTable },
  );
  assert.equal(result.usd, 3); // 0.5 * 4 * 1.5
});

test('projectMediaCostUSD: unknown resolution tier on a card that defines tiers is unavailable, not a guess', async () => {
  const priceTable = {
    'fal/kling-video': { usdPerSecond: 0.5, resolutionMultiplier: { '720p': 1 } },
  };
  const result = await projectMediaCostUSD(
    { provider: 'fal', model: 'kling-video', mediaKind: 'video', durationSec: 4, resolution: '4k' },
    { priceTable },
  );
  assert.equal(result.usd, null);
  assert.equal(result.source, 'unavailable');
});

test('projectMediaCostUSD: missing rate card entry is unavailable, never $0', async () => {
  const result = await projectMediaCostUSD(
    { provider: 'openai', model: 'no-such-model', mediaKind: 'image' },
    { priceTable: {} },
  );
  assert.equal(result.usd, null);
  assert.equal(result.source, 'unavailable');
});

test('projectMediaCostUSD: per-second rate without durationSec is unavailable, never $0', async () => {
  const priceTable = { 'fal/kling-video': { usdPerSecond: 0.5 } };
  const result = await projectMediaCostUSD(
    { provider: 'fal', model: 'kling-video', mediaKind: 'video' },
    { priceTable },
  );
  assert.equal(result.usd, null);
  assert.equal(result.source, 'unavailable');
});

test('projectMediaCostUSD: missing provider/model is unavailable', async () => {
  const result = await projectMediaCostUSD({ mediaKind: 'image' }, { priceTable: {} });
  assert.equal(result.usd, null);
  assert.equal(result.source, 'unavailable');
});

test('projectMediaCostUSD: fetch failure is unavailable, never thrown', async () => {
  invalidateMediaPricingCache();
  const fetchImpl = async () => { throw new Error('ECONNREFUSED'); };
  const result = await projectMediaCostUSD(
    { provider: 'openai', model: 'gpt-image-1', mediaKind: 'image' },
    { fetchImpl, baseUrl: 'http://127.0.0.1:4854' },
  );
  assert.equal(result.usd, null);
  assert.equal(result.source, 'unavailable');
});

test('projectMediaCostUSD: non-OK HTTP response is unavailable, never thrown', async () => {
  invalidateMediaPricingCache();
  const fetchImpl = async () => ({ ok: false, status: 503, json: async () => ({}) });
  const result = await projectMediaCostUSD(
    { provider: 'openai', model: 'gpt-image-1', mediaKind: 'image' },
    { fetchImpl, baseUrl: 'http://127.0.0.1:4854' },
  );
  assert.equal(result.usd, null);
  assert.equal(result.source, 'unavailable');
});

test('projectMediaCostUSD: routes fal provider to the fal pricing path, others to the video pricing path', async () => {
  invalidateMediaPricingCache();
  const requestedPaths = [];
  const fetchImpl = async (url) => {
    requestedPaths.push(new URL(url).pathname);
    return { ok: true, json: async () => ({}) };
  };
  await projectMediaCostUSD({ provider: 'fal', model: 'm1', mediaKind: 'image' }, { fetchImpl, baseUrl: 'http://127.0.0.1:4854' });
  await projectMediaCostUSD({ provider: 'runway', model: 'm2', mediaKind: 'video', durationSec: 1 }, { fetchImpl, baseUrl: 'http://127.0.0.1:4854' });
  assert.deepEqual(requestedPaths, ['/api/fal/pricing', '/api/video/pricing']);
});

test('projectMediaCostUSD: caches the rate card within the TTL window (fetched once for repeated lookups)', async () => {
  invalidateMediaPricingCache();
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return { ok: true, json: async () => ({ 'openai/gpt-image-1': { usdPerUnit: 0.04 } }) };
  };
  const opts = { fetchImpl, baseUrl: 'http://127.0.0.1:4854', ttlMs: 60_000 };
  await projectMediaCostUSD({ provider: 'openai', model: 'gpt-image-1', mediaKind: 'image' }, opts);
  await projectMediaCostUSD({ provider: 'openai', model: 'gpt-image-1', mediaKind: 'image' }, opts);
  await projectMediaCostUSD({ provider: 'openai', model: 'gpt-image-1', mediaKind: 'image' }, opts);
  assert.equal(calls, 1);
});
