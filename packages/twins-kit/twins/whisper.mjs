import { startTwinServer } from './http.mjs';

export async function startWhisperTwin() {
  const calls = [];
  let reply;
  const server = await startTwinServer(req => {
    if (req.method !== 'POST' || req.path.split('?')[0] !== '/v1/audio/transcriptions') {
      return { status: 404, body: { error: { message: 'whisper twin: no route ' + req.path } } };
    }
    calls.push({ bytes: req.rawBody.length, contentType: req.headers.get('content-type') || '' });
    const result = typeof reply === 'function' ? reply(calls.length) : reply;
    const transcript = result ?? { text: 'Hello class.', duration: 5, segments: [{ start: 0, end: 4, text: 'Hello class.' }] };
    return { status: 200, body: { task: 'transcribe', language: 'english', ...transcript } };
  });
  return { ...server, calls: () => calls.slice(), respondWith(value) { reply = value; },
    reset() { calls.length = 0; reply = undefined; } };
}
