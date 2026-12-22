import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import {
  mergeQubicVibe,
  normalizeQubicMatchResult,
  QUBIC_MATCHABLE_WORLD_IDS,
  QUBIC_WORLD_LIBRARY,
  QUBIC_WORLD_MATCH_DESCRIPTIONS,
} from '../src/qubic-theme.js';

const serverSource = readFileSync(resolve('src/server.js'), 'utf8');
const skeleton = readFileSync(resolve('defaults/qubic-skeleton.html'), 'utf8');
const milestoneSource = readFileSync(resolve('src/apollo/onboarding-milestones.js'), 'utf8');

test('matcher catalog is the curated runtime library with tavern unavailable', () => {
  assert.deepEqual(QUBIC_MATCHABLE_WORLD_IDS, Object.keys(QUBIC_WORLD_LIBRARY));
  assert.deepEqual(Object.keys(QUBIC_WORLD_MATCH_DESCRIPTIONS).sort(), [...QUBIC_MATCHABLE_WORLD_IDS].sort());
  assert.equal(QUBIC_MATCHABLE_WORLD_IDS.includes('tavern'), false);
  assert.equal(normalizeQubicMatchResult({ worldId: 'tavern', hero: null }).worldId, 'arcade');
  assert.equal(normalizeQubicMatchResult({ worldId: 'not-a-world', hero: null }).worldId, 'arcade');
  assert.match(QUBIC_WORLD_MATCH_DESCRIPTIONS.stadium, /basketball/);
  assert.match(QUBIC_WORLD_MATCH_DESCRIPTIONS.arcade, /retro.*video games/);
});

test('validated hero override changes only the moving hero for the matched curated world', () => {
  const result = mergeQubicVibe(skeleton, {
    vibe: 'ocean',
    visibleVibes: ['arcade', 'ocean', 'golf', 'dracula', 'cosmos'],
    heroOverride: ['🐉', 'heroArc', 22, '#ff44aa'],
  });

  assert.equal(result.warnings.length, 0);
  assert.match(result.html, /let current = 'ocean';/);
  assert.match(result.html, /const MATCHED_HERO_WORLD = 'ocean';/);
  assert.match(result.html, /const MATCHED_HERO = \["🐉","heroArc",22,"#ff44aa"\];/);
  assert.match(result.html, /QubicWorlds\.render\(v, v === MATCHED_HERO_WORLD \? MATCHED_HERO : null\)/);
  assert.match(result.html, /data-vibe="ocean"/);
  assert.match(result.html, /data-vibe="golf"/);
});

test('desktop onboarding matches the curated world deterministically, with no model call', () => {
  const start = serverSource.indexOf('function _matchQubicWorldAndHero(');
  assert.notEqual(start, -1, '_matchQubicWorldAndHero must exist');
  const matcher = serverSource.slice(start, serverSource.indexOf('// ── Guided onboarding hero image', start));
  assert.doesNotMatch(matcher, /callSivants|async function|await /);
  assert.match(matcher, /resolveFallbackWorld\(vibe\)/);
  assert.match(matcher, /_objectHeroGlyph\(object\)/);
  assert.match(matcher, /_deriveWorldLabelFromVibe\(vibe\)/);
  assert.doesNotMatch(serverSource, /QUBIC_MATCH_MODEL|callSivants\('qubic_match'/);
  assert.match(serverSource, /objectLabel/);
});

test('desktop onboarding offers the curated extras after the match', () => {
  assert.match(serverSource, /normalizeQubicObjectLabel\(objectAnswer\)/);
  assert.doesNotMatch(serverSource, /_designCustomQubicWorld|WORLD_DESIGN_MODEL/);
  assert.match(serverSource, /_queueOnboardingActionPrompt\('unlock-worlds'/);
  assert.match(serverSource, /\['arcade', match\.worldId, 'ocean', 'golf', 'dracula', 'cosmos'\]/);
  assert.match(serverSource, /Want me to add four optional worlds too/);
  assert.match(serverSource, /worlds_unlocking/);
  assert.match(serverSource, /worlds_declined/);
  assert.doesNotMatch(serverSource, /with no extra approval step/);
  assert.match(milestoneSource, /What one object should move through your world/);
  assert.doesNotMatch(serverSource, /does it feel like your world yet\?/i);
  assert.match(serverSource, /Arcade and your matched world/);
  assert.match(serverSource, /redo the vibe and moving object/i);
});
