'use strict';
const { randomBytes, randomUUID } = require('node:crypto');

// The page is fetched by Recall's Output Media browser, never by an agent UI tool.
const PLAYER = `<!doctype html><meta charset="utf-8"><title>Apollo voice</title>
<body style="background:#111;color:#ddd;font:24px sans-serif">Apollo — AI-generated voice
<script>
let stopped=false;
async function run(){
 while(!stopped){
  try{
   const response=await fetch('audio',{cache:'no-store'});
   if(!response.ok){stopped=true;break;}
   const clip=await response.json();
   if(clip.id){
    const audio=new Audio('data:audio/mpeg;base64,'+clip.data);
    let ended=false;
    try{await new Promise((resolve,reject)=>{audio.onended=()=>{ended=true;resolve()};audio.onerror=reject;audio.play().catch(reject)});}catch{}
    await fetch('receipt',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:clip.id,played:ended})});
   }
  }catch{}
  await new Promise(r=>setTimeout(r,200));
 }
}
run();
</script>`;

class MediaBridge {
  constructor({ publicBaseUrl, clock = () => Date.now() } = {}) {
    const url = new URL(publicBaseUrl);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
      throw new Error('Public origin must be an HTTPS origin.');
    }
    this.token = randomBytes(32).toString('hex');
    this.url = `${url.origin}/api/plugins/orbit-apollo-live/media/${this.token}/player`;
    this.clock = clock;
    this.expiresAt = clock() + 12 * 60 * 60 * 1000;
    this.closed = false;
    this.clips = new Map();
  }

  enqueueAudio(bytes, { signal } = {}) {
    if (this.closed || signal?.aborted || !Buffer.isBuffer(bytes) || bytes.length > 2_000_000 || !bytes.length) {
      return Promise.reject(new Error('Audio unavailable'));
    }
    if (this.clips.size >= 3) return Promise.reject(new Error('Voice queue is full'));
    return new Promise((resolve, reject) => {
      const id = randomUUID();
      const finish = (played) => {
        clearTimeout(timer); signal?.removeEventListener('abort', abort); this.clips.delete(id);
        if (played) resolve({ confirmed: true, clipId: id });
        else reject(new Error('Voice playback was not confirmed'));
      };
      const abort = () => finish(false);
      const timer = setTimeout(abort, 30_000);
      this.clips.set(id, { id, data: bytes.toString('base64'), delivered: false, finish });
      signal?.addEventListener('abort', abort, { once: true });
    });
  }

  handle({ token, resource, method, body }) {
    if (this.closed || this.clock() >= this.expiresAt || token !== this.token) return null;
    if (method === 'GET' && resource === 'player') return { authorized: true, type: 'text/html', body: PLAYER };
    if (method === 'GET' && resource === 'audio') {
      const clip = [...this.clips.values()].find(c => !c.delivered);
      if (clip) clip.delivered = true;
      return { authorized: true, body: JSON.stringify(clip ? { id: clip.id, data: clip.data } : {}) };
    }
    if (method === 'POST' && resource === 'receipt' && Buffer.isBuffer(body)) {
      const receipt = JSON.parse(body.toString('utf8'));
      const clip = this.clips.get(receipt.id);
      if (!clip?.delivered) return null;
      clip.finish(receipt.played === true);
      return { authorized: true, body: '{"received":true}' };
    }
    return null;
  }

  close() { this.closed = true; for (const clip of [...this.clips.values()]) clip.finish(false); }
}

class SpeechSynthesizer {
  constructor({ apiKey, fetchImpl = fetch }) { this.apiKey = apiKey; this.fetch = fetchImpl; this.cache = new Map(); }
  async synthesize(text, { signal } = {}) {
    if (typeof text !== 'string' || !text.trim() || text.length > 500) throw new Error('Voice replies must be short.');
    if ((text.match(/[^.!?]+[.!?]+|[^.!?]+$/g) || []).filter(s => s.trim()).length > 2) {
      throw new Error('Voice replies may contain at most two sentences. Use meeting chat for longer replies.');
    }
    const short = text.trim();
    if (this.cache.has(short)) return this.cache.get(short);
    const controller = new AbortController();
    const abort = () => controller.abort();
    const timer = setTimeout(abort, 15_000);
    signal?.addEventListener('abort', abort, { once: true });
    try {
      if (signal?.aborted) throw new Error('Cancelled');
      const response = await this.fetch('https://api.openai.com/v1/audio/speech', { method: 'POST', redirect: 'error',
        signal: controller.signal, headers: { Authorization: `Bearer ${this.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-4o-mini-tts', voice: 'marin', input: short, response_format: 'mp3' }) });
      if (!response.ok) throw new Error('Speech failed');
      const reader = response.body.getReader(); const chunks = []; let count = 0;
      try {
        while (true) { const { done, value } = await reader.read(); if (done) break;
          count += value.byteLength; if (count > 2_000_000) throw new Error('Speech too large'); chunks.push(value); }
      } catch (error) { await reader.cancel().catch(() => {}); throw error; }
      finally { reader.releaseLock(); }
      const audio = Buffer.concat(chunks);
      if (!audio.length || controller.signal.aborted) throw new Error('Speech unavailable');
      if (['Got it.', 'I need a little more detail.'].includes(short)) this.cache.set(short, audio);
      return audio;
    } catch { throw new Error('Speech generation failed'); }
    finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
  }
}
module.exports = { MediaBridge, SpeechSynthesizer };
