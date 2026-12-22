import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import express from 'express';

import { mountReleaseRoutes } from '../src/routes/release.js';

const dashboard = readFileSync(new URL('../src/dashboard.html', import.meta.url), 'utf8');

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

test('Dispatch history groups requests once per unique project/node pair', () => {
  const source = extractFunction(dashboard, '_pbGroupRemoteHistoryLanes');
  const group = new Function(`${source}; return _pbGroupRemoteHistoryLanes;`)();
  const windows = { nodeId: 'Orbit-LAPTOP-KCU0DC9V', nodeLabel: 'Windows laptop', platform: 'win', online: false };
  const mac = { nodeId: 'orbit-mac', nodeLabel: 'This Mac', platform: 'mac', online: true };
  const groups = group([
    { targetId: 'android-debug', label: 'Android debug', node: windows },
    { targetId: 'android-release-apk', label: 'Android release APK', node: windows },
    { targetId: 'android-release-aab', label: 'Android release AAB', node: windows },
    { targetId: 'mac-release', label: 'macOS release', node: mac },
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups.find(item => item.node.nodeId === windows.nodeId).lanes.length, 3);
  assert.equal(groups.find(item => item.node.nodeId === mac.nodeId).lanes.length, 1);
});

test('remote-history warning is scoped to grouped targets and says local routes are unaffected', () => {
  assert.match(dashboard, /affectedTargets = Array\.from\(new Set\(result\.group\.lanes\.map/);
  assert.match(dashboard, /Other locally routed targets are unaffected\./);
  assert.doesNotMatch(dashboard, /remoteLanes\.map\(lane => \(\s*_pbFetchJson\('\/release\/remote-builds\//);
});

test('Build settings exposes and preserves the migration-safe iOS App Store ID field', () => {
  assert.match(dashboard, /data-pb-apple-app-id/);
  assert.match(dashboard, /mobile\.ios\.apple_app_id/);
  assert.match(dashboard, /Legacy projects may leave this blank/);
  assert.match(dashboard, /kind === 'ipa' && artifacts\.length === 0 \? \{\} : \{ artifacts \}/);
});

test('Build settings saves App Store app ID to mobile.ios.apple_app_id', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orbit-build-settings-6488-'));
  const project = { path: root, mobile: { ios: { bundle_id: 'com.sivants.hereforit' } } };
  writeFileSync(join(root, 'orbit-release.json'), JSON.stringify({
    displayName: 'HereForIt',
    targets: { 'ios-testflight': { label: 'iOS TestFlight', platform: 'ios', kind: 'ipa' } },
  }), 'utf8');
  const config = { projects: { hereforit: project } };
  const app = express();
  mountReleaseRoutes({
    app,
    config,
    getConfig: () => config,
    requireLocalhost: (_req, _res, next) => next(),
    patchProjectConfig: (slug, updater) => {
      const changes = updater(config.projects[slug]);
      for (const [key, value] of Object.entries(changes)) {
        if (value === undefined) delete config.projects[slug][key];
        else config.projects[slug][key] = value;
      }
      return config.projects[slug];
    },
  });
  const server = app.listen(0);
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/release/config/hereforit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        config: {
          displayName: 'HereForIt',
          targets: { 'ios-testflight': { label: 'iOS TestFlight', platform: 'ios', kind: 'ipa' } },
          iosRelease: { appleAppId: '9876543210' },
        },
      }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.config.iosRelease.appleAppId, '9876543210');
    assert.equal(body.config.iosRelease.bundleIdentifier, 'com.sivants.hereforit');
    assert.equal(config.projects.hereforit.mobile.ios.apple_app_id, '9876543210');
    const persistedRelease = JSON.parse(readFileSync(join(root, 'orbit-release.json'), 'utf8'));
    assert.equal(persistedRelease.iosRelease, undefined, 'project-scoped app ID must not leak into orbit-release.json');
  } finally {
    await new Promise(resolveClose => server.close(resolveClose));
    rmSync(root, { recursive: true, force: true });
  }
});
