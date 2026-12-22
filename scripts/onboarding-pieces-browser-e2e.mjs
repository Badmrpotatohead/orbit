#!/usr/bin/env node
// Browser-level e2e for the embedded Icon Gen EXPRESS pieces flow. Loads the REAL Image Studio
// renderer in headless Chromium, fires the same orbit:is-goto plan message Orbit sends, and
// asserts each step the user actually experiences — the layer the HTTP harness can't reach.
//
// Checks:
//   1. renderer loads in server mode (orbitGotoView + buildIconSetFromPlan defined)
//   2. express handoff: posting a plan seeds a session (skips the planner + "Build the set")
//   3. provider is gemini (Nano Banana), NOT recraft
//   4. it posts orbit:is-express-started back to the parent (the confirmation handshake)
//   5. generation actually fires (icon-start/icon-done stream)
//   6. sendWinnersToApollo in server mode targets Orbit's receive-icons (not the standalone chat)
//
// Run:  node renderer-express-e2e.mjs        (spends a few Nano-Banana credits on step 5)
//       SKIP_GEN=1 node renderer-express-e2e.mjs   (stops before generation)

import puppeteer from 'puppeteer';

// Load in EMBEDDED server mode exactly like Orbit's iframe (?orbit_embedded=1&orbit_port=4854),
// so the HTTP fallbacks (no window.studio) are active — otherwise buildIconSetFromPlan's
// persistence throws and the whole express path dies.
const IS_URL = process.env.IS_URL || 'http://127.0.0.1:4854/?orbit_embedded=1&orbit_port=4854';
const SKIP_GEN = process.env.SKIP_GEN === '1';
let pass = 0, fail = 0;
const ok  = (n, x = '') => { pass++; console.log(`  \x1b[32mPASS\x1b[0m ${n}${x ? ' — ' + x : ''}`); };
const bad = (n, x = '') => { fail++; console.log(`  \x1b[31mFAIL\x1b[0m ${n}${x ? ' — ' + x : ''}`); };

const PLAN = {
  sessionName: 'Superhero pieces',
  provider: 'gemini',
  styleApproach: 'prompt-only',
  icons: [
    { name: 'x', prompt: 'a sword game token, bold, centered, transparent background, no text' },
    { name: 'o', prompt: 'a shield game token, bold, centered, transparent background, no text' },
  ],
};

