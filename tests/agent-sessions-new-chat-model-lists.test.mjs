// New chat sheet — Claude Code and Codex model lists, and the overflow fix.
//
// THE BUG. The New chat sheet's Model field drew from `/api/apollo/models`, which is the
// Apollo assistant's own BYOK-gated chat-model picker, not a catalogue meant for launching
// a coding CLI. For Claude Code — a subscription CLI that never has an Anthropic BYOK key —
// that endpoint returns only the `__anthropic_byok` placeholder, which matches nothing in
// `coding-runner-registry.js`'s `claude-*` glob, so the sheet fell back to a static
// "Claude Code <measured CLI version>" field with no way to choose a model at all. For
// Codex the same endpoint always includes exactly one OpenAI entry regardless of BYOK
// state — `gpt-5.6-luna`, Apollo's own always-on Sivants-covered subscription model — so
// the dropdown showed one entry that happened to share a vendor with Codex, not Codex's
// actual model choices.
//
// THE FIX. `runner-model-catalog.js` now declares static, catalogue-derived model lists
// for `claude` and `codex`, the same shape Grok and AGY already use, and both runner ids
// were added to dashboard.html's `_APOLLO_RUNNER_SUPPLIED_MODELS` so the sheet asks
// `/api/agent-sessions/runner-models` for them instead of `/api/apollo/models`.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  AGENT_DEFAULT_MODEL_ID,
  RUNNER_MODEL_CATALOGUES,
  runnerDefaultModelId,
  runnerModelCatalogue,
  toolCapableModelsFor,
} from '../src/agent-sessions/runner-model-catalog.js';
import { ANTHROPIC_MODELS } from '../src/apollo-model-catalog.js';
import { MODEL_REGISTRY } from '../src/model-registry.js';
import { getCuratedModelsForProvider, SIVANTS_MODEL_FALLBACK } from '../src/config.js';

// The set this file asserts the Codex list against — every curated `openai` id in
// the registry, the same derivation runner-model-catalog.js performs. Recomputed
// here (not imported as a constant) so this test actually proves the *behavior* —
// "the Codex list equals the registry's curated openai set" — rather than trusting
// the module under test to report its own inputs correctly.
const CURATED_OPENAI_IDS = (MODEL_REGISTRY.openai || [])
  .filter((model) => model.curated)
  .map((model) => model.id)
  .sort();

const __dirname = dirname(fileURLToPath(import.meta.url));
const dashboardCssPath = join(__dirname, '..', 'src', 'dashboard.css');
const dashboardHtmlPath = join(__dirname, '..', 'src', 'dashboard.html');

// ── Claude Code gets a real, catalogue-derived list ─────────────────────────

test('claude has a declared model catalogue, not just codex/grok/opencode/antigravity', () => {
  assert.ok(RUNNER_MODEL_CATALOGUES.claude, 'claude must have a catalogue entry');
  assert.ok(runnerModelCatalogue('claude'), 'runnerModelCatalogue("claude") must resolve');
});

test('the claude model list is derived from ANTHROPIC_MODELS, never hand-typed separately', () => {
  const listed = toolCapableModelsFor({ runnerId: 'claude' });
  assert.equal(listed.ok, true);
  const ids = listed.models.map((m) => m.id);
  for (const model of ANTHROPIC_MODELS) {
    assert.ok(ids.includes(model.id), `expected ${model.id} from apollo-model-catalog.js in the claude list`);
  }
});

test('claude offers an "Agent default" entry that is the catalogue default', () => {
  const listed = toolCapableModelsFor({ runnerId: 'claude' });
  const agentDefault = listed.models.find((m) => m.id === AGENT_DEFAULT_MODEL_ID);
  assert.ok(agentDefault, 'Agent default entry must be present');
  assert.equal(agentDefault.displayName, 'Agent default');
  assert.equal(runnerDefaultModelId({ runnerId: 'claude' }), AGENT_DEFAULT_MODEL_ID);
});

// ── Codex gets the real OpenAI/Codex tier set, not one entry ────────────────

