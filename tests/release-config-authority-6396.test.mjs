import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import express from 'express';

import { mountReleaseRoutes } from '../src/routes/release.js';

const fixtureRoot = mkdtempSync(join(tmpdir(), 'orbit-release-authority-6396-'));

test.after(() => rmSync(fixtureRoot, { recursive: true, force: true }));

function target(label, platform, kind, artifact) {
  return {
    label,
    platform,
    kind,
    buildCommand: 'node -e "process.exit(0)"',
    artifacts: [artifact],
  };
}

function writeReleaseConfig(root, targets) {
  mkdirSync(root, { recursive: true });
  writeFileSync(join(root, 'orbit-release.json'), `${JSON.stringify({
    schemaVersion: 2,
    displayName: 'HereForIt',
    targets,
  }, null, 2)}\n`, 'utf8');
}

function extractFunction(source, name) {
  const match = new RegExp(`\\bfunction\\s+${name}\\s*\\(`).exec(source);
  if (!match) throw new Error(`Function ${name} not found`);
  const open = source.indexOf('{', match.index);
  let depth = 1;
  let index = open + 1;
  while (index < source.length && depth > 0) {
    const char = source[index++];
    if (char === '{') depth += 1;
    else if (char === '}') depth -= 1;
  }
  return source.slice(match.index, index);
}

test('GET /release/config/hereforit uses registered canonical authority and preserves all four targets through UI count', async (t) => {
  const staleRoot = join(fixtureRoot, 'stale-registration-path');
  const authoritativeRoot = join(fixtureRoot, 'authoritative-checkout');
  writeReleaseConfig(staleRoot, {
    'android-debug': target('Android debug', 'android', 'apk', 'debug.apk'),
    'android-release-apk': target('Android release APK', 'android', 'apk', 'release.apk'),
    'android-release-aab': target('Android release AAB', 'android', 'aab', 'release.aab'),
  });
  writeReleaseConfig(authoritativeRoot, {
    'android-debug': target('Android debug', 'android', 'apk', 'debug.apk'),
    'android-release-apk': target('Android release APK', 'android', 'apk', 'release.apk'),
    'android-release-aab': target('Android release AAB', 'android', 'aab', 'release.aab'),
    'ios-testflight': {
      label: 'iOS TestFlight',
      platform: 'ios',
      kind: 'ipa',
      artifacts: ['HereForIt.ipa'],
    },
  });

  const app = express();
  mountReleaseRoutes({
    app,
    config: {
      projects: {
        hereforit: {
          path: staleRoot,
          display_name: 'HereForIt',
          authority: { schemaVersion: 1, canonicalPath: authoritativeRoot },
        },
      },
    },
    requireLocalhost: (_req, _res, next) => next(),
  });
  const server = app.listen(0);
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/release/config/hereforit`);
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.enabled, true);
    const responseKeys = Object.keys(body.config.targets);
    assert.deepEqual(responseKeys, [
      'android-debug',
      'android-release-apk',
      'android-release-aab',
      'ios-testflight',
    ]);
    assert.equal(body.config.targets['ios-testflight'].kind, 'ipa', 'normalization/serialization must retain the iOS target');

    const dashboard = readFileSync(resolve('src/dashboard.html'), 'utf8');
    const summary = new Function(`${extractFunction(dashboard, '_pbDispatchTargetSummary')}; return _pbDispatchTargetSummary;`)();
    const renderedTargetCount = summary(Object.entries(body.config.targets));
    assert.equal(renderedTargetCount, '4 targets - dispatch to OS-matching node');
    assert.match(extractFunction(dashboard, '_pbRenderBuilds'), /_pbDispatchTargetSummary\(targets\)/);
    t.diagnostic(`response keys: ${responseKeys.join(', ')}; rendered target count: ${renderedTargetCount}`);
  } finally {
    await new Promise(resolveClose => server.close(resolveClose));
  }
});
