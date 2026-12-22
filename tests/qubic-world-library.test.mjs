import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { JSDOM } from 'jsdom';

import { QUBIC_BUILTIN_VIBES } from '../src/qubic-theme.js';

const skeleton = readFileSync(new URL('../defaults/qubic-skeleton.html', import.meta.url), 'utf8');

test('Qubic skeleton carries the curated world library without export or preview-menu machinery', () => {
  assert.equal(QUBIC_BUILTIN_VIBES.length, 65);
  assert.doesNotMatch(skeleton, /__bundler|vibe-menu|vibe-trigger|const WORLDS\s*=/);
  assert.doesNotMatch(skeleton, new RegExp(['ta', 'vern'].join(''), 'i'));

  for (const id of QUBIC_BUILTIN_VIBES) {
    assert.match(skeleton, new RegExp(`data-vibe="${id}"`), `missing data-vibe runtime for ${id}`);
  }
});

test('tuple-driven worlds have CONFIG entries, scenes, and one of the five supported hero motions', () => {
  const configBlock = skeleton.match(/const CONFIG = Object\.freeze\(\{([\s\S]*?)\n  \}\);/)?.[1] || '';
  const configIds = new Set([...configBlock.matchAll(/(?:^\s*|,\s*)([a-z0-9]+):\[/gm)].map(match => match[1]));
  const specialScenes = new Map([
    ['cosmos', 'CosmosScene'], ['arcade', 'ArcadeScene'], ['grove', 'GroveScene'],
    ['bowling', 'BowlingScene'], ['golf', 'GolfScene'], ['ballpark', 'BallparkScene'],
    ['ocean', 'SeaScene'], ['dracula', 'DraculaScene'],
  ]);

  assert.equal(configIds.size, 57); // 56 + matrix
  for (const id of QUBIC_BUILTIN_VIBES) {
    if (configIds.has(id)) continue;
    const scene = specialScenes.get(id);
    assert.ok(scene, `missing CONFIG entry or special scene for ${id}`);
    assert.match(skeleton, new RegExp(`const ${scene} =`));
  }

  for (const motion of ['heroCross', 'heroArc', 'heroStreak', 'heroBob', 'heroRise']) {
    assert.match(skeleton, new RegExp(`@keyframes ${motion}`));
  }
});

test('QubicWorlds exposes id rendering and validated moving-hero overrides', () => {
  assert.match(skeleton, /window\.QubicWorlds = QubicWorlds/);
  assert.match(skeleton, /function render\(id, heroOverride = null\)/);
  assert.match(skeleton, /FxScenes\.show\(vibe, override\)/);
  assert.match(skeleton, /const override = normalizeHero\(heroOverride\)/);
  assert.match(skeleton, /if \(color\) h\.style\.color=color/);
  assert.match(skeleton, /data-hero-override="true"/);
});

test('all inline Qubic runtime scripts parse without syntax errors', () => {
  const scripts = [...skeleton.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(match => match[1]);
  assert.ok(scripts.length >= 3);
  scripts.forEach((source, index) => assert.doesNotThrow(
    () => new vm.Script(source, { filename: `qubic-inline-${index + 1}.js` }),
  ));
});

test('every curated world renders and a hero tuple replaces only the moving object', () => {
  const dom = new JSDOM(skeleton, { runScripts: 'outside-only', url: 'https://qubic.test/' });
  const scripts = [...skeleton.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/gi)].map(match => match[1]);
  const sceneRuntime = scripts.find(source => source.includes('const ArcadeScene'));
  assert.ok(sceneRuntime);
  dom.window.eval(sceneRuntime);

  const specialHeroSelectors = new Map([
    ['cosmos', '.comet'], ['arcade', '#arcade-ufo'], ['grove', '.owl'],
    ['bowling', '.bowl-ball'], ['golf', '.golf-ball'], ['ballpark', '.homerun-ball'],
    ['ocean', '.fish'], ['dracula', '.drac-bat'],
  ]);
  for (const id of QUBIC_BUILTIN_VIBES) {
    assert.doesNotThrow(() => dom.window.QubicWorlds.render(id));
    assert.equal(dom.window.document.documentElement.dataset.vibe, id);
    assert.ok(dom.window.document.querySelector(specialHeroSelectors.get(id) || '#fx-bg .fx-hero'), `missing default hero for ${id}`);
  }

  const override = ['🚀', 'heroStreak', 20, '#abcdef'];
  assert.equal(dom.window.QubicWorlds.render('ocean', override), true);
  const hero = dom.window.document.querySelector('#fx-bg .fx-hero');
  assert.ok(hero);
  assert.match(hero.textContent, /🚀/);
  assert.equal(hero.style.color, 'rgb(171, 205, 239)');
  assert.ok(dom.window.document.querySelector('#sea-bg .god-ray'), 'base scene was removed by hero override');
  assert.equal(dom.window.document.documentElement.dataset.heroOverride, 'true');

  assert.equal(dom.window.QubicWorlds.render('ocean', ['x', 'spin', 20]), true);
  assert.equal(dom.window.document.documentElement.dataset.heroOverride, undefined);
});