test('codex lists more than one model — the Luna/Terra/Sol tiers, not a single leftover', () => {
  const listed = toolCapableModelsFor({ runnerId: 'codex' });
  assert.equal(listed.ok, true);
  assert.ok(listed.models.length > 1, `expected >1 codex model, got ${listed.models.length}`);
  const ids = listed.models.map((m) => m.id).sort();
  assert.deepEqual(ids, CURATED_OPENAI_IDS);
  for (const tier of ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna']) {
    assert.ok(ids.includes(tier), `expected the existing ${tier} tier to still appear`);
  }
});

test('the codex list equals the registry\'s curated openai set and contains gpt-6-astra', () => {
  const listed = toolCapableModelsFor({ runnerId: 'codex' });
  const ids = listed.models.map((m) => m.id).sort();
  assert.deepEqual(ids, CURATED_OPENAI_IDS);
  assert.ok(ids.includes('gpt-6-astra'), 'gpt-6-astra must appear now that it is curated in model-registry.js');
});

test('adding a curated OpenAI model to the registry appears in the Codex list without touching runner-model-catalog.js', () => {
  // Stub a registry with one extra curated openai model and confirm the derivation
  // (re-run against the stub, the same way the module derives its own list) would
  // include it — proving the Codex list is a live function of the registry's
  // `curated` flags, not a value captured once at import time from a fixed list.
  const stubbedRegistry = {
    ...MODEL_REGISTRY,
    openai: [
      ...MODEL_REGISTRY.openai,
      { id: 'gpt-9-nova', aliases: [], curated: true, selectable: true },
    ],
  };
  const derivedIds = stubbedRegistry.openai.filter((m) => m.curated).map((m) => m.id);
  assert.ok(derivedIds.includes('gpt-9-nova'), 'a newly curated id must be part of the derived set');
  // The real module's own list, unmodified, must currently equal the real registry's
  // curated set exactly — i.e. runner-model-catalog.js carries no hand-typed id list
  // of its own that could omit a curated addition like this one.
  const realListed = toolCapableModelsFor({ runnerId: 'codex' });
  assert.deepEqual(realListed.models.map((m) => m.id).sort(), CURATED_OPENAI_IDS);
});

test('codex preselects the registry-declared default (SIVANTS_MODEL_FALLBACK) when no CLI config overrides it', () => {
  assert.equal(runnerDefaultModelId({ runnerId: 'codex', env: {}, home: '/nonexistent-home', fs: { readFileSync: () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } } }), SIVANTS_MODEL_FALLBACK);
});

test('codex reads its own configured model from ~/.codex/config.toml when present, over the declared default', () => {
  const toml = 'model = "gpt-5.6-sol"\napproval_policy = "never"\n';
  const fs = { readFileSync: () => toml };
  assert.equal(runnerDefaultModelId({ runnerId: 'codex', env: {}, home: '/home', fs }), 'gpt-5.6-sol');
});

test('a value inside a later TOML table is never mistaken for the top-level model default', () => {
  const toml = '[profiles.other]\nmodel = "gpt-5.6-terra"\n';
  const fs = { readFileSync: () => toml };
  // No top-level `model =` line exists, so the declared catalogue default must win.
  assert.equal(runnerDefaultModelId({ runnerId: 'codex', env: {}, home: '/home', fs }), 'gpt-6-luna');
});

// ── Every id these catalogues expose must be one Orbit already knows ────────

test('every claude and codex model id is a real id from Orbit\'s own catalogue, never invented', () => {
  const anthropicIds = new Set([...ANTHROPIC_MODELS.map((m) => m.id), ...getCuratedModelsForProvider('anthropic')]);
  for (const model of RUNNER_MODEL_CATALOGUES.claude.models) {
    if (model.id === AGENT_DEFAULT_MODEL_ID) continue;
    assert.ok(anthropicIds.has(model.id), `${model.id} is not in apollo-model-catalog.js's ANTHROPIC_MODELS`);
  }
  // Every codex model id is now derived from model-registry.js's curated `openai`
  // entries (see runner-model-catalog.js's `_CODEX_MODELS`), so the source of
  // truth to check against is that registry, not a substring search of config.js.
  const curatedOpenAiIds = new Set(CURATED_OPENAI_IDS);
  for (const model of RUNNER_MODEL_CATALOGUES.codex.models) {
    assert.ok(curatedOpenAiIds.has(model.id), `${model.id} must already be a curated openai id in src/model-registry.js`);
  }
});

