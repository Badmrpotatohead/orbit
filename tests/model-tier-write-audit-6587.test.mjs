import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const testRoot = join(tmpdir(), `orbit-model-tier-audit-${randomUUID()}`);
mkdirSync(testRoot, { recursive: true });
process.env.ORBIT_CONFIG_DIR = testRoot;

const configModule = await import('../src/config.js');

process.on('exit', () => {
  try { rmSync(testRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
});

test('model-tier diff reports complete routing changes without field-order noise', () => {
  const before = {
    modelTiers: {
      low: { model: 'gpt-5.6-luna', provider: 'openai', harness: 'codex', fallbackModel: null },
      high: { provider: 'anthropic', model: 'claude-opus-4-8' },
    },
  };
  const reordered = {
    modelTiers: {
      high: { model: 'claude-opus-4-8', provider: 'anthropic' },
      low: { fallbackModel: null, harness: 'codex', provider: 'openai', model: 'gpt-5.6-luna' },
    },
  };
  assert.deepEqual(configModule.diffModelTierRoutes(before, reordered), []);

  const after = structuredClone(reordered);
  after.modelTiers.low = {
    provider: 'google',
    model: 'gemini-3.1-pro',
    effort: 'high',
    authMode: 'subscription',
    fallbackModel: 'gemini-3.1-flash-lite',
    harness: 'opencode',
    harnessFallback: 'gemini',
  };
  assert.deepEqual(configModule.diffModelTierRoutes(before, after), [{
    tier: 'low',
    before: { provider: 'openai', model: 'gpt-5.6-luna', fallbackModel: null, harness: 'codex' },
    after: {
      provider: 'google',
      model: 'gemini-3.1-pro',
      effort: 'high',
      authMode: 'subscription',
      fallbackModel: 'gemini-3.1-flash-lite',
      harness: 'opencode',
      harnessFallback: 'gemini',
    },
  }]);
});

test('saveConfig writes one canonical before/after audit record for each changed tier', () => {
  const initial = {
    port: 4853,
    projects: {},
    modelTiers: {
      low: { provider: 'openai', model: 'gpt-5.6-luna', effort: 'medium', fallbackModel: null, harness: 'codex' },
      medium: { provider: 'anthropic', model: 'claude-sonnet-5', effort: 'high', fallbackModel: null, harness: 'claude' },
    },
  };
  writeFileSync(join(testRoot, 'config.json'), JSON.stringify(initial, null, 2), 'utf8');

  const next = structuredClone(initial);
  next.modelTiers.low = {
    provider: 'google',
    model: 'gemini-3.1-pro',
    effort: 'high',
    fallbackModel: 'gemini-3.1-flash-lite',
    harness: 'opencode',
  };
  configModule.saveConfig(next);

  const lines = readFileSync(join(testRoot, 'orbit.log'), 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.includes('[model-tiers] CANONICAL_WRITE'));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /tier=low source=saveConfig pid=\d+/);
  assert.match(lines[0], /before=\{"provider":"openai","model":"gpt-5\.6-luna","effort":"medium","fallbackModel":null,"harness":"codex"\}/);
  assert.match(lines[0], /after=\{"provider":"google","model":"gemini-3\.1-pro","effort":"high","fallbackModel":"gemini-3\.1-flash-lite","harness":"opencode"\}/);
  assert.match(lines[0], /caller=.*saveConfig/);
});

test('mutateConfig uses the same canonical audit with mutation attribution', () => {
  writeFileSync(join(testRoot, 'orbit.log'), '', 'utf8');
  configModule.mutateConfig((config) => {
    config.modelTiers.medium.harness = 'opencode';
    config.modelTiers.medium.harnessFallback = 'claude';
  });

  const lines = readFileSync(join(testRoot, 'orbit.log'), 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.includes('[model-tiers] CANONICAL_WRITE'));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /tier=medium source=mutateConfig pid=\d+/);
  assert.match(lines[0], /before=.*"harness":"claude"/);
  assert.match(lines[0], /after=.*"harness":"opencode".*"harnessFallback":"claude"/);
});
