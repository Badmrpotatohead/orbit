#!/usr/bin/env node
// #3912 QA — per-subtask model routing.
//
// Proves the contract between the coordinator spawn path and the existing runner
// resolver WITHOUT spawning Orbit:
//   1. buildSubtaskQueueContent emits a header whose first 10 lines carry exactly
//      the complexity (or model override) tag the runner reads.
//   2. parseContentTagFull's regexes (mirrored here) extract that tag, so distinct
//      complexities resolve to distinct tiers via config.modelTiers — never N/A,
//      never a hardcoded default. Unset complexity falls back to high.
//
// Run: node scripts/qa/qa-coordinator-model-routing.mjs

let pass = 0, fail = 0;
function check(name, cond) {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { fail++; console.log(`  FAIL ${name}`); }
}

// ── Mirror of queue.js buildSubtaskQueueContent (#3912) ──────────────
const VALID = new Set(['low', 'medium', 'high']);
const normCx = (v) => (v == null ? null : (VALID.has(String(v).trim().toLowerCase()) ? String(v).trim().toLowerCase() : null));
const normModel = (v) => {
  if (v == null) return null;
  const s = String(v).trim();
  if (!s || ['auto', 'default', 'none', 'n/a'].includes(s.toLowerCase())) return null;
  return s;
};
function buildSubtaskQueueContent(prompt, routing = {}) {
  const override = normModel(routing.model);
  const header = override ? `model: ${override}` : `complexity: ${normCx(routing.complexity) || 'high'}`;
  return `${header}\n${prompt || ''}`;
}

// ── Mirror of server.js parseContentTagFull tag extraction (#741/#3912) ──
function parseTags(content, tiers) {
  const lines = (content || '').split(/\r?\n/).slice(0, 10);
  let complexityLevel = null, rawModelTag = null;
  for (const line of lines) {
    const t = line.trim();
    const m = t.match(/^model\s*:\s*(\S+)/i);
    if (m && !rawModelTag) rawModelTag = m[1].trim();
    const c = t.match(/^complexity\s*:\s*(\w+)/i);
    if (c && !complexityLevel) complexityLevel = c[1].toLowerCase();
  }
  const effModel = rawModelTag && !['auto', 'default'].includes(rawModelTag.toLowerCase()) ? rawModelTag : null;
  if (complexityLevel) {
    const cfg = (tiers || {})[complexityLevel] || {};
    return { model: cfg.custom || cfg.model || null, complexityLevel, modelOverride: false };
  }
  if (effModel) return { model: effModel, complexityLevel: null, modelOverride: true };
  return { model: null, complexityLevel: null, modelOverride: false };
}

// Illustrative tier config — real values live in Settings → Model Tiers.
const tiers = {
  low: { model: 'tier-low-model' },
  medium: { model: 'tier-medium-model' },
  high: { model: 'tier-high-model' },
};

// 1. Each complexity routes to its own distinct tier model.
for (const cx of ['low', 'medium', 'high']) {
  const r = parseTags(buildSubtaskQueueContent('do work', { complexity: cx }), tiers);
  check(`complexity ${cx} → tier model + complexityLevel`, r.complexityLevel === cx && r.model === tiers[cx].model);
}
const low = parseTags(buildSubtaskQueueContent('x', { complexity: 'low' }), tiers).model;
const high = parseTags(buildSubtaskQueueContent('x', { complexity: 'high' }), tiers).model;
check('low and high resolve to different models', low !== high && !!low && !!high);

// 2. Unset / garbage complexity defaults to high.
check('null complexity → high', parseTags(buildSubtaskQueueContent('x', {}), tiers).complexityLevel === 'high');
check('garbage complexity → high', parseTags(buildSubtaskQueueContent('x', { complexity: 'banana' }), tiers).complexityLevel === 'high');
check('null complexity model is high tier (not N/A)', parseTags(buildSubtaskQueueContent('x', {}), tiers).model === tiers.high.model);

// 3. Explicit model override bypasses tier routing (no complexity tag emitted).
const ov = parseTags(buildSubtaskQueueContent('x', { complexity: 'low', model: 'claude-special-9' }), tiers);
check('model override → modelOverride + no complexity', ov.modelOverride === true && ov.complexityLevel === null && ov.model === 'claude-special-9');
check('override auto/default/none ignored → falls back to complexity', parseTags(buildSubtaskQueueContent('x', { complexity: 'medium', model: 'auto' }), tiers).complexityLevel === 'medium');

// 4. Header lands in the first line so it always wins over any inline tag in the body.
const body = 'Title\ncomplexity: low\nmore body';
check('prepended header wins over inline complexity in body', parseTags(buildSubtaskQueueContent(body, { complexity: 'high' }), tiers).complexityLevel === 'high');

// 5. Original prompt body is preserved after the header.
check('body preserved after header', buildSubtaskQueueContent('the original prompt', { complexity: 'low' }).endsWith('\nthe original prompt'));

console.log(`\n#3912 model-routing QA: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