const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
try {
  const page = await browser.newPage();
  // Capture the confirmation postMessage the renderer sends to its parent.
  await page.exposeFunction('__reportParentMsg', (t) => { page.__parentMsgs = page.__parentMsgs || []; });
  const parentMsgs = [];
  page.on('console', (m) => { const t = m.text(); if (/express|is-goto|buildIconSetFromPlan|failed|error/i.test(t)) console.log('    [page]', t); });
  page.on('pageerror', (e) => console.log('    [pageerror]', e.message));

  console.log(`\n=== renderer express e2e — ${IS_URL} ===\n`);
  await page.goto(IS_URL, { waitUntil: 'networkidle2', timeout: 30000 });

  // Intercept postMessage to parent by shimming window.parent.postMessage before firing the plan.
  await page.evaluate(() => {
    window.__sentToParent = [];
    const orig = window.parent.postMessage.bind(window.parent);
    window.parent.postMessage = (msg, origin) => { try { window.__sentToParent.push(msg); } catch {} return orig(msg, origin); };
  });

  // 1. Renderer ready in server mode
  const ready = await page.evaluate(() => ({
    serverMode: !!window.IS_SERVER_MODE,
    gotoFn: typeof window.orbitGotoView === 'function',
    buildFn: typeof window.buildIconSetFromPlan === 'function',
    genFn: typeof window.startIconGeneration === 'function',
  }));
  if (ready.gotoFn && ready.buildFn && ready.genFn) ok('renderer loaded', `serverMode=${ready.serverMode}`);
  else bad('renderer loaded', JSON.stringify(ready));

  // 2+3+4. Fire the express plan exactly like Orbit's bridge does.
  await page.evaluate((plan) => {
    window.postMessage({ type: 'orbit:is-goto', view: 'icongen', flow: 'express', plan }, '*');
  }, PLAN);
  await new Promise((r) => setTimeout(r, 3500)); // let build + async renders settle

  // activeSession/igProvider are top-level `let` bindings — reachable by bare name in the page
  // global scope, but NOT as window.* properties. Reference them directly.
  const afterBuild = await page.evaluate(() => ({
    hasSession: (typeof activeSession !== 'undefined') && !!(activeSession && Array.isArray(activeSession.icons) && activeSession.icons.length),
    iconCount: (typeof activeSession !== 'undefined' && activeSession?.icons?.length) || 0,
    provider: (typeof igProvider !== 'undefined') ? igProvider : null,
    entryHidden: document.getElementById('icongen-flow-entry')?.classList.contains('hidden') || (document.getElementById('icongen-flow-entry')?.offsetParent === null),
    sentTypes: (window.__sentToParent || []).map((m) => m && m.type).filter(Boolean),
  }));
  if (afterBuild.hasSession) ok('express seeded a session', `${afterBuild.iconCount} icons, skipped planner`);
  else bad('express seeded a session', 'no activeSession — buildIconSetFromPlan did not run from the plan');
  if (afterBuild.provider === 'gemini') ok('provider is gemini (Nano Banana)', afterBuild.provider);
  else bad('provider is gemini', `got "${afterBuild.provider}" (recraft = the generic-planner default leaked in)`);
  if (afterBuild.sentTypes.includes('orbit:is-express-started')) ok('posted is-express-started confirmation');
  else bad('posted is-express-started', `parent msgs: ${JSON.stringify(afterBuild.sentTypes)}`);

  // 5. Generation actually fires
  if (SKIP_GEN) {
    console.log('  (skip) generation — SKIP_GEN=1');
  } else {
    // startIconGeneration is auto-called by the express path; wait for icon-done via the pass list.
    let done = false;
    for (let i = 0; i < 40 && !done; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      done = await page.evaluate(() => {
        const log = document.getElementById('ig-gen-log-content')?.textContent || '';
        return /COMPLETE|icon.?done|saved as/i.test(log);
      });
    }
    if (done) ok('generation fired + completed');
    else bad('generation fired', 'no completion in ~80s (check credits / provider)');
  }

  // 5c. IMAGE MODE express handoff (onboarding app icon): fill prompt, set app-icon defaults
  //     (flux-schnell / square / 2), and confirm hearting an option sends it to Orbit.
  {
    await page.evaluate(() => {
      window.__sentToParent = window.__sentToParent || [];
      window.postMessage({ type: 'orbit:is-goto', view: 'image', prompt: 'wonderland-style app icon for the game Qubic, one bold subject that fills the frame' }, '*');
    });
    await new Promise((r) => setTimeout(r, 2000));
    const s = await page.evaluate(() => ({
      filled: (document.getElementById('img-prompt')?.value || '').length > 0,
      provider: (typeof selectedProvider !== 'undefined') ? selectedProvider : null,
      aspect: (typeof imgAspect !== 'undefined') ? imgAspect : null,
      vars: (typeof selectedVariations !== 'undefined') ? selectedVariations : null,
      flag: !!window.__orbitAppIconExpress,
    }));
    if (s.filled) ok('image-express filled workshop prompt'); else bad('image-express prompt', 'empty');
    if (s.provider === 'flux-schnell' && s.aspect === '1:1' && s.vars === 2) ok('app-icon defaults set', 'flux-schnell / 1:1 / 2');
    else bad('app-icon defaults', `provider=${s.provider} aspect=${s.aspect} vars=${s.vars} (want flux-schnell/1:1/2)`);
    // Simulate hearting an option — toggleFavorite should send it as the app icon in this context.
    const sent = await page.evaluate(() => {
      const btn = document.createElement('button');
      btn.innerHTML = '<span class="material-symbols-rounded"></span>';
      btn.dataset.path = '/tmp/app-icon-pick.png';
      try { toggleFavorite('/tmp/app-icon-pick.png', btn); } catch (e) { return { err: e.message }; }
      return (window.__sentToParent || []).find((m) => m && m.type === 'orbit:is-send-app-icon') || null;
    });
    if (sent && (sent.filePath || sent.fileUri)) ok('hearting an option sends it as the app icon');
    else bad('favorite → send app icon', `no orbit:is-send-app-icon (${JSON.stringify(sent)})`);
  }

  // 6. sendWinnersToApollo server-mode routing (static check of the code path)
  const sendCheck = await page.evaluate(() => {
    const src = window.sendWinnersToApollo ? window.sendWinnersToApollo.toString() : '';
    return {
      exists: !!src,
      hasServerBranch: /IS_SERVER_MODE/.test(src) && /receive-icons|orbit:is-send/i.test(src),
    };
  });
  if (!sendCheck.exists) bad('sendWinnersToApollo present', 'missing');
  else if (sendCheck.hasServerBranch) ok('sendWinnersToApollo has an embedded/Orbit branch');
  else bad('sendWinnersToApollo embedded branch', 'no IS_SERVER_MODE → receive-icons path (runs the standalone deploy chat instead → "does nothing" embedded)');

  console.log(`\n=== ${pass} passed, ${fail} failed ===\n`);
} finally {
  await browser.close();
}
process.exit(fail ? 1 : 0);
