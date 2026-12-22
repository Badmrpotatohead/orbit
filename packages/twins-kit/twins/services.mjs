import { createEmulator } from 'emulate';
import { startWhisperTwin } from './whisper.mjs';

export async function startTwins({ buckets = [] } = {}) {
  const resources = [];
  const close = () => Promise.all(resources.map(resource => resource.close()));
  async function start(service) {
    const resource = await createEmulator({ service, hostname: '127.0.0.1', port: 0 });
    resources.push(resource);
    if (!['localhost', '127.0.0.1'].includes(new URL(resource.url).hostname)) {
      throw new Error('Emulator must advertise a loopback URL');
    }
    return resource;
  }
  let resend, aws, ai, whisper;
  async function createBuckets() {
    for (const bucket of buckets) {
      const response = await fetch(aws.url + '/' + encodeURIComponent(bucket), { method: 'PUT' });
      if (!response.ok) throw new Error('Could not create test bucket ' + bucket + ': ' + response.status);
    }
  }
  try {
    resend = await start('resend');
    aws = await start('aws');
    ai = await start('ai');
    whisper = await startWhisperTwin();
    resources.push(whisper);
    await createBuckets();
  } catch (error) {
    await close();
    throw error;
  }

  const twins = {
    resend, aws, ai, whisper,
    // Hostname -> twin, consumed by net-redirect.mjs (in this process and the worker).
    hostMap: {
      'api.resend.com': resend.url,
      's3.amazonaws.com': aws.url,
      '.s3.amazonaws.com': aws.url,
      '.r2.cloudflarestorage.com': aws.url,
      'api.anthropic.com': ai.url,
      'api.openai.com': whisper.url,
    },
    async emails() {
      const r = await fetch(`${resend.url}/emails`, { headers: { authorization: 'Bearer re_e2e' } });
      const body = await r.json();
      return (body.data || []).slice().reverse();
    },
    async emailsTo(address) {
      return (await twins.emails()).filter((e) => (e.to || []).map((t) => t.toLowerCase()).includes(address.toLowerCase()));
    },
    async aiCalls() { return (await fetch(`${ai.url}/_ai/calls`)).json(); },
    async setAiRules(rules) {
      const r = await fetch(`${ai.url}/_ai/rules`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rules }) });
      if (!r.ok) throw new Error('setAiRules failed: ' + (await r.text()));
    },
    async getObject(bucket, key) {
      const r = await fetch(`${aws.url}/${bucket}/${key.split('/').map(encodeURIComponent).join('/')}`);
      return r.ok ? Buffer.from(await r.arrayBuffer()) : null;
    },
    async reset() {
      resend.reset(); aws.reset(); whisper.reset();
      await fetch(`${ai.url}/_ai/reset`, { method: 'POST' });
      await createBuckets();
    },
    close,
  };
  return twins;
}
