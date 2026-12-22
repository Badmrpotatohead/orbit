// Tests for #7251 — deterministic media artifact conformance module.
//   • container sniffing: real PNG, real MP4, real MOV (must not be mp4),
//     real WebM, an unknown/truncated signature
//   • probeMediaArtifact: hashing/dimensions on real files, zero-byte file,
//     truncated file, text file renamed .png, simulated ffprobe-absent path
//   • computeMediaConformance: an aspect-ratio mismatch
// Fixtures are generated on the fly under the OS temp dir via sharp/ffmpeg.
// Run: node --test src/benchmark-media-verify.test.js

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

import sharp from 'sharp';

import {
  detectMediaContainer,
  probeMediaArtifact,
  computeMediaConformance,
  computeMediaHealth,
  isMediaArtifactAcceptable,
} from './benchmark-media-verify.js';

const dir = mkdtempSync(join(tmpdir(), 'benchmark-media-verify-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

function ffmpegAvailable() {
  try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}
const hasFfmpeg = ffmpegAvailable();

async function makePng(name, width, height) {
  const path = join(dir, name);
  await sharp({ create: { width, height, channels: 3, background: { r: 10, g: 10, b: 10 } } }).png().toFile(path);
  return path;
}

function makeVideo(name, { width = 64, height = 32, durationSec = 1, format } = {}) {
  const path = join(dir, name);
  execFileSync('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', `color=c=blue:s=${width}x${height}:d=${durationSec}`,
    ...(format ? ['-f', format] : []),
    path,
  ]);
  return path;
}

test('detectMediaContainer identifies a real PNG by signature', async () => {
  const path = await makePng('real.png', 40, 20);
  const detected = detectMediaContainer(readFileSync(path));
  assert.deepEqual(detected, { kind: 'image', mediaType: 'image/png', extension: 'png' });
});

test('detectMediaContainer returns null for an unrecognized/truncated signature', () => {
  assert.equal(detectMediaContainer(Buffer.from([0x00, 0x01, 0x02])), null);
});

test('probeMediaArtifact measures a real PNG: exists, hash, dimensions, acceptable', async () => {
  const path = await makePng('probe.png', 80, 40);
  const probe = await probeMediaArtifact(path);
  assert.equal(probe.exists, true);
  assert.equal(probe.container, 'png');
  assert.equal(probe.decodable, true);
  assert.equal(probe.width, 80);
  assert.equal(probe.height, 40);
  assert.equal(probe.durationSec, null);
  assert.equal(probe.frameCount, null);
  assert.equal(typeof probe.sha256, 'string');
  assert.equal(probe.sha256.length, 64);
  assert.ok(probe.byteLength > 0);
  assert.equal(isMediaArtifactAcceptable(probe), true);
});

test('probeMediaArtifact reports a truncated PNG as undecodable, not a fabricated size', async () => {
  const full = await makePng('to-truncate.png', 100, 100);
  const bytes = readFileSync(full);
  const truncatedPath = join(dir, 'truncated.png');
  writeFileSync(truncatedPath, bytes.subarray(0, 20));
  const probe = await probeMediaArtifact(truncatedPath);
  assert.equal(probe.exists, true);
  assert.equal(probe.container, 'png');
  assert.equal(probe.decodable, false);
  assert.equal(probe.width, null);
  assert.equal(probe.height, null);
  assert.ok(probe.probeError);
  assert.equal(isMediaArtifactAcceptable(probe), false);
});

test('probeMediaArtifact reports a zero-byte file as not acceptable', () => {
  const path = join(dir, 'empty.png');
  writeFileSync(path, Buffer.alloc(0));
  return probeMediaArtifact(path).then((probe) => {
    assert.equal(probe.exists, true);
    assert.equal(probe.byteLength, 0);
    assert.equal(probe.container, null);
    assert.equal(probe.decodable, false);
    assert.equal(isMediaArtifactAcceptable(probe), false);
  });
});

test('probeMediaArtifact never labels a text file renamed .png as an image', async () => {
  const path = join(dir, 'fake.png');
  writeFileSync(path, 'this is definitely not a PNG file\n');
  const probe = await probeMediaArtifact(path);
  assert.equal(probe.exists, true);
  assert.equal(probe.container, null);
  assert.equal(probe.decodable, false);
  assert.equal(isMediaArtifactAcceptable(probe), false);
});

test('probeMediaArtifact simulates an absent ffprobe: decodable is unknown, no fabricated fields', { skip: !hasFfmpeg && 'ffmpeg not installed, cannot build a video fixture' }, async () => {
  const path = makeVideo('for-missing-probe.mp4', { width: 32, height: 32, durationSec: 1 });
  const probe = await probeMediaArtifact(path, { ffprobeBin: 'ffprobe-does-not-exist-7251' });
  assert.equal(probe.exists, true);
  assert.equal(probe.container, 'mp4');
  assert.equal(probe.decodable, 'unknown');
  assert.equal(probe.width, null);
  assert.equal(probe.height, null);
  assert.equal(probe.durationSec, null);
  assert.equal(probe.frameCount, null);
  assert.match(probe.probeError, /ffprobe/i);
  assert.equal(isMediaArtifactAcceptable(probe), false);
});

test('real MP4: detected and probed as video/mp4, never mislabeled', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const path = makeVideo('real.mp4', { width: 64, height: 48, durationSec: 1 });
  const probe = await probeMediaArtifact(path);
  assert.equal(probe.container, 'mp4');
  assert.equal(probe.decodable, true);
  assert.equal(probe.width, 64);
  assert.equal(probe.height, 48);
  assert.ok(Math.abs(probe.durationSec - 1) < 0.5);
  assert.equal(isMediaArtifactAcceptable(probe), true);
});

