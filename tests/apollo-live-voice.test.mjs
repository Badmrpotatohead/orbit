import test from 'node:test';
import assert from 'node:assert/strict';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const req = createRequire(import.meta.url);
const { MediaBridge, SpeechSynthesizer } = req(join(root, 'defaults', 'plugins', 'orbit-apollo-live', 'voice.js'));

test('media bridge requires its private token and refuses false or late playback receipts', async () => {
  const bridge = new MediaBridge({ publicBaseUrl: 'https://orbit.example' });
  const token = new URL(bridge.url).pathname.split('/').at(-2);
  assert.equal(bridge.handle({ token: 'bad', resource: 'player', method: 'GET' }), null);
  assert.match(bridge.handle({ token, resource: 'player', method: 'GET' }).body, /AI-generated voice/);
  const pending = bridge.enqueueAudio(Buffer.from('mp3'));
  const clip = JSON.parse(bridge.handle({ token, resource: 'audio', method: 'GET' }).body);
  assert.equal(clip.data, Buffer.from('mp3').toString('base64'));
  assert.equal(bridge.handle({ token, resource: 'receipt', method: 'POST', body: Buffer.from(JSON.stringify({ id: clip.id, played: false })) }).authorized, true);
  await assert.rejects(pending, /not confirmed/);
  assert.equal(bridge.handle({ token, resource: 'receipt', method: 'POST', body: Buffer.from(JSON.stringify({ id: clip.id, played: true })) }), null);
  const second = bridge.enqueueAudio(Buffer.from('next'));
  bridge.close();
  await assert.rejects(second, /not confirmed/);
  assert.equal(bridge.handle({ token, resource: 'player', method: 'GET' }), null);
});

test('speech synthesizer uses only a mock fetch and short replies', async () => {
  const calls = [];
  const audio = new Uint8Array([1, 2, 3]);
  const synth = new SpeechSynthesizer({ apiKey: 'test-only', fetchImpl: async (url, options) => {
    calls.push({ url, options });
    return { ok: true, body: { getReader: () => ({
      read: (() => { let done = false; return async () => done ? { done: true } : (done = true, { done: false, value: audio }); })(),
      releaseLock() {}, cancel: async () => {},
    }) } };
  } });
  await assert.rejects(synth.synthesize('   '), /short/);
  await assert.rejects(synth.synthesize('First sentence. Second sentence. Third sentence.'), /at most two/);
  assert.equal(calls.length, 0);
  const controller = new AbortController(); controller.abort();
  await assert.rejects(synth.synthesize('Hello.', { signal: controller.signal }), /failed/);
  assert.equal(calls.length, 0);
  assert.deepEqual(await synth.synthesize('Got it.'), Buffer.from(audio));
  assert.deepEqual(await synth.synthesize('Got it.'), Buffer.from(audio));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.openai.com/v1/audio/speech');
  assert.equal(JSON.parse(calls[0].options.body).input, 'Got it.');
});
