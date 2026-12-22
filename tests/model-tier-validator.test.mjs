import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  applyUnsafeModelTierSelfHeal,
  resolveValidatedTierModel,
} from '../src/config.js';
import { buildCompletionReportDiagnostic } from '../src/routes/queue.js';

test('curated tier model is allowed unchanged', () => {
  const config = { modelTiers: { high: { provider: 'anthropic', model: 'claude-opus-4-8' } }, settings: { modelState: {} } };
  const result = resolveValidatedTierModel(config, 'high');
  assert.equal(result.allowed, true);
  assert.equal(result.substituted, false);
  assert.equal(result.model, 'claude-opus-4-8');
});

test('unknown unconfirmed tier model uses a curated fallback and warns', () => {
  const config = {
    modelTiers: { low: { provider: 'openai', model: 'codex-auto-review', fallbackModel: 'gemini-3.8-flash' } },
    settings: { modelState: {} },
  };
  const result = resolveValidatedTierModel(config, 'low');
  assert.equal(result.allowed, true);
  assert.equal(result.substituted, true);
  assert.equal(result.model, 'gemini-3.8-flash');
  assert.match(result.warning, /low.*codex-auto-review.*unknown\/uncurated.*gemini-3\.8-flash/i);
});

test('explicit custom tier model is allowed', () => {
  const config = { modelTiers: { medium: { provider: 'custom', custom: 'my-private-model' } }, settings: { modelState: {} } };
  const result = resolveValidatedTierModel(config, 'medium');
  assert.equal(result.allowed, true);
  assert.equal(result.reason, 'user-confirmed-custom');
  assert.equal(result.model, 'my-private-model');
});

test('unknown tier with no validated substitute is blocked', () => {
  const config = { modelTiers: { experimental: { provider: 'openai', model: 'bogus', fallbackModel: 'also-bogus' } }, settings: { modelState: {} } };
  const result = resolveValidatedTierModel(config, 'experimental');
  assert.equal(result.allowed, false);
  assert.match(result.warning, /experimental.*bogus.*no safe substitute/i);
});

test('boot self-heal disables codex-auto-review and repairs only the invalid tier', () => {
  const config = {
    modelTiers: {
      low: { provider: 'openai', model: 'codex-auto-review', fallbackModel: 'gemini-3.8-flash' },
      high: { provider: 'anthropic', model: 'claude-opus-4-8' },
    },
    settings: {
      modelState: {
        openai: [
          { id: 'codex-auto-review', provider: 'openai', category: 'chat', enabled: null, curated: false, deprecated: false },
          { id: 'gpt-6-luna', provider: 'openai', category: 'chat', enabled: true, curated: true, deprecated: false },
        ],
      },
    },
  };
  const result = applyUnsafeModelTierSelfHeal(config);
  assert.equal(result.changed, true);
  assert.equal(config.modelTiers.low.model, 'gpt-6-luna');
  assert.equal(config.modelTiers.low.provider, 'openai');
  assert.equal(config.modelTiers.high.model, 'claude-opus-4-8');
  assert.deepEqual(
    config.settings.modelState.openai[0],
    { ...config.settings.modelState.openai[0], enabled: false, curated: false, deprecated: true },
  );
  assert.match(result.warnings.join('\n'), /boot self-heal low: codex-auto-review -> gpt-6-luna/);
});

test('missing report on a committed run produces a model-specific diagnostic', () => {
  const diagnostic = buildCompletionReportDiagnostic({
    item: { status: 'completed', model: 'codex-auto-review' },
    row: {
      status: 'completed',
      expected_outcome: 'commit',
      commit_verified_hash: 'abc123',
      report_status: null,
      report_summary: '',
      model: 'codex-auto-review',
      metadata: { modelValidationWarning: 'unsafe', unvalidatedTierModel: 'codex-auto-review' },
    },
  });
  assert.match(diagnostic, /Completion report not captured — model=codex-auto-review \(unknown\/uncurated tier model\)/);
});

test('runner validates immediately before launch and persists a visible warning', () => {
  const source = readFileSync(new URL('../src/spawn/spawn-claude-code.js', import.meta.url), 'utf8');
  assert.match(source, /if \(!_hasExplicitModelOverride && _rawComplexity\)/);
  assert.match(source, /const validation = resolveValidatedTierModel\(config, _rawComplexity, tierCfg\)/);
  assert.match(source, /if \(!validation\.allowed\)[\s\S]{0,800}queueUpdateStatus\(row\.id, 'failed'/);
  assert.match(source, /rowMetadata\.modelValidationWarning = validation\.warning/);
});

test('tier editor filters to curated models and never reinserts stale current ids', () => {
  const source = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');
  assert.match(source, /e\.curated === true && e\.enabled !== false && e\.deprecated !== true/);
  assert.doesNotMatch(source, /if \(curatedList\.length > 0\) filtered = curatedList/);
  assert.doesNotMatch(source, /modelLists\[p\]\.push\(currentModel\)/);
  assert.match(source, /openai: 'gpt-6-luna'/);
});
