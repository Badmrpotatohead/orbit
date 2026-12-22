import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const dashboard = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const modals = await readFile(new URL('../src/modules/modals.js', import.meta.url), 'utf8');
const apolloWindow = await readFile(new URL('../electron/apollo-window.js', import.meta.url), 'utf8');
const css = await readFile(new URL('../src/dashboard.css', import.meta.url), 'utf8');
const tokens = await readFile(new URL('../src/theme-tokens.css', import.meta.url), 'utf8');

const tourStart = dashboard.indexOf('var OrbitTours = (function () {');
const tourEnd = dashboard.indexOf('window.OrbitTours = OrbitTours;', tourStart) + 'window.OrbitTours = OrbitTours;'.length;
const tourSource = dashboard.slice(tourStart, tourEnd);

function tourDom(markup) {
  const dom = new JSDOM(`<!doctype html><body>${markup}</body>`, {
    runScripts: 'outside-only',
    url: 'https://orbit.test/',
  });
  const { window } = dom;
  window._orbitOnboardingActive = true;
  window.requestAnimationFrame = (callback) => callback();
  window.eval(tourSource);
  return window;
}

function setPath(window, path) {
  const payload = path
    ? { settings: { onboardingPath: path }, onboarding: { pathChosen: path } }
    : { settings: {}, onboarding: {} };
  window.eval(`var state = ${JSON.stringify(payload)};`);
}

