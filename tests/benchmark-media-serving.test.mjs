import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, symlink, rm } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import express from 'express';
import sharp from 'sharp';
import { createMediaArtifactHandler, mediaByteRange } from '../src/benchmark-media-serving.js';

test('media byte ranges include suffix, open-ended and clipped requests', () => {
  assert.equal(mediaByteRange(undefined, 10), null);
  assert.deepEqual(mediaByteRange('bytes=2-4', 10), { start: 2, end: 4 });
  assert.deepEqual(mediaByteRange('bytes=2-', 10), { start: 2, end: 9 });
  assert.deepEqual(mediaByteRange('bytes=-3', 10), { start: 7, end: 9 });
  assert.deepEqual(mediaByteRange('bytes=0-999', 10), { start: 0, end: 9 });
  for (const value of ['bytes=-0', 'bytes=-', 'bytes=10-', 'bytes=4-2', 'bytes=0-1,3-4', 'items=0-2', 'bytes=999999999999999999-']) {
    assert.throws(() => mediaByteRange(value, 10), value);
  }
});

test('artifact HTTP route serves only owned accepted media, with sniffed MIME and ranges', async (t) => {
  const scratch = resolve('.orbit/tmp');
  await mkdir(scratch, { recursive: true });
  const root = await mkdtemp(join(scratch, 'media-serving-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, '1', 'run'), { recursive: true });
  const bytes = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#3c728a' } }).png().toBuffer();
  await writeFile(join(root, '1', 'run', 'artifact.bin'), bytes);
  const artifact = { path: 'run/artifact.bin', mediaType: 'text/html', rawBytes: bytes.length };
  const run = { id: 2, jobId: 1, status: 'done', artifacts: [artifact], mediaHealth: {
    probe: { exists: true, byteLength: bytes.length, container: 'png', decodable: true },
  } };
  const app = express();
  app.get('/api/benchmark/jobs/:id/runs/:runId/artifact', createMediaArtifactHandler({
    getJob: (id) => id === 1 ? { type: 'media' } : null,
    getRuns: () => [run], artifactBaseDir: root,
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((accept) => server.once('listening', accept));
  t.after(() => new Promise((accept) => { server.closeAllConnections(); server.close(accept); }));
  const base = `http://127.0.0.1:${server.address().port}/api/benchmark/jobs`;
  const url = `${base}/1/runs/2/artifact`;
  const full = await fetch(url);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'image/png');
  assert.equal(full.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await full.arrayBuffer()), bytes);
  const partial = await fetch(url, { headers: { Range: 'bytes=2-8' } });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-range'), `bytes 2-8/${bytes.length}`);
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()), bytes.subarray(2, 9));
  const head = await fetch(url, { method: 'HEAD' });
  assert.equal(head.headers.get('content-length'), String(bytes.length));
  assert.equal((await head.arrayBuffer()).byteLength, 0);
  const invalid = await fetch(url, { headers: { Range: 'bytes=99999-' } });
  assert.equal(invalid.status, 416);
  assert.equal(invalid.headers.get('content-range'), `bytes */${bytes.length}`);
  assert.equal((await fetch(`${base}/3/runs/2/artifact`)).status, 404);
  assert.equal((await fetch(`${base}/1/runs/3/artifact`)).status, 404);
  assert.equal((await fetch(`${base}/bad/runs/2/artifact`)).status, 400);
  run.status = 'failed';
  assert.equal((await fetch(url)).status, 409);
  run.status = 'done';
  run.mediaHealth.probe.decodable = 'unknown';
  assert.equal((await fetch(url)).status, 409);
  run.mediaHealth.probe.decodable = true;
  for (const path of ['../outside.png', '/outside.png', 'C:/outside.png', 'run/../../outside.png', 'run\\artifact.bin', 'run/artifact.bin:secret', 'run/missing.png']) {
    artifact.path = path;
    const rejected = await fetch(url);
    assert.equal(rejected.status, 404, path);
    assert.doesNotMatch(await rejected.text(), /outside|C:|\.orbit|file:\/\//);
  }
  await mkdir(join(root, 'outside'));
  await writeFile(join(root, 'outside', 'artifact.bin'), bytes);
  await symlink(join(root, 'outside'), join(root, '1', 'escape'), 'junction');
  artifact.path = 'escape/artifact.bin';
  assert.equal((await fetch(url)).status, 404, 'junction escape rejected');
  artifact.path = 'run/artifact.bin';
  await writeFile(join(root, '1', 'run', 'artifact.bin'), Buffer.alloc(bytes.length));
  assert.equal((await fetch(url)).status, 404, 'unknown container rejected');
  const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisom'), Buffer.alloc(4), Buffer.from('isommp42')]);
  await writeFile(join(root, '1', 'run', 'artifact.bin'), mp4);
  artifact.rawBytes = mp4.length;
  const video = await fetch(url, { headers: { Range: 'bytes=4-11' } });
  assert.equal(video.status, 206);
  assert.equal(video.headers.get('content-type'), 'video/mp4');
  assert.deepEqual(Buffer.from(await video.arrayBuffer()), mp4.subarray(4, 12));
});
