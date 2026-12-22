// The guided-onboarding pieces step must not narrate UI it never verified.
//
// _prefillGuidedPiecesStep used to broadcast, unconditionally and before checking
// anything:
//   { type:'apollo-onboarding-tool', tool:'orbit_open_panel',
//     args:'panel:"image-studio", view:"icongen"', result:'opened' }
// followed by an `apollo-is-goto` express plan and a 9s confirmation timer. When
// Image Studio was down (or its panel rendered an error screen so the iframe never
// mounted) the chip claimed a panel had opened, and 9s later the
// 'pieces_prefill_fallback' narration walked the user through Plan my set /
// Pick Winners / Send to Apollo on a panel that was not on screen, and told them to
// "Describe your two pieces in the box" - pieces they had already described and for
// which they had already approved a composed prompt by hitting "Use this".
//
// src/server.js is ~75k lines and boots a server on import, so the pure planner +
// copy builder are extracted verbatim from an anchored region and exercised in
// isolation (same technique as tests/image-studio-status-boot-snapshot-race.test.mjs).
// Against the pre-change server the anchor does not exist and extraction fails,
// which is itself the regression signal. The wiring that cannot be extracted (async
// gating, awaited callers, context plumbing) is asserted against the source text.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SERVER_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.js');
const BEGIN = '// [orbit-test-anchor: pieces-handoff]';
const END = '// [/orbit-test-anchor: pieces-handoff]';

const serverSource = readFileSync(SERVER_PATH, 'utf8');

function extractAnchoredModule() {
  const start = serverSource.indexOf(BEGIN);
  const end = serverSource.indexOf(END);
  assert.ok(
    start !== -1 && end > start,
    'src/server.js must expose the pieces-handoff anchored region (planGuidedPiecesHandoff + buildGuidedPiecesNarration)',
  );
  const body = serverSource.slice(start + BEGIN.length, end);
  const dir = mkdtempSync(join(tmpdir(), 'orbit-pieces-handoff-'));
  const file = join(dir, 'pieces-handoff.mjs');
  writeFileSync(file, `${body}\nexport { planGuidedPiecesHandoff, buildGuidedPiecesNarration };\n`, 'utf8');
  return import(pathToFileURL(file).href);
}

const { planGuidedPiecesHandoff, buildGuidedPiecesNarration } = await extractAnchoredModule();

const PROMPT = 'Clean 3D game icons on transparent backgrounds, no text: one neon drone, one data cube.';
const PLAN = { sessionName: 'Neon pieces', provider: 'gemini', icons: [{ name: 'x' }, { name: 'o' }] };

// ── Fix A: the gate ─────────────────────────────────────────────────────────

test('Studio not ready: nothing is reported as opened, no express plan, no pending timer', () => {
  const h = planGuidedPiecesHandoff({ studioReady: false, piecesPrompt: PROMPT, piecesPlan: PLAN });

  assert.notEqual(h.toolChip.result, 'opened', 'a panel that was never verified must not be chipped as "opened"');
  assert.equal(h.toolChip.result, 'unavailable');
  assert.equal(h.openPanel, false, 'no apollo-open-panel broadcast when Studio is unreachable');
  assert.equal(h.expressPlan, null, 'no express plan may be broadcast into a panel that cannot receive it');
  assert.equal(h.armPendingTimer, false, 'nothing could confirm, so the 9s window must not be armed');
  assert.equal(h.driveEvent, 'pieces_studio_unavailable', 'a blocked event must be driven instead');
  assert.equal(h.markPrefilled, false, 'the step must stay retryable - "Use this" has to be able to re-run it');
});

test('Studio ready: the express handoff and the confirmation window are unchanged', () => {
  const h = planGuidedPiecesHandoff({ studioReady: true, piecesPrompt: PROMPT, piecesPlan: PLAN });

  assert.equal(h.toolChip.result, 'opened');
  assert.equal(h.toolChip.tool, 'orbit_open_panel');
  assert.equal(h.toolChip.args, 'panel: "image-studio", view: "icongen"');
  assert.equal(h.openPanel, true);
  assert.deepEqual(h.expressPlan, { view: 'icongen', flow: 'express', prompt: PROMPT, plan: PLAN });
  assert.equal(h.armPendingTimer, true, 'the 9s confirmation window is correct machinery and must not regress');
  assert.equal(h.driveEvent, null);
  assert.equal(h.markPrefilled, true);
});

