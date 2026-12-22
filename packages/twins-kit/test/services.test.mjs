import '../register.mjs';
import test from 'node:test';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { startTwins } from '../twins/services.mjs';

async function roundTrip() {
  const twins = await startTwins({ buckets: ['lessons'] });
  const previous = process.env.E2E_TWINS;
  try {
    process.env.E2E_TWINS = JSON.stringify(twins.hostMap);
    const sent = await fetch('https://api.resend.com/emails', {
      method: 'POST', headers: { authorization: 'Bearer re_e2e', 'content-type': 'application/json' },
      body: JSON.stringify({ from: 'teacher@example.test', to: ['student@example.test'], subject: 'Booked', text: 'See you soon' }),
    });
    assert.ok(sent.ok, await sent.text());
    assert.deepEqual((await twins.emailsTo('Student@example.test')).map(email => email.subject), ['Booked']);
    const uploaded = await fetch('https://lessons.account.r2.cloudflarestorage.com/recording', { method: 'PUT', body: 'sound' });
    assert.ok(uploaded.ok, await uploaded.text());
    assert.equal((await twins.getObject('lessons', 'recording')).toString(), 'sound');
    await twins.setAiRules([{ id: 'lesson', match: { textContains: 'Summarize lesson' },
      reply: [{ type: 'text', text: 'Footwork' }] }]);
    const summary = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'sk-ant-e2e', 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'claude-test', max_tokens: 50, messages: [{ role: 'user', content: 'Summarize lesson' }] }),
    });
    assert.equal((await summary.json()).content[0].text, 'Footwork');
    twins.whisper.respondWith({ text: 'Lesson one' });
    const transcript = await fetch('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', body: 'sound' });
    assert.equal((await transcript.json()).text, 'Lesson one');
    assert.equal(twins.whisper.calls()[0].bytes, 5);
  } finally {
    if (previous === undefined) delete process.env.E2E_TWINS;
    else process.env.E2E_TWINS = previous;
    await twins.close();
  }
}

// Electron's older Node can run the test driver. Run the same assertions and
// the network preload under the package's supported Node for emulate's AWS twin.
if (process.argv.includes('--round-trip')) {
  await roundTrip();
} else {
  test('a sent email is visible in Resend and an R2 upload can be read back', async () => {
    if (zlib.zstdDecompressSync) return roundTrip();
    const register = new URL('../register.mjs', import.meta.url).href;
    await promisify(execFile)('node', ['--import', register, fileURLToPath(import.meta.url), '--round-trip'],
      { windowsHide: true, timeout: 30000 });
  });
}
