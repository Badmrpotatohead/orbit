import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const dashboard = await readFile(new URL('../src/dashboard.html', import.meta.url), 'utf8');
const start = dashboard.indexOf('var OrbitTours = (function () {');
const end = dashboard.indexOf('window.OrbitTours = OrbitTours;', start) + 'window.OrbitTours = OrbitTours;'.length;
const tourSource = dashboard.slice(start, end);

test('OrbitTours makes the covered surface inert, traps focus, and restores it', () => {
  const dom = new JSDOM('<!doctype html><body><textarea id="apollo-input"></textarea><div id="apollo-conversation"></div></body>', {
    runScripts: 'outside-only',
    url: 'https://orbit.test/',
  });
  const { window } = dom;
  const input = window.document.getElementById('apollo-input');
  input.focus();
  window._orbitOnboardingActive = true;
  window.state = { settings: { onboardingPath: 'guided' }, onboarding: { pathChosen: 'guided' } };
  window.requestAnimationFrame = (callback) => callback();
  window.eval(tourSource);

  assert.equal(window.OrbitTours.start('apolloIntro'), true);
  const root = window.document.getElementById('orbit-tour-root');
  const bubble = root.querySelector('.orbit-tour-bubble');
  const close = bubble.querySelector('.orbit-tour-close');
  assert.equal(bubble.getAttribute('role'), 'dialog');
  assert.equal(bubble.getAttribute('aria-modal'), 'true');
  assert.equal(input.inert, true);
  assert.equal(input.getAttribute('aria-hidden'), 'true');
  assert.equal(window.document.activeElement, close);

  input.focus();
  const blockedKey = new window.KeyboardEvent('keydown', { key: 'x', bubbles: true, cancelable: true });
  window.dispatchEvent(blockedKey);
  assert.equal(blockedKey.defaultPrevented, true);
  assert.equal(window.document.activeElement, close);

  const controls = Array.from(bubble.querySelectorAll('button'));
  controls.at(-1).focus();
  const tab = new window.KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
  window.dispatchEvent(tab);
  assert.equal(tab.defaultPrevented, true);
  assert.equal(window.document.activeElement, controls[0]);

  const shiftTab = new window.KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true, cancelable: true });
  window.dispatchEvent(shiftTab);
  assert.equal(shiftTab.defaultPrevented, true);
  assert.equal(window.document.activeElement, controls.at(-1));

  window.OrbitTours._finish();
  assert.equal(window.document.getElementById('orbit-tour-root'), null);
  assert.equal(input.inert, false);
  assert.equal(input.hasAttribute('aria-hidden'), false);
  assert.equal(window.document.activeElement, input);
});