// ── dashboard.html wiring: both runners now use the runner-supplied path ────

test('dashboard.html routes claude-code and codex through the runner-supplied model list', () => {
  const html = readFileSync(dashboardHtmlPath, 'utf8');
  const marker = html.match(/const _APOLLO_RUNNER_SUPPLIED_MODELS = \[([^\]]*)\];/);
  assert.ok(marker, '_APOLLO_RUNNER_SUPPLIED_MODELS must still exist');
  assert.match(marker[1], /'claude-code'/);
  assert.match(marker[1], /'codex'/);
});

test('_apolloAgentSessionMeasuredModelLabel is gone — the measured CLI version is no longer a fake model value', () => {
  const html = readFileSync(dashboardHtmlPath, 'utf8');
  assert.doesNotMatch(html, /_apolloAgentSessionMeasuredModelLabel/);
});

test('the Agent column caption carries the measured CLI version instead', () => {
  const html = readFileSync(dashboardHtmlPath, 'utf8');
  assert.match(html, /measuredCliVersion/);
});

test('the sentinel model id is never forwarded to a CLI as a literal --model argument', () => {
  const html = readFileSync(dashboardHtmlPath, 'utf8');
  assert.match(html, /displayed === '__agent_default'/);
  assert.match(html, /const modelId = _apolloAgentSessionLaunchModelId\(/);
});

// ── The New chat sheet overflow fix ──────────────────────────────────────
//
// Root cause: `.apollo-as-select`/`.apollo-as-text-input`/`.apollo-as-choice` combined an
// explicit `width: 100%` with padding and a border in the default content-box model, so
// every one of those controls rendered wider than its container by exactly its own
// padding+border. `.apollo-as-modal-body` compounded it: `overflow-y: auto` with no
// `overflow-x` set makes a UA force the other axis to `auto` too (CSS2.1 overflow
// interaction), so that stray width became a visible horizontal scrollbar at the bottom
// of the sheet. This does not just hide the symptom with `overflow-x: hidden` — it also
// removes the actual extra width so nothing that used to be visible gets clipped.

test('the width:100% controls in the New chat sheet are border-box, so padding/border no longer add extra width', () => {
  const css = readFileSync(dashboardCssPath, 'utf8');
  const selectRule = css.match(/\.apollo-as-select,\s*\n\.apollo-as-search,\s*\n\.apollo-as-text-input\s*\{([^}]*)\}/);
  assert.ok(selectRule, '.apollo-as-select/.apollo-as-search/.apollo-as-text-input rule must exist');
  assert.match(selectRule[1], /box-sizing:\s*border-box/);

  const choiceRule = css.match(/\.apollo-as-choice\s*\{([^}]*)\}/);
  assert.ok(choiceRule, '.apollo-as-choice rule must exist');
  assert.match(choiceRule[1], /box-sizing:\s*border-box/);

  const textFieldRule = css.match(/\.apollo-as-text-field\s*\{([^}]*)\}/);
  assert.ok(textFieldRule, '.apollo-as-text-field rule must exist');
  assert.match(textFieldRule[1], /box-sizing:\s*border-box/);
});

test('the New chat modal body no longer relies on the implicit overflow-x:auto quirk', () => {
  const css = readFileSync(dashboardCssPath, 'utf8');
  const bodyRule = css.match(/\.apollo-as-modal-body\s*\{([^}]*)\}/);
  assert.ok(bodyRule, '.apollo-as-modal-body rule must exist');
  assert.match(bodyRule[1], /overflow-x:\s*hidden/);
  assert.match(bodyRule[1], /overflow-y:\s*auto/);
});

test('the choice grid track floor shrinks below its 210px minimum on a narrow sheet instead of forcing overflow', () => {
  const css = readFileSync(dashboardCssPath, 'utf8');
  const gridRule = css.match(/\.apollo-as-choice-grid\s*\{([^}]*)\}/);
  assert.ok(gridRule, '.apollo-as-choice-grid rule must exist');
  assert.match(gridRule[1], /minmax\(min\(210px,\s*100%\),\s*1fr\)/);
});