test('an unknown/absent readiness argument defaults to NOT ready', () => {
  assert.equal(planGuidedPiecesHandoff().toolChip.result, 'unavailable');
  assert.equal(planGuidedPiecesHandoff({}).armPendingTimer, false);
});

// ── Fix B: the narration ────────────────────────────────────────────────────

const ICON_GEN_CONTROLS = ['Plan my set', 'Pick Winners', 'Send to Apollo', 'Icon Gen'];

test('blocked state describes no Icon Gen control and claims nothing about the screen', () => {
  const text = buildGuidedPiecesNarration('studio_unavailable', { piecesPrompt: PROMPT });

  for (const control of ICON_GEN_CONTROLS) {
    assert.ok(!text.includes(control), `blocked narration must not name "${control}" - there is no panel on screen`);
  }
  assert.ok(!/took over your dashboard/i.test(text), 'must not claim Studio took over the dashboard');
  assert.ok(!/generating/i.test(text) || /nothing has started generating/i.test(text));
  assert.ok(/isn't running/i.test(text), 'must state plainly that the step is blocked');
  assert.ok(/Use this/.test(text), 'must offer the recourse that actually works (re-run the still-live card)');
});

test('no narration state ever asks the user to re-describe pieces they already described', () => {
  for (const [state, opts] of [
    ['studio_unavailable', {}],
    ['fallback', { boxState: 'unknown' }],
    ['fallback', { boxState: 'filled' }],
    ['fallback', { boxState: 'empty' }],
  ]) {
    const text = buildGuidedPiecesNarration(state, { piecesPrompt: PROMPT, ...opts });
    assert.ok(
      !text.includes('Describe your two pieces in the box'),
      `${state}/${opts.boxState || '-'} must not re-ask for the vision`,
    );
    assert.ok(!/describe your two pieces/i.test(text), `${state}/${opts.boxState || '-'} must not re-ask for the vision`);
  }
});

test('fallback with an unknown box state asserts neither filled nor empty, and hands back the prompt', () => {
  const text = buildGuidedPiecesNarration('fallback', { piecesPrompt: PROMPT, boxState: 'unknown' });

  assert.ok(text.includes(`\`\`\`\n${PROMPT}\n\`\`\``), 'the approved prompt must be pasteable verbatim in a fenced block');
  assert.ok(/never confirmed/i.test(text), 'must say the confirmation never arrived');
  assert.ok(/if the box is empty/i.test(text), 'must be conditional, not an assertion about the box');
  assert.ok(!/it should already be filled in/i.test(text), 'must not assert the box is filled when that is unknown');
  assert.ok(/Plan my set/.test(text), 'Studio is verified up here, so naming its next control is honest');
});

test('fallback with a known-filled box points at the next control and does not re-hand the prompt', () => {
  const text = buildGuidedPiecesNarration('fallback', { piecesPrompt: PROMPT, boxState: 'filled' });

  assert.ok(/should already be filled in/i.test(text));
  assert.ok(!text.includes(PROMPT), 'no need to hand back a prompt that is already in the box');
  assert.ok(/Plan my set/.test(text));
});

test('fallback with a known-empty box hands back gs.piecesPrompt verbatim', () => {
  const text = buildGuidedPiecesNarration('fallback', { piecesPrompt: PROMPT, boxState: 'empty' });
  assert.ok(text.includes(`\`\`\`\n${PROMPT}\n\`\`\``));
  assert.ok(!/should already be filled in/i.test(text));
});

test('a missing prompt degrades to pointing at the prompt already in chat, never to re-asking', () => {
  const text = buildGuidedPiecesNarration('fallback', { piecesPrompt: '', boxState: 'unknown' });
  assert.ok(!/```/.test(text), 'no empty fenced block');
  assert.ok(/prompt I showed you above/i.test(text));
  assert.ok(!/describe/i.test(text));
});

// ── Wiring that cannot be extracted ─────────────────────────────────────────


test('no unconditional result:"opened" chip survives in the pieces flow', () => {
  const offenders = (serverSource.match(/^.*apollo-onboarding-tool.*orbit_open_panel.*$/gm) || [])
    .filter(line => /result: 'opened'/.test(line));
  assert.deepEqual(offenders, [], 'orbit_open_panel chips must report a verified result, never a hardcoded "opened"');
  assert.ok(
    !serverSource.includes('Describe your two pieces in the box'),
    'the re-ask copy must be gone from the server entirely',
  );
});
