// Orbit self-build isolation must be OPT-IN (2026-07-19).
//
// Phase 1 of the isolated self-build intercepted EVERY normal Orbit Dispatch
// build via `if (slug === 'orbit')`, routing regular builds through incomplete
// (Phase 1 of 6) code that fails at native rebuild (node-pty) in isolation. A
// normal Orbit build must use the proven in-place lifecycle; only an explicit
// isolatedSelfBuild:true request may exercise the isolated path. This static
// guard keeps the branch gated on the flag, not on the project name alone.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

test('startReleaseBuild gates the isolated path on isolatedSelfBuild, not slug alone', () => {
  const src = readFileSync(join(root, 'src', 'modules', 'build-runner.js'), 'utf8');
  // The isolated branch must require the explicit flag.
  assert.match(src, /if \(slug === 'orbit' && isolatedSelfBuild === true\)/,
    'the isolated self-build branch must be gated on isolatedSelfBuild === true');
  // The bare project-name hijack must not exist as a returning branch.
  assert.doesNotMatch(src, /if \(slug === 'orbit'\)\s*\{\s*return startOrbitReleaseBuild/,
    'slug===orbit alone must not route to the isolated build');
  // The param must be declared with a safe default.
  assert.match(src, /isolatedSelfBuild = false/,
    'isolatedSelfBuild must default to false (opt-in)');
});

test('the release route only opts in on an explicit request flag', () => {
  const src = readFileSync(join(root, 'src', 'routes', 'release.js'), 'utf8');
  assert.match(src, /isolatedSelfBuild:\s*req\.body\?\.isolatedSelfBuild === true/,
    'the route must pass isolatedSelfBuild only when explicitly requested');
});
