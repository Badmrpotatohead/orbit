import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

const pipelineSrc = readFileSync(path.join(projectRoot, 'src/modules/pipeline.js'), 'utf-8');
const pipelineStoreSrc = readFileSync(path.join(projectRoot, 'src/modules/pipeline-store.js'), 'utf-8');
const themeTokensSrc = readFileSync(path.join(projectRoot, 'src/theme-tokens.css'), 'utf-8');
const mobilePipelineSrc = readFileSync(path.join(projectRoot, 'src/modules/mobile-pipeline.js'), 'utf-8');
const mobileProjectsSrc = readFileSync(path.join(projectRoot, 'src/modules/mobile-projects.js'), 'utf-8');
const mobilePipelineDetailSrc = readFileSync(path.join(projectRoot, 'src/modules/mobile-pipeline-detail.js'), 'utf-8');
const dashboardHtmlSrc = readFileSync(path.join(projectRoot, 'src/dashboard.html'), 'utf-8');
const dashboardCssSrc = readFileSync(path.join(projectRoot, 'src/dashboard.css'), 'utf-8');

test('active review row renders IN REVIEW', () => {
  // #7296 (1b1efb3a3) moved every per-surface display decision into one authority:
  // the card renders whatever badge.label the store derives, and the badge element
  // is uppercased in CSS. The provenance guarantee is unchanged — a pending_review
  // row still reads IN REVIEW on every surface.
  assert.match(pipelineSrc, /const statusLabel = _presentation\.badge\.label;/, 'pipeline.js should render the badge label from the shared presentation authority');
  assert.match(pipelineStoreSrc, /status === 'pending_review' \? 'In review' : 'Launchpad',/, "pipeline-store.js approval section should label pending_review as 'In review'");
  assert.match(dashboardCssSrc, /\.rp-pipeline-badge \{[\s\S]*?text-transform: uppercase;/, 'the pipeline badge should uppercase its label, so "In review" renders as IN REVIEW');

  // Check mobile-pipeline.js renders the shared label instead of its own map
  assert.match(mobilePipelineSrc, /var label = _esc\(g\.OrbitPipelineStore\.derivePresentation\(item\)\.badge\.label\);/, 'mobile-pipeline.js should render the shared badge label');

  // Check mobile-projects.js status mapping
  assert.ok(mobileProjectsSrc.includes("review: 'IN REVIEW'"), 'mobile-projects.js labels mapping should have review: IN REVIEW');

  // Check mobile-pipeline-detail.js StatusPill mapping
  assert.ok(mobilePipelineDetailSrc.includes("review:    { c: C.purple, bg: C.purpleDim, ln: 'rgba(124,74,142,0.30)', label: 'IN REVIEW'"), 'mobile-pipeline-detail.js StatusPill mapping should have label: IN REVIEW');

  // Check dashboard.html status label mapping
  assert.ok(dashboardHtmlSrc.includes("if (s === 'pending_review') return { label: 'IN REVIEW'"), 'dashboard.html status label mapping should return IN REVIEW');
});

test('non-active review-required row does not falsely claim IN REVIEW', () => {
  // High risk review required row should still render 'REVIEW FIRST' or 'REVIEW FIRST'
  assert.ok(pipelineSrc.includes("REVIEW FIRST"), 'pipeline.js should still contain REVIEW FIRST badge for high risk required reviews');
  assert.ok(pipelineSrc.includes("? `<span style=\"background:rgb(from var(--rp-state-failed) r g b / 0.10);color:var(--rp-state-failed);font-size:9px;font-weight:700;letter-spacing:0.4px;padding:1px 6px;border-radius:3px;display:inline-flex;align-items:center;gap:3px;flex-shrink:0\"><span class=\"material-symbols-outlined\" style=\"font-size:9px;font-variation-settings:\'FILL\' 1\">warning</span>REVIEW FIRST</span>`"), 'pipeline.js basic risk pill should be REVIEW FIRST');
});

test('reviewed/no-issue row still renders its completion state correctly', () => {
  assert.ok(pipelineSrc.includes("✓ Apollo Review — Review complete — no revisions needed"), 'READY reviews without patches should retain the no-revisions-needed presentation');
});

test('reviewed/no-issue row renders fallback attribution as a visible secondary line', () => {
  const readyBranch = pipelineSrc.match(/if \(item\.reviewVerdict === 'READY' && !\(\(_rpParseFusedReview\(item\.reviewText\)\?\.patches \|\| \[\]\)\.length\)\) \{([\s\S]*?)\} else if \(item\.reviewVerdict === 'REVIEW_UNAVAILABLE'\)/);
  assert.ok(readyBranch, 'READY review branch should be present');
  assert.ok(
    readyBranch[1].includes('const _fusedReadyReview = _rpParseFusedReview(item.reviewText);'),
    'READY branch should parse fused review JSON from stored queue-row reviewText',
  );
  assert.ok(
    readyBranch[1].includes("_rpReviewAttributionTagHtml(_fusedReadyReview?.reviewAttribution, 'reviewed')"),
    'READY branch should render the normalized review attribution tag',
  );
  assert.ok(
    readyBranch[1].includes('Apollo Review — Review complete — no revisions needed') && readyBranch[1].includes('font-size:10px'),
    'READY branch should include the attribution as visible secondary line markup, not only title text',
  );
});

test('READY reviews with OPTIONAL patches use the existing fused apply renderer', () => {
  assert.match(
    pipelineSrc,
    /item\.reviewVerdict === 'NEEDS_FIX' \|\| item\.reviewVerdict === 'NEEDS_CLARIFICATION' \|\| item\.reviewVerdict === 'HIGH_RISK' \|\| item\.reviewVerdict === 'READY'/,
    'READY reviews should enter the established fused-review renderer when they have patch data',
  );
  assert.match(
    pipelineSrc, /const _isReadyOptional = item\.reviewVerdict === 'READY';/,
    'READY-with-patches should retain a distinct non-warning visual state',
  );
});

test('READY reviews without findings or patches remain non-actionable', () => {
  const readyBranch = pipelineSrc.match(/if \(item\.reviewVerdict === 'READY' && !\(\(_rpParseFusedReview\(item\.reviewText\)\?\.patches \|\| \[\]\)\.length\)\) \{([\s\S]*?)\} else if \(item\.reviewVerdict === 'REVIEW_UNAVAILABLE'\)/);
  assert.ok(readyBranch, 'READY no-patch branch should remain separate from the apply renderer');
  assert.ok(readyBranch[1].includes('Review complete — no revisions needed'), 'READY no-patch branch should preserve the no-revisions-needed copy');
  assert.ok(!readyBranch[1].includes('data-rp-apply-id'), 'READY reviews without patches must not render apply controls');
});

test('review cards render explicit attribution and no-review fallback labels', () => {
  assert.ok(pipelineSrc.includes('function _rpReviewAttributionTagHtml(reviewAttribution, state)'), 'pipeline.js should centralize review attribution label rendering');
  assert.ok(pipelineSrc.includes("return _cfgModel ? ('Reviewed by ' + _cfgModel) : 'Reviewed'"), 'reviewed cards should derive the configured provider instead of hard-coding one');
  assert.ok(pipelineSrc.includes('return raw;'), 'fallback reviews should preserve the server-provided attribution');
  assert.ok(pipelineSrc.includes("return 'No review'"), 'missing review state should render a neutral no-review label');
  assert.ok(pipelineSrc.includes("return 'Review attribution unknown'"), 'unavailable or unparsable review state should not render a blank attribution line');
});

test('failed pipeline cards render a stronger red treatment', () => {
  assert.ok(pipelineSrc.includes("_isFailedTerminal ? 'background:color-mix(in srgb, var(--rp-state-failed) 18%, transparent);'"), 'pipeline.js should tint failed cards from the shared failed-state token');
  assert.ok(pipelineSrc.includes("_isFailedTerminal ? 'var(--rp-state-failed)'"), 'pipeline.js should use the shared failed-state border color');
  // #7296 replaced the inline history-badge palette ({ label: 'FAILED', bg … }) and the
  // per-density failed icon markup with the store's outcome badge plus one card rule.
  // The treatment is still driven by the shared failed-state token; it is just owned by
  // the two authorities that replaced the call-site markup.
  assert.match(pipelineStoreSrc, /failed: \{ kind: 'failed', label: 'Failed', className: 'rp-badge-failed' \}/, 'pipeline-store.js should derive the failed badge from the shared failed-state token');
  assert.match(dashboardCssSrc, /\.rp-pipeline-card\.rp-failed \{[\s\S]*?var\(--rp-state-failed\)[\s\S]*?\}/, 'the failed card rule should keep its stronger red treatment');
  assert.ok(pipelineSrc.includes("color:var(--rp-state-failed);font-weight:800"), 'pipeline.js should emphasize failed detail copy with the shared failed-state token');
});

test('partial verdict cards use their own amber state token', () => {
  // #7108 (c2c476094) moved the literal amber out of pipeline.js: the palette entry
  // now resolves the theme token, and the card rules read that token. The guarantee —
  // partial owns an amber token distinct from the failed red — is unchanged.
  assert.match(themeTokensSrc, /--semantic-rp-state-partial: #A16207;/, 'theme tokens should define the light partial amber');
  assert.match(themeTokensSrc, /--semantic-rp-state-partial-2: #EAB308;/, 'theme tokens should define a brighter dark partial amber');
  assert.match(pipelineSrc, /partial: \(globalThis\.orbitThemeColor\?\.\('--theme-longtail-52973211fe'\) \?\? 'var\(--theme-longtail-52973211fe\)'\),/, 'the shared pipeline palette should resolve the partial entry from the theme token');
  assert.ok(pipelineSrc.includes("partial: 'partial'"), 'the shared state mapping should install --rp-state-partial');
  assert.ok(pipelineSrc.includes("_isPartialTerminal ? 'background:color-mix(in srgb, var(--rp-state-partial) 6%, transparent);'"), 'partial cards should use the partial token for their wash');
  assert.ok(pipelineSrc.includes("_isPartialTerminal ? 'var(--rp-state-partial)'"), 'partial cards should use the partial token for their border');
  assert.match(pipelineStoreSrc, /partial: \{ kind: 'review', label: 'Partial implementation', className: 'rp-badge-partial' \}/, 'the PARTIAL outcome badge should use the shared partial palette and the delivery-completeness label');
  assert.match(dashboardCssSrc, /:root \{ --rp-state-partial: var\(--semantic-rp-state-partial\); \}/, 'light theme should expose the partial token');
  assert.match(dashboardCssSrc, /\.dark \{ --rp-state-partial: var\(--semantic-rp-state-partial-2\) !important; \}/, 'dark theme should expose a brighter partial token');
  assert.match(dashboardCssSrc, /\.rp-pipeline-card\.rp-partial \{[\s\S]*?var\(--rp-state-partial\)[\s\S]*?\}/, 'partial card CSS should use its amber token');
  assert.doesNotMatch(dashboardCssSrc, /\.rp-pipeline-card\.rp-failed\s*,\s*\.rp-pipeline-card\.rp-partial/, 'partial and failed cards must not share the red CSS rule');
  assert.ok(dashboardHtmlSrc.includes("if (normalized === 'partial') return 'var(--rp-state-partial)';"), 'dependency-chain partial markers should use the shared partial state token');
  assert.doesNotMatch(dashboardHtmlSrc, /\['failed', 'cancelled', 'canceled', 'superseded', 'partial'\][^\n]*#B3261E/, 'dependency-chain partial markers must not share the failed red mapping');
});