test('run setup wizard replays a finished onboarding without changing startup', () => {
  assert.match(dashboard, /let firstLaunchReplay = false;/);
  assert.match(dashboard, /function _firstLaunchReplayRequested\(state\) \{\s*return state === true \|\| state\?\.replay === true;/);
  assert.match(dashboard, /if \(firstLaunchReplay === true\) return true;/);
  assert.match(dashboard, /if \(replay\) \{\s*firstLaunchReplay = true;/);
  assert.match(dashboard, /showFirstLaunchOverlay\(\{ firstLaunch: true, replay: true \}\)/);
  assert.match(modals, /force === true \? \{ firstLaunch: true, replay: true \} : force/);
  assert.match(dashboard, /window\.__orbitShouldShowFirstLaunchOnStartup = _firstLaunchIsConfirmed;/);
  const startup = dashboard.slice(
    dashboard.indexOf('window.__orbitShouldShowFirstLaunchOnStartup'),
    dashboard.indexOf('window.__orbitShouldShowFirstLaunchOnStartup') + 80,
  );
  assert.equal(startup.includes('firstLaunchReplay'), false);
  assert.match(dashboard, /showFirstLaunchOverlay\(Object\.assign\(\{\}, firstLaunchCandidate, \{ ready: true \}\)\)/);
});

test('settings retry pauses onboarding and continue still lifts off', () => {
  const settingsAt = dashboard.indexOf("getElementById('flo-dcg-settings-btn')?.addEventListener");
  const settingsListener = dashboard.slice(settingsAt, settingsAt + 900);
  assert.match(settingsListener, /window\._orbitOnboardingPaused = true/);
  assert.match(settingsListener, /_hideFirstLaunchOverlay\(\)/);
  assert.match(settingsListener, /showOnboardingResumeBanner\(\)/);
  assert.match(settingsListener, /openSettingsToDcgProtection/);
  assert.equal(settingsListener.includes('finishFirstLaunchLiftoff'), false);
  assert.match(dashboard, /flo-dcg-continue-btn'\)\?\.addEventListener\('click', finishFirstLaunchLiftoff\)/);
  assert.match(dashboard, /function _orbitBeginDashboardIntroAfterLiftoff\(\)/);
  assert.match(dashboard, /function resumeOnboardingFromBanner\(\)/);
  assert.match(dashboard, /Resume onboarding/);
  assert.match(dashboard, /function _orbitMaybeStartDashboardIntroTour\(opts\) \{\s*if \(window\._orbitOnboardingPaused === true\) return;/);
  assert.match(dashboard, /function _orbitContinueAfterDashboardIntroTour\(\) \{\s*if \(window\._orbitOnboardingPaused === true\) return;/);
});

test('apolloIntro waits for a guided or power path and both saves start it', () => {
  assert.match(dashboard, /return document\.getElementById\('apollo-conversation'\) != null && _orbitApolloIntroPathReady\(\)/);
  assert.match(dashboard, /deferTour: pathReady !== true/);
  assert.match(apolloWindow, /const deferTour = payload\?\.deferTour === true/);
  assert.match(apolloWindow, /if \(!deferTour\) _deliverPendingApolloTour\(\)/);
  assert.match(dashboard, /state\.settings\.onboardingPath = 'guided';[\s\S]{0,240}OrbitTours\?\.maybeStart\?\.\('apolloIntro'\)/);
  assert.match(dashboard, /state\.settings\.onboardingPath = 'power';[\s\S]{0,240}OrbitTours\?\.maybeStart\?\.\('apolloIntro'\)/);
  assert.match(dashboard, /if \(!completedOnboarding && typeof OrbitTours !== 'undefined'\) OrbitTours\.maybeStart\('apolloIntro'\)/);

  const blocked = tourDom('<div id="apollo-conversation"></div>');
  setPath(blocked, null);
  assert.equal(blocked.OrbitTours.start('apolloIntro'), false);

  const power = tourDom('<div id="apollo-conversation"></div><div id="rp-pipeline-list"></div>');
  setPath(power, 'power');
  assert.equal(power.OrbitTours.start('apolloIntro'), true);
  power.OrbitTours._finish();
  assert.equal(power.OrbitTours.start('pipeline'), false, 'power must not unlock the in-panel pipeline tour');

  const guided = tourDom('<div id="apollo-conversation"></div>');
  setPath(guided, 'guided');
  guided._orbitOnboardingPaused = true;
  assert.equal(guided.OrbitTours.start('apolloIntro'), false);
  guided._orbitOnboardingPaused = false;
  assert.equal(guided.OrbitTours.start('apolloIntro'), true);
});

test('pipeline spotlight is one step on the pipe button and click finishes it', () => {
  assert.match(dashboard, /pipelineSpotlight:\s*\{[\s\S]*?gate: function \(\) \{ return document\.getElementById\('rp-btn-pipeline'\) != null; \}/);
  assert.match(dashboard, /maybeStart\('pipelineSpotlight', \{ maxTries: 20, delayMs: 250 \}\)/);
  assert.match(dashboard, /OrbitTours\.maybeStart\('pipeline'\)/);
  const panelAt = dashboard.indexOf('first Pipeline open during guided onboarding');
  const panelOpen = dashboard.slice(panelAt, panelAt + 280);
  assert.match(panelOpen, /maybeStart\('pipeline'\)/);
  assert.equal(panelOpen.includes('pipelineSpotlight'), false);

  const window = tourDom('<button id="rp-btn-pipeline">Pipe</button>');
  setPath(window, null);
  const btn = window.document.getElementById('rp-btn-pipeline');
  btn.getBoundingClientRect = () => ({ left: 10, top: 10, right: 40, bottom: 30, width: 30, height: 20 });
  let clicks = 0;
  btn.addEventListener('click', () => { clicks += 1; });
  assert.equal(window.OrbitTours.start('pipelineSpotlight'), true);
  const root = window.document.getElementById('orbit-tour-root');
  assert.equal(root.querySelectorAll('.orbit-tour-dot').length, 0);
  const backdrop = root.querySelector('.orbit-tour-backdrop');
  const point = (x, y) => new window.MouseEvent('pointerdown', { clientX: x, clientY: y, bubbles: true, cancelable: true });
  backdrop.dispatchEvent(point(0, 0));
  assert.equal(window.document.getElementById('orbit-tour-root') == null, false);
  backdrop.dispatchEvent(point(20, 20));
  assert.equal(window.document.getElementById('orbit-tour-root'), null);
  assert.equal(clicks, 1);
});

test('tour dots jump to a step and Back is absent on step 1', () => {
  const window = tourDom('<div id="apollo-conversation"></div>');
  setPath(window, 'guided');
  assert.equal(window.OrbitTours.start('apolloIntro'), true);
  const bubble = window.document.querySelector('.orbit-tour-bubble');
  const dots = Array.from(bubble.querySelectorAll('.orbit-tour-dot'));
  assert.equal(dots.length, 3);
  assert.equal(bubble.querySelector('.orbit-tour-back'), null);
  assert.equal(dots[0].getAttribute('aria-current'), 'step');
  assert.equal(dots[0].getAttribute('aria-label'), 'Go to step 1 of 3');
  assert.equal(bubble.querySelector('.orbit-tour-dots').getAttribute('aria-label'), 'Tour steps');
  const buttons = Array.from(bubble.querySelectorAll('button'));
  assert.equal(buttons[0].classList.contains('orbit-tour-close'), true);
  assert.equal(buttons.at(-1).classList.contains('orbit-tour-next'), true);
  dots[2].click();
  const moved = window.document.querySelector('.orbit-tour-bubble');
  const movedDots = Array.from(moved.querySelectorAll('.orbit-tour-dot'));
  assert.equal(movedDots[2].getAttribute('aria-current'), 'step');
  const back = moved.querySelector('.orbit-tour-back');
  assert.equal(back?.textContent, 'Back');
  assert.equal(back.getAttribute('aria-label'), 'Back');
  back.click();
  const backed = window.document.querySelector('.orbit-tour-bubble');
  const backedDots = Array.from(backed.querySelectorAll('.orbit-tour-dot'));
  assert.equal(backedDots[1].getAttribute('aria-current'), 'step');
  assert.ok(backed.querySelector('.orbit-tour-back'));
});

test('apollo titlebar buttons use a styled tooltip instead of the native title', () => {
  const bar = dashboard.slice(dashboard.indexOf('id="apollo-titlebar-bar"'), dashboard.indexOf('<!-- Body -->'));
  assert.equal(/\stitle=/.test(bar), false);
  for (const tip of [
    'Toggle sidebar',
    'Agent Session — your coding agent, on your account',
    'Toggle artifacts panel (Ctrl+Shift+A)',
    'Minimize to taskbar',
    'Close Apollo',
  ]) {
    assert.equal(bar.includes(`data-apollo-tip="${tip}"`), true, tip);
  }
  const live = dashboard.slice(dashboard.indexOf("liveButton.textContent = 'Live'"), dashboard.indexOf('liveLauncher.append(liveButton)'));
  assert.match(live, /data-apollo-tip', 'Open Apollo Live in its own window'/);
  assert.equal(live.includes('.title'), false);
  assert.match(dashboard, /function _apolloInstallTitlebarTips\(\)/);
  assert.match(dashboard, /_apolloInstallTitlebarTips\(\);/);

  const tipCss = css.slice(css.indexOf('.apollo-titlebar-tip {'), css.indexOf('.apollo-titlebar-tip[hidden]'));
  assert.match(tipCss, /background:\s*var\(--bg\)/);
  assert.match(tipCss, /color:\s*var\(--on-surface\)/);
  assert.match(tipCss, /border:\s*1px solid var\(--outline-faint\)/);
  assert.equal(/#[0-9a-fA-F]{3,8}|\brgb\(|\brgba\(/.test(tipCss), false);
  assert.ok((tokens.match(/--parchment-border:/g) || []).length >= 2, 'parchment border is defined for light and dark');

  const fnStart = dashboard.indexOf('function _apolloInstallTitlebarTips()');
  const fnEnd = dashboard.indexOf('async function initApolloAI()', fnStart);
  const dom = new JSDOM('<!doctype html><body><div id="apollo-titlebar-bar"><button data-apollo-tip="Close Apollo" aria-label="Close">x</button></div></body>', {
    runScripts: 'outside-only',
    url: 'https://orbit.test/',
  });
  const { window } = dom;
  window.eval(`${dashboard.slice(fnStart, fnEnd)}\n_apolloInstallTitlebarTips();`);
  const button = window.document.querySelector('button');
  button.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
  const tip = window.document.querySelector('.apollo-titlebar-tip');
  assert.equal(tip.hidden, false);
  assert.equal(tip.textContent, 'Close Apollo');
  assert.equal(tip.getAttribute('role'), 'tooltip');
});
