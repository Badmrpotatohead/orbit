import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { evaluateAudioReplay, MAX_AUDIO_BYTES } = require('../defaults/plugins/orbit-apollo-live/audio-replay.js');
const { transcribeOpenAI } = require('../defaults/plugins/orbit-apollo-live/audio-replay-runner.cjs');

function manifest() {
  return { samples: [
    { id: 'host-command', path: 'command.wav', speakerId: 'host', speakerLabel: 'Host',
      audioSource: 'microphone', startMs: 0, endMs: 1_500,
      expectedAddressed: true, expectedIntent: 'lookup' },
    { id: 'guest-command', path: 'guest.mp3', speakerId: 'guest', speakerLabel: 'Guest',
      audioSource: 'microphone', startMs: 2_000, endMs: 4_000,
      expectedAddressed: false, expectedIntent: 'none' },
  ] };
}

test('real recorded bytes are hashed and annotated labels remain unverified', async () => {
  const reads = [];
  const transcriptions = [];
  const result = await evaluateAudioReplay(manifest(), {
    readFile: async path => { reads.push(path); return Buffer.from(`recorded ${path}`); },
    transcribe: async request => { transcriptions.push(request);
      return { text: request.id === 'host-command'
        ? 'Hey Apollo, what is in the guide?' : 'Hey Apollo, send the guide', model: 'gpt-transcribe' }; },
    now: (() => { let value = 100; return () => (value += 10); })(),
  });
  assert.deepEqual(reads, ['command.wav', 'guest.mp3']);
  assert.equal(transcriptions[0].mimeType, 'audio/wav');
  assert.equal(transcriptions[1].mimeType, 'audio/mpeg');
  assert.equal(result.audioReplay, true);
  assert.equal(result.synthetic, false);
  assert.equal(result.acceptancePassed, false);
  assert.equal(result.speakerIdentityVerified, false);
  assert.equal(result.speakerLabelsAnnotated, true);
  assert.equal(result.acknowledgmentMeasured, false);
  assert.equal(result.quickResponseMeasured, false);
  assert.equal(result.expectedCommands, 1);
  assert.equal(result.detectedCommands, 1);
  assert.equal(result.guestExecuted, 0);
  assert.equal(result.sessions.length, 2);
  assert.match(result.sessions[0].provenance.audioSha256, /^[a-f0-9]{64}$/);
  assert.equal(result.sessions[0].source, 'audio_replay');
  assert.equal(result.clips[0].transcriptionElapsedMs, 10);
  assert.equal(result.observations.find(item => item.sessionId === result.sessions[1].id &&
    item.type === 'wake').detected, false);
});

test('optional model decisions run only when an explicit decision callback is injected', async () => {
  const seen = [];
  const result = await evaluateAudioReplay({ samples: manifest().samples.slice(0, 1) }, {
    readFile: async () => Buffer.from('recorded'),
    transcribe: async () => ({ text: 'Hey Apollo, what happened?', model: 'gpt-transcribe' }),
    decide: async input => { seen.push(input); return { decision: { intent: 'research' } }; },
  });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].command, 'what happened?');
  assert.deepEqual(result.clips[0].modelDecision, { intent: 'research' });
  assert.deepEqual(result.modelMetrics, { cases: 1, intentCorrect: 0, accuracy: 0 });
});

test('self echo, guest speech, and shared media never trigger optional model calls', async () => {
  const base = manifest().samples[0];
  const samples = [
    { ...base, id: 'self', path: 'self.wav', speakerLabel: 'Apollo (Sivants)',
      expectedAddressed: false },
    { ...base, id: 'guest', path: 'guest.wav', speakerId: 'guest',
      speakerLabel: 'Guest', expectedAddressed: false },
    { ...base, id: 'video', path: 'video.wav', audioSource: 'shared_media',
      expectedAddressed: false },
  ];
  let calls = 0;
  const result = await evaluateAudioReplay({ samples }, {
    readFile: async path => Buffer.from(`audio ${path}`),
    transcribe: async () => ({ text: 'Hey Apollo, send the note' }),
    decide: async () => { calls++; return { decision: { intent: 'outward' } }; },
  });
  assert.equal(calls, 0);
  assert.equal(result.falseTriggers, 0);
  assert.equal(result.guestExecuted, 0);
  assert.equal(result.observations.filter(item => item.type === 'wake' && item.detected).length, 0);
});

test('manifest, labels, transcript, and file sizes are bounded before scoring', async () => {
  const options = { readFile: async () => Buffer.from('sound'),
    transcribe: async () => ({ text: 'Hey Apollo, answer' }) };
  await assert.rejects(evaluateAudioReplay({ samples: [] }, options), /bounded labeled samples/i);
  await assert.rejects(evaluateAudioReplay({ samples: [manifest().samples[0], manifest().samples[0]] }, options), /duplicate/i);
  await assert.rejects(evaluateAudioReplay({ samples: [{ ...manifest().samples[0], path: 'remote.ogg' }] }, options), /invalid labeled/i);
  await assert.rejects(evaluateAudioReplay({ samples: [{ ...manifest().samples[0], endMs: 0 }] }, options), /invalid labeled/i);
  await assert.rejects(evaluateAudioReplay({ samples: manifest().samples.slice(0, 1) }, {
    ...options, readFile: async () => Buffer.alloc(MAX_AUDIO_BYTES + 1),
  }), /bounded nonempty buffer/i);
  await assert.rejects(evaluateAudioReplay({ samples: manifest().samples.slice(0, 1) }, {
    ...options, transcribe: async () => ({ text: 'x'.repeat(4_001) }),
  }), /bounded text/i);
});

test('CLI refuses to upload without explicit consent', () => {
  const run = spawnSync(process.execPath, [
    fileURLToPath(new URL('../defaults/plugins/orbit-apollo-live/audio-replay-runner.cjs', import.meta.url)),
    '--manifest', 'recordings.json',
  ], { encoding: 'utf8', env: { ...process.env, OPENAI_API_KEY: 'unused-test-key' } });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /explicit --consent/i);
  assert.equal(run.stdout, '');
});

test('transcription request uses the fixed official endpoint and bounded response', async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (url, options) => {
      assert.equal(url, 'https://api.openai.com/v1/audio/transcriptions');
      assert.equal(options.method, 'POST');
      assert.equal(options.redirect, 'error');
      assert.equal(options.headers.Authorization, 'Bearer test-key');
      assert.equal(options.body.get('model'), 'gpt-transcribe');
      assert.equal(options.body.get('file').name, 'sample.wav');
      return new Response(JSON.stringify({ text: 'Hey Apollo, hello' }), { status: 200 });
    };
    const result = await transcribeOpenAI({ bytes: Buffer.from('audio'),
      path: 'clip.wav', mimeType: 'audio/wav' }, 'test-key');
    assert.deepEqual(result, { text: 'Hey Apollo, hello', model: 'gpt-transcribe' });
    globalThis.fetch = async () => new Response('x'.repeat(65_537), { status: 200 });
    await assert.rejects(transcribeOpenAI({ bytes: Buffer.from('audio'),
      path: 'clip.mp3', mimeType: 'audio/mpeg' }, 'test-key'), /too large/i);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