test('real MOV: ISO-BMFF brand resolves to quicktime, must not be labelled mp4', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const path = makeVideo('real.mov', { width: 64, height: 48, durationSec: 1, format: 'mov' });
  const probe = await probeMediaArtifact(path);
  assert.equal(probe.container, 'mov');
  assert.notEqual(probe.container, 'mp4');
  assert.equal(probe.decodable, true);
  assert.equal(probe.width, 64);
  assert.equal(probe.height, 48);
  assert.equal(isMediaArtifactAcceptable(probe), true);
});

test('real WebM: EBML DocType resolves to video/webm', { skip: !hasFfmpeg && 'ffmpeg not installed' }, async () => {
  const path = makeVideo('real.webm', { width: 64, height: 48, durationSec: 1, format: 'webm' });
  const probe = await probeMediaArtifact(path);
  assert.equal(probe.container, 'webm');
  assert.equal(probe.decodable, true);
  assert.equal(probe.width, 64);
  assert.equal(probe.height, 48);
  assert.equal(isMediaArtifactAcceptable(probe), true);
});

test('computeMediaConformance flags an aspect-ratio mismatch beyond the 1% tolerance', async () => {
  const path = await makePng('aspect.png', 100, 100); // 1:1
  const probe = await probeMediaArtifact(path);
  const requested = {
    aspectRatio: '16:9',
    resolution: { width: 100, height: 100 },
    durationSec: null,
    container: 'png',
  };
  const results = computeMediaConformance(probe, requested);
  const aspect = results.find((r) => r.key === 'aspectRatio');
  assert.equal(aspect.pass, false);
  assert.equal(aspect.requested, '16:9');
  assert.equal(aspect.measured, '100:100');
  assert.ok(aspect.reason);

  const resolution = results.find((r) => r.key === 'resolution');
  assert.equal(resolution.pass, true);
  const container = results.find((r) => r.key === 'container');
  assert.equal(container.pass, true);
  const duration = results.find((r) => r.key === 'durationSec');
  assert.equal(duration.pass, null);
});

test('computeMediaConformance yields pass:null with a reason for unmeasured fields', async () => {
  const path = join(dir, 'fake2.png');
  writeFileSync(path, 'not an image');
  const probe = await probeMediaArtifact(path);
  const requested = {
    aspectRatio: '1:1',
    resolution: { width: 10, height: 10 },
    durationSec: 2,
    container: 'png',
  };
  const results = computeMediaConformance(probe, requested);
  for (const r of results) {
    assert.equal(r.pass, null);
    assert.ok(r.reason);
  }
});

test('computeMediaHealth measures a real image and flags a near-uniform frame as blank', async () => {
  const path = join(dir, 'blank.png');
  await sharp({ create: { width: 40, height: 40, channels: 3, background: { r: 128, g: 128, b: 128 } } }).png().toFile(path);
  const probe = await probeMediaArtifact(path);
  const health = await computeMediaHealth(probe);
  assert.equal(typeof health.meanLuminance, 'number');
  assert.equal(typeof health.luminanceVariance, 'number');
  assert.equal(health.blankFrame, true);
});

test('computeMediaHealth returns nulls, not fabricated values, for an undecodable probe', async () => {
  const path = join(dir, 'fake3.png');
  writeFileSync(path, 'nope');
  const probe = await probeMediaArtifact(path);
  const health = await computeMediaHealth(probe);
  assert.deepEqual(health, { meanLuminance: null, luminanceVariance: null, blankFrame: null });
});
