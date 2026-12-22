import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  OFFICE_CUE_COPY,
  OFFICE_CUE_PROGRESS,
  getOfficeCueCopy,
  getOfficeCueVisibility,
} from '../landing/src/lib/office-cue.js';

const officeHeroSource = readFileSync(resolve('landing/src/components/OfficeHero.astro'), 'utf8');
const homeSource = readFileSync(resolve('landing/src/pages/index.astro'), 'utf8');
const siteCopy = JSON.parse(readFileSync(resolve('landing/src/content/site.json'), 'utf8'));

test('office cue remains visible at the starting position and returns at the top', () => {
  assert.equal(getOfficeCueVisibility(0), 'visible');
  assert.equal(getOfficeCueVisibility(-0.2), 'visible');
  assert.equal(getOfficeCueVisibility(OFFICE_CUE_PROGRESS.meaningful + 0.01), 'dismissed');
  assert.equal(getOfficeCueVisibility(0.03, true), 'dismissed');
  assert.equal(getOfficeCueVisibility(OFFICE_CUE_PROGRESS.initial), 'visible');
});

test('office cue uses touch-accurate copy and never mentions a mouse wheel', () => {
  assert.equal(getOfficeCueCopy(false), OFFICE_CUE_COPY.desktop);
  assert.equal(getOfficeCueCopy(true), OFFICE_CUE_COPY.touch);
  assert.match(OFFICE_CUE_COPY.desktop, /Scroll down/);
  assert.match(OFFICE_CUE_COPY.touch, /Swipe up/);
  assert.doesNotMatch(OFFICE_CUE_COPY.touch, /mouse|wheel/i);
});

test('office cue is live-tour-only and the CTA still targets station 1', () => {
  assert.match(officeHeroSource, /class="office-cue" hidden role="note"/);
  assert.match(officeHeroSource, /const canShowCue = hasGL && !reduced\.matches/);
  assert.match(officeHeroSource, /\.office-tour\.is-fallback \.office-cue/);
  assert.match(officeHeroSource, /if \(kind\) setCueDismissed\(true\)/);
  assert.doesNotMatch(officeHeroSource, /office-hint|hint-in/);
  assert.match(homeSource, /class="btn-ghost" data-station="1"/);
  assert.equal(siteCopy.hero.ctaSecondary, 'Scroll to tour the office');
});
