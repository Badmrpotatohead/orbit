// Every Dispatch lane's buildCommand must stage the bundled assets
// (stage-dist-assets: Image Studio, sweep, memtrace, Sentry DSN, CSS) before
// electron-builder packages anything.
//
// 683874d7c pointed the win lane at `release:win`, which called electron-builder
// directly. npm only runs `predist:win` for `dist:win`, so staging silently
// stopped and every Windows release failed in beforePack with "Image Studio
// build input is missing" — after a 3.5-minute test gate. This reads the real
// orbit-release.json and package.json, so the next rewiring fails here instead.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const release = JSON.parse(readFileSync(join(ROOT, 'orbit-release.json'), 'utf8'));

// Expand a command the way npm would run it: `npm run X` becomes preX, X, postX;
// a `bash scripts/foo.sh` body is expanded through the script's own `npm run`s.
function expand(command, seen = new Set()) {
  let out = '';
  const parts = command.split(/(npm run [\w:.-]+|bash scripts\/[\w.-]+\.sh)/);
  for (const part of parts) {
    const run = part.match(/^npm run ([\w:.-]+)$/);
    const sh = part.match(/^bash (scripts\/[\w.-]+\.sh)$/);
    if (run) {
      const name = run[1];
      assert.ok(pkg.scripts[name], `package.json has no script "${name}"`);
      if (seen.has(name)) continue;
      const next = new Set(seen).add(name);
      for (const hook of [`pre${name}`, name, `post${name}`]) {
        if (pkg.scripts[hook]) out += `\n${expand(pkg.scripts[hook], next)}`;
      }
    } else if (sh) {
      out += `\n${part}`;
      if (seen.has(sh[1])) continue;
      const file = join(ROOT, sh[1]);
      assert.ok(existsSync(file), `${sh[1]} does not exist`);
      const body = readFileSync(file, 'utf8')
        .split('\n')
        .filter((line) => !line.trim().startsWith('#'))
        .join('\n');
      out += `\n${expand(body, new Set(seen).add(sh[1]))}`;
    } else {
      out += part;
    }
  }
  return out;
}

for (const [platform, lane] of Object.entries(release.platforms)) {
  test(`${platform} lane stages dist assets before electron-builder`, () => {
    const chain = expand(lane.buildCommand);
    const stage = chain.indexOf('stage-dist-assets');
    const builder = chain.search(/electron-builder\s+--/);
    assert.ok(builder >= 0, `${platform}: "${lane.buildCommand}" never runs electron-builder`);
    assert.ok(stage >= 0, `${platform}: "${lane.buildCommand}" never runs stage-dist-assets`);
    assert.ok(stage < builder, `${platform}: stage-dist-assets runs after electron-builder`);
  });

  test(`${platform} lane runs the release test gate before electron-builder`, () => {
    const chain = expand(lane.buildCommand);
    const gate = chain.search(/release-tests\.(cmd|sh)/);
    assert.ok(gate >= 0, `${platform}: "${lane.buildCommand}" never runs the release test gate`);
    assert.ok(gate < chain.search(/electron-builder\s+--/), `${platform}: gate runs after packaging`);
  });
}

test('win lane builds the wake receiver it packages', () => {
  assert.match(expand(release.platforms.win.buildCommand), /build:wake-receiver|wake-receiver/);
});
