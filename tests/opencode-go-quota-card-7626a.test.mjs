// Prompt #7626a — the OpenCode Go quota-drawer card, extracted from
// src/dashboard.html and run in isolation (same technique as
// tests/opencode-go-tier-7628.test.mjs's loadGoPicker). Covers: absent without
// a credential, labelled an estimate, links to the console, and a model with no
// known price shows its request count with "unknown" instead of a dollar figure.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

function extractFunction(source, name) {
  const declaration = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const match = declaration.exec(source);
  assert.ok(match, `${name} declaration not found in dashboard.html`);
  const start = match.index;
  // Skip the parameter list first (it may itself contain `{...}` destructuring),
  // then brace-match the function BODY starting after the params close.
  const parenStart = source.indexOf('(', start);
  let parenDepth = 0;
  let bodyOpenSearchFrom = -1;
  for (let i = parenStart; i < source.length; i += 1) {
    if (source[i] === '(') parenDepth += 1;
    if (source[i] === ')' && --parenDepth === 0) { bodyOpenSearchFrom = i + 1; break; }
  }
  assert.ok(bodyOpenSearchFrom >= 0, `could not find parameter list end for ${name}`);
  let depth = 0;
  for (let i = source.indexOf('{', bodyOpenSearchFrom); i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  assert.fail(`could not bound ${name}`);
}

function extractConstStatement(source, name) {
  const declaration = new RegExp(`const ${name} = \\{`);
  const match = declaration.exec(source);
  assert.ok(match, `${name} declaration not found in dashboard.html`);
  const start = match.index;
  let depth = 0;
  for (let i = source.indexOf('{', start); i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1) + ';';
  }
  assert.fail(`could not bound ${name}`);
}

function loadCardFns() {
  const ctx = vm.createContext({
    esc: (value) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    _mtProviderIconSrc: () => null,
  });
  vm.runInContext([
    extractConstStatement(dashboard, 'QD_ZONE'),
    extractConstStatement(dashboard, 'QD_ACCENT'),
    extractFunction(dashboard, '_quotaUsageZone'),
    extractFunction(dashboard, '_quotaPct'),
    extractFunction(dashboard, '_quotaIcon'),
    extractFunction(dashboard, '_quotaBarHtml'),
    // #7807 — every card head carries a hide control, so the unit under test
    // now pulls in the shared hide-button renderer too.
    extractFunction(dashboard, '_quotaHideButtonHtml'),
    extractFunction(dashboard, '_quotaProviderHead'),
    extractFunction(dashboard, '_quotaOpenCodeGoWindowRow'),
    extractFunction(dashboard, '_quotaOpenCodeGoCard'),
  ].join('\n'), ctx);
  return ctx;
}

function windows({ fiveHour, week, month }) {
  return { fiveHour, week, month };
}

test('#7626a — the card is absent (empty string) without an opencode-go credential', () => {
  const ctx = loadCardFns();
  assert.equal(ctx._quotaOpenCodeGoCard(null), '');
  assert.equal(ctx._quotaOpenCodeGoCard(undefined), '');
  assert.equal(ctx._quotaOpenCodeGoCard({ credentialed: false, status: 'not_configured', models: [] }), '');
});

test('#7626a — the card is labelled an estimate and links to the official console', () => {
  const ctx = loadCardFns();
  const html = ctx._quotaOpenCodeGoCard({
    credentialed: true,
    status: 'ok',
    consoleUrl: 'https://opencode.ai/auth',
    models: [],
  });
  assert.match(html, /Orbit['’]s estimate/, 'must be labelled an Orbit estimate, not the real quota');
  assert.match(html, /href="https:\/\/opencode\.ai\/auth"/, 'must link to the official console');
});

test('#7626a — a priced model shows its dollar estimate and limit; an unpriced model shows requests + unknown', () => {
  const ctx = loadCardFns();
  const html = ctx._quotaOpenCodeGoCard({
    credentialed: true,
    status: 'ok',
    consoleUrl: 'https://opencode.ai/auth',
    models: [
      {
        modelId: 'deepseek-v4.1-flash',
        priceKnown: true,
        monthlyLimitUsd: 60,
        windows: windows({
          fiveHour: { requests: 5, inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, estimatedCostUsd: 0.15, costUnknown: false, limitUsd: 12, headroomUsd: 11.85 },
          week: { requests: 5, inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, estimatedCostUsd: 0.15, costUnknown: false, limitUsd: 30, headroomUsd: 29.85 },
          month: { requests: 5, inputTokens: 1000, outputTokens: 100, cacheReadTokens: 0, estimatedCostUsd: 0.15, costUnknown: false, limitUsd: 60, headroomUsd: 59.85 },
        }),
      },
      {
        modelId: 'brand-new-model',
        priceKnown: false,
        monthlyLimitUsd: null,
        windows: windows({
          fiveHour: { requests: 4, inputTokens: 500, outputTokens: 20, cacheReadTokens: 0, estimatedCostUsd: null, costUnknown: true, limitUsd: null, headroomUsd: null },
          week: { requests: 4, inputTokens: 500, outputTokens: 20, cacheReadTokens: 0, estimatedCostUsd: null, costUnknown: true, limitUsd: null, headroomUsd: null },
          month: { requests: 4, inputTokens: 500, outputTokens: 20, cacheReadTokens: 0, estimatedCostUsd: null, costUnknown: true, limitUsd: null, headroomUsd: null },
        }),
      },
    ],
  });
  assert.match(html, /deepseek-v4\.1-flash/);
  assert.match(html, /\$0\.15/);
  assert.match(html, /\$12\.00/, 'the 5h limit (20% of monthly) is shown');
  assert.match(html, /brand-new-model/);
  assert.match(html, /4 req/, 'the unpriced model still shows its request count');
  assert.match(html, /unknown/i, 'the unpriced model states the dollar figure is unknown');
  assert.doesNotMatch(
    html.split('brand-new-model')[1].split('</div>').slice(0, 6).join(''),
    /\$\d/,
    'the unpriced model must not show a guessed dollar figure',
  );
});

test('#7626a — an error status still renders the card (with the error) rather than crashing', () => {
  const ctx = loadCardFns();
  const html = ctx._quotaOpenCodeGoCard({
    credentialed: true,
    status: 'error',
    error: 'opencode db locked',
    consoleUrl: 'https://opencode.ai/auth',
    models: [],
  });
  assert.match(html, /opencode db locked/);
});
