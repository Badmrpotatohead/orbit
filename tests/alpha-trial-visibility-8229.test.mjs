import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

// Orbit is free for the whole alpha; the 14-day trial only applies after alpha.
// Alpha accounts (comp_tier 'alpha') must never see trial copy, pills or offers.

const read = path => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const dashboard = read('src/dashboard.html');

function functionSource(name, next) {
  const start = dashboard.indexOf(`function ${name}(`);
  const end = dashboard.indexOf(next, start);
  assert.ok(start >= 0 && end > start, `${name} source found`);
  return dashboard.slice(start, end);
}

function trialSurfaces(account) {
  const els = {
    'titlebar-trial-pill': { style: { display: '', cssText: '' }, innerHTML: '' },
    'sidebar-trial-banner': { style: { display: '' }, innerHTML: '' },
    'bottom-trial-indicator': { style: { display: '' }, innerHTML: '' },
  };
  const context = vm.createContext({
    _sivantsAccount: account,
    document: { getElementById: id => els[id] || null },
  });
  vm.runInContext(
    functionSource('isOrbitProAccount', '\n// Orbit is free for the whole alpha.')
      + functionSource('isOrbitAlphaAccount', '\nfunction visibleOrbitTrial(')
      + functionSource('visibleOrbitTrial', '\n// ── Sidebar Trial Banner')
      + functionSource('updateSidebarTrialBanner', '\n// ── Titlebar Trial Pill')
      + functionSource('updateTrialBanner', '\n// ── Persistent bottom-bar trial indicator')
      + functionSource('updateBottomTrialIndicator', '\n// ── Apollo Grace Banner'),
    context,
  );
  context.updateSidebarTrialBanner();
  context.updateTrialBanner();
  context.updateBottomTrialIndicator();
  return { context, els };
}

const activeTrial = { active: true, expired: false, days_remaining: 9 };

test('alpha accounts see no trial pill, banner or indicator even when the server reports a trial', () => {
  for (const trial of [activeTrial, { active: false, expired: true, days_remaining: 0 }]) {
    const { context, els } = trialSurfaces({ tier: 'free', comp_tier: 'alpha', trial });
    assert.equal(context.visibleOrbitTrial(), null);
    for (const [id, el] of Object.entries(els)) {
      assert.equal(el.style.display, 'none', `${id} hidden`);
      assert.doesNotMatch(el.innerHTML, /trial/i, `${id} has no trial copy`);
    }
  }
});

test('non-alpha accounts still see their trial after alpha', () => {
  const { context, els } = trialSurfaces({ tier: 'free', comp_tier: null, trial: activeTrial });
  assert.equal(context.visibleOrbitTrial(), activeTrial);
  assert.match(els['titlebar-trial-pill'].innerHTML, /Trial: 9d left/);
  assert.match(els['sidebar-trial-banner'].innerHTML, /9d left/);
  assert.match(els['bottom-trial-indicator'].innerHTML, /TRIAL · 9d left/);
});

test('every trial read in the dashboard goes through visibleOrbitTrial', () => {
  assert.doesNotMatch(dashboard, /_sivantsAccount\?\.trial\b/);
  assert.doesNotMatch(dashboard, /\baccount\.trial\b/);
  const helper = functionSource('visibleOrbitTrial', '\n// ── Sidebar Trial Banner');
  assert.match(helper, /isOrbitAlphaAccount\(account\) \? null/);
  assert.match(dashboard, /\} else if \(isOrbitAlphaAccount\(account\)\) \{\n\s+subRow = _st2Row\('Alpha \\u2014 free while Orbit is in alpha'/);
});

test('sign-in and connector copy do not promise a trial during alpha', () => {
  assert.doesNotMatch(read('electron/setup.html'), /14-day trial/);
  const server = read('src/server.js');
  assert.doesNotMatch(server, /2-week trial/);
  assert.doesNotMatch(server, /activate(s)? your (free )?trial/);
});

test('website pricing copy says free during alpha, with no forever claim or alpha-rate lock', () => {
  for (const path of [
    'landing/src/pages/pricing.astro',
    'landing/src/pages/faq.astro',
    'landing/src/content/site.json',
    'landing/src/lib/structured-data.ts',
    'landing/public/llms.txt',
  ]) {
    const text = read(path);
    assert.doesNotMatch(text, /alpha rate|six months|6 months/i, `${path} has no alpha-rate lock`);
    assert.doesNotMatch(text, /\$0[^.]*forever|free[^.]*forever(?!\))|during alpha, forever/i, `${path} has no forever claim`);
  }
});
