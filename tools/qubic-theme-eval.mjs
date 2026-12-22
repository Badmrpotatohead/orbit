#!/usr/bin/env node
// Qubic theme eval — build 12 real, playable themed Qubics to a folder, no onboarding.
//
// For each of 12 NOVEL vibe/object pairs (not the 58 world names, so flash must actually match)
// it hits the sandbox-only /api/qubic/onboarding-theme-preview endpoint, which runs the REAL
// per-user pipeline — ONE match call (DeepSeek, for the world+hero) + ONE flash-lite tweak call
// (for the tint) — then merges the result into the Qubic skeleton. Each case is independent, so
// it's exactly what one onboarding user costs (12 match + 12 flash-lite = 24 calls total, NOT a
// batched prompt). The 12 finished games are written as .html you can open and play, plus a
// one-line summary per case (matched world, hero emoji/motion, palette).
//
// One command (against a running sandbox rebuilt on this branch):
//   node tools/qubic-theme-eval.mjs
// It opens the output folder when done. Override server: ORBIT_URL=http://localhost:4853 …

import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { spawn } from '../src/managed-child-process.js';

const BASE = process.env.ORBIT_URL || 'http://localhost:4853';
// Land the games right on the Desktop so they're trivial to find and open.
const OUT = resolve(process.env.QUBIC_EVAL_OUT || join(homedir(), 'Desktop', 'qubic-eval'));

// 12 NOVEL vibes with 12 distinct hero objects — exercises match (novel phrase → world) AND the
// moving-icon (object → emoji/motion) AND the tint, all in one pass.
const CASES = [
  ['a hockey rink under the lights', 'a slap-shot puck'],
  ['a medieval siege', 'a flaming catapult boulder'],
  ['a rainy-day coffee shop', 'a steaming latte'],
  ["a mad scientist's lab", 'a bubbling green potion'],
  ['a ninja dojo at midnight', 'a spinning shuriken'],
  ['a tropical luau', 'a spinning pineapple'],
  ['a deep jungle temple', 'a golden idol'],
  ['a snowy ski resort', 'a speeding sled'],
  ['a neon night market', 'a floating paper lantern'],
  ['a pirate cove at dusk', 'a cannonball'],
  ['a haunted carnival', 'a grinning jack-o-lantern'],
  ['a desert oasis at sunset', 'a rolling coconut'],
];

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);

async function preview(vibe, object) {
  const res = await fetch(`${BASE}/api/qubic/onboarding-theme-preview`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ vibe, object }),
  });
  if (!res.ok) throw new Error(`${res.status} ${await res.text()}`);
  return res.json();
}

mkdirSync(OUT, { recursive: true });
console.log(`\nBuilding ${CASES.length} themed Qubics → ${OUT}\n(server: ${BASE}; 1 match + 1 flash-lite tint per case)\n`);

let built = 0, emptyTheme = 0, failed = 0;
for (let i = 0; i < CASES.length; i++) {
  const [vibe, object] = CASES[i];
  const n = String(i + 1).padStart(2, '0');
  try {
    const r = await preview(vibe, object);
    const [emoji, motion] = Array.isArray(r.hero) ? r.hero : [];
    const themedKeys = Object.keys(r.theme || {}).length;
    if (!themedKeys) emptyTheme++;
    if (r.html) {
      const heroIcon = emoji || '🎮';
      // Name each file by the vibe + hero icon so Finder shows what it is at a glance, and set
      // the <title> so the browser tab matches when you open it.
      const fileName = `${n} · ${vibe} ${heroIcon}.html`.replace(/[\/\\:*?"<>|]/g, '-');
      const titled = r.html.replace(/<title>[\s\S]*?<\/title>/i, `<title>${vibe} ${heroIcon}</title>`);
      writeFileSync(join(OUT, fileName), titled, 'utf8');
      built++;
    } else {
      failed++;
    }
    console.log(`${n}. "${vibe}" + "${object}"`);
    console.log(`     → world ${r.worldId} (${r.worldLabel}) | hero ${emoji || '—'} ${motion || ''} | tint ${themedKeys ? `${themedKeys} keys (${r.theme.bg || '?'})` : 'EMPTY (skeleton default)'}${r.html ? '' : `  ⚠ no html (${r.mergeError || 'merge failed'})`}`);
  } catch (err) {
    failed++;
    console.log(`${n}. "${vibe}" + "${object}"\n     ✗ ${err.message}`);
  }
}

console.log(`\n${built} built, ${emptyTheme} with empty tint, ${failed} failed. Opening ${OUT} …`);
console.log('Open each .html to play; judge the tint (does it fit the vibe?) and the hero (right emoji + motion?).');
console.log(emptyTheme ? 'Many empty tints → flash-lite is struggling; consider Sonnet for the tweak.\n' : 'Flash-lite tinted every game.\n');

// Best-effort: reveal the folder (macOS `open`, Linux `xdg-open`, Windows `explorer`).
const opener = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
try { spawn(opener, [OUT], { stdio: 'ignore', detached: true }).unref(); } catch { /* fine */ }
