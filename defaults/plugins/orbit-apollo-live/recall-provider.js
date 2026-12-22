'use strict';

const { createHmac, timingSafeEqual } = require('node:crypto');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_RESPONSE_BYTES = 1_048_576;
const MAX_EVENT_BYTES = 131_072;
const MAX_QUEUE = 2_000;
const MAX_TEXT = 4_000;
const TERMINAL = new Set(['bot.done', 'bot.fatal']);
const ADMITTED = new Set(['bot.in_call_not_recording', 'bot.in_call_recording']);

function recallOrigin(value) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError('Invalid Recall region URL'); }
  if (url.protocol !== 'https:' || !/^(?:us-east-1|us-west-2|eu-central-1|ap-northeast-1)\.recall\.ai$/.test(url.hostname) ||
      url.port || url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new TypeError('Invalid Recall region URL');
  }
  return url.origin;
}

function meeting(value) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError('Invalid meeting URL'); }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash) throw new TypeError('Invalid meeting URL');
  if (url.hostname === 'meet.google.com' && !url.port && !url.search &&
      /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/i.test(url.pathname)) return { platform: 'google_meet', url: url.href };
  if ((url.hostname === 'teams.microsoft.com' || url.hostname === 'teams.live.com') && !url.port &&
      /^\/l\/meetup-join\/19(?:%3a|:)meeting_[^/]+(?:%40|@)thread\.v2(?:\/|$)/i.test(url.pathname)) {
    return { platform: 'microsoft_teams', url: url.href };
  }
  throw new TypeError('Only supported Google Meet and Microsoft Teams meeting URLs are allowed');
}

function endpoint(value) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError('A public Recall webhook endpoint is required'); }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.hash ||
      url.search || !publicHost(url.hostname)) {
    throw new TypeError('A public HTTPS Recall webhook endpoint is required');
  }
  return url.href;
}

function mediaPage(value) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError('Invalid Recall output media URL'); }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.hash ||
      !publicHost(url.hostname)) {
    throw new TypeError('Recall output media requires a public HTTPS page');
  }
  return url.href;
}

function publicHost(hostname) {
  return hostname !== 'localhost' && !hostname.endsWith('.localhost') &&
    !hostname.endsWith('.local') && !/^\d+\.\d+\.\d+\.\d+$/.test(hostname) &&
    !hostname.startsWith('[');
}

async function readJson(response) {
  const length = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(length) && length > MAX_RESPONSE_BYTES) throw new Error('Recall response exceeded limit');
  let raw;
  if (response.body?.getReader) {
    const reader = response.body.getReader();
    const parts = [];
    let bytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > MAX_RESPONSE_BYTES) throw new Error('Recall response exceeded limit');
        parts.push(value);
      }
    } catch (error) { await reader.cancel().catch(() => {}); throw error; }
    finally { reader.releaseLock(); }
    raw = new TextDecoder().decode(Buffer.concat(parts));
  } else {
    raw = await response.text();
    if (Buffer.byteLength(raw, 'utf8') > MAX_RESPONSE_BYTES) throw new Error('Recall response exceeded limit');
  }
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { throw new Error('Invalid Recall response'); }
}

function millis(value) {
  const seconds = value?.relative;
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return null;
  const result = Math.round(seconds * 1000);
  return Number.isSafeInteger(result) ? result : null;
}

function transcriptSegment(event, deliveryId) {
  const data = event?.data?.data;
  const botId = event?.data?.bot?.id;
  const recordingId = event?.data?.recording?.id;
  if (!data || !UUID.test(botId || '') || !UUID.test(recordingId || '') || !Array.isArray(data.words) ||
      !data.words.length || data.words.length > 1_000) return null;
  const first = data.words[0];
  const last = data.words[data.words.length - 1];
  const startMs = millis(first?.start_timestamp);
  const endMs = millis(last?.end_timestamp || last?.start_timestamp);
  if (startMs === null || endMs === null || endMs < startMs ||
      !data.words.every(word => typeof word?.text === 'string')) return null;
  const text = data.words.map(word => word.text).join(' ').trim();
  if (!text || text.length > MAX_TEXT) return null;
  const participant = data.participant;
  const participantId = Number.isSafeInteger(participant?.id) && participant.id >= 0 ? participant.id : null;
  const label = typeof participant?.name === 'string' ? participant.name.slice(0, 100) : null;
  const id = `${recordingId}:${deliveryId}`;
  return { id, text, isFinal: true, speakerId: participantId === null ? null : `recall:${recordingId}:${participantId}`,
    speakerLabel: label, speakerIdentity: 'provider_participant_id',
    isHost: participant?.is_host === true, audioSource: 'unknown', startMs, endMs };
}

class RecallProvider {
  constructor({ baseUrl, apiKey, realtimeEndpointUrl, verificationSecret, legacyDashboardSecret,
    mediaPageUrl, synthesizeSpeech, enqueueAudio, fetchImpl = fetch, now = Date.now,
    timeoutMs = 10_000 } = {}) {
    if (typeof apiKey !== 'string' || !apiKey.trim()) throw new TypeError('Recall API key is required');
    if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60_000) throw new TypeError('Invalid Recall timeout');
    this.baseUrl = recallOrigin(baseUrl);
    this.apiKey = apiKey.trim();
    this.realtimeEndpointUrl = realtimeEndpointUrl ? endpoint(realtimeEndpointUrl) : null;
    this.verificationSecret = typeof verificationSecret === 'string' && /^whsec_[A-Za-z0-9+/=]+$/.test(verificationSecret)
      ? verificationSecret : null;
    this.legacyDashboardSecret = typeof legacyDashboardSecret === 'string' &&
      /^whsec_[A-Za-z0-9+/=]+$/.test(legacyDashboardSecret) ? legacyDashboardSecret : null;
    this.mediaPageUrl = mediaPageUrl ? mediaPage(mediaPageUrl) : null;
    this.synthesizeSpeech = typeof synthesizeSpeech === 'function' ? synthesizeSpeech : null;
    this.enqueueAudio = typeof enqueueAudio === 'function' ? enqueueAudio : null;
    if (typeof now !== 'function') throw new TypeError('Invalid Recall time source');
    this.now = now;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.botId = null;
    this.platform = null;
    this.meetingUrl = null;
    this.state = 'idle';
    this.admission = 'unknown';
    this.termination = null;
    this.leaveRequested = false;
    this.queue = [];
    this.seen = new Set();
    this.participants = new Map();
    this.capabilities = Object.freeze({ transcript: true, status: true,
      speak: Boolean(this.mediaPageUrl && this.synthesizeSpeech && this.enqueueAudio),
      postChat: true, participantEvents: true, attendance: false, deleteData: true,
      requiresVerifiedRealtimeIngress: true });
  }

  get status() {
    return { state: this.state, admission: this.admission, platform: this.platform,
      botId: this.botId, confirmedHandle: Boolean(this.botId), termination: this.termination,
      participants: [...this.participants.values()], capabilities: this.capabilities };
  }

  async request(method, path, body, { signal } = {}) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal?.aborted) abort();
    else signal?.addEventListener?.('abort', abort, { once: true });
    const timer = setTimeout(abort, this.timeoutMs);
    try {
      if (controller.signal.aborted) throw new Error('Recall request cancelled');
      const response = await this.fetchImpl(`${this.baseUrl}/api/v1${path}`, {
        method, redirect: 'error', signal: controller.signal,
        headers: { Authorization: this.apiKey, Accept: 'application/json', 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response || typeof response.status !== 'number' || response.status < 200 || response.status >= 300) {
        const error = new Error('Recall API request failed');
        error.status = response?.status;
        throw error;
      }
      return await readJson(response);
    } finally { clearTimeout(timer); signal?.removeEventListener?.('abort', abort); }
  }

  async join(meetingUrl) {
    if (this.state !== 'idle') throw new Error('Recall join already attempted');
    const parsed = meeting(meetingUrl);
    if (!this.realtimeEndpointUrl || !this.verificationSecret) {
      throw new Error('Recall requires a public signed realtime webhook endpoint before joining');
    }
    this.platform = parsed.platform;
    this.meetingUrl = parsed.url;
    this.state = 'joining';
    try {
      const created = await this.request('POST', '/bot/', { meeting_url: parsed.url, bot_name: 'Apollo (Sivants)',
        ...(this.mediaPageUrl ? { output_media: { camera: { kind: 'webpage',
          config: { url: this.mediaPageUrl } } } } : {}),
        recording_config: { transcript: { provider: { recallai_streaming: {
          mode: 'prioritize_low_latency', language_code: 'en' } },
        diarization: { use_separate_streams_when_available: true } },
        realtime_endpoints: [{ type: 'webhook', url: this.realtimeEndpointUrl,
          events: ['transcript.data', 'participant_events.join', 'participant_events.leave'] }],
        video_mixed_mp4: null, participant_events: {} } });
      if (!UUID.test(created?.id || '')) throw new Error('Recall join did not return a valid bot ID');
      this.botId = created.id;
      this.state = 'requested';
      return this.status;
    } catch (error) {
      this.state = typeof error.status === 'number' && error.status >= 400 && error.status < 500
        ? 'join_rejected' : 'join_outcome_unknown';
      throw new Error(this.state === 'join_rejected' ? 'Recall join rejected' : 'Recall join outcome unknown');
    }
  }

  restore(meetingUrl, { botId = null } = {}) {
    if (this.state !== 'idle') throw new Error('Recall session already initialized');
    const parsed = meeting(meetingUrl);
    this.platform = parsed.platform;
    this.meetingUrl = parsed.url;
    this.botId = UUID.test(botId || '') ? botId : null;
    this.state = 'recovery-required';
    return this.status;
  }

  ingestWebhook(rawBody, headers = {}) {
    const payload = Buffer.isBuffer(rawBody) ? rawBody :
      typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : null;
    if (!this.verificationSecret || !payload || payload.length > MAX_EVENT_BYTES) throw new Error('Recall event rejected');
    const header = name => headers[name] ?? headers[name.toLowerCase()] ?? headers[name.toUpperCase()];
    const legacy = Boolean(header('svix-id') || header('svix-signature'));
    const signingSecret = legacy ? this.legacyDashboardSecret : this.verificationSecret;
    const prefix = legacy ? 'svix' : 'webhook';
    const id = header(`${prefix}-id`);
    const timestamp = header(`${prefix}-timestamp`);
    const signature = header(`${prefix}-signature`);
    if (typeof id !== 'string' || !id || id.length > 200 || typeof timestamp !== 'string' ||
        !/^\d{10}$/.test(timestamp) || Math.abs(this.now() / 1000 - Number(timestamp)) > 300 ||
        typeof signature !== 'string' || signature.length > 1000 || !signingSecret) throw new Error('Recall event rejected');
    const secret = Buffer.from(signingSecret.slice(6), 'base64');
    const expected = createHmac('sha256', secret).update(`${id}.${timestamp}.`).update(payload).digest();
    if (!signature.split(' ').some(item => {
      const [version, encoded] = item.split(',');
      if (version !== 'v1' || !encoded) return false;
      const received = Buffer.from(encoded, 'base64');
      return received.length === expected.length && timingSafeEqual(received, expected);
    })) throw new Error('Recall event rejected');
    let event;
    try { event = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)); }
    catch { throw new Error('Recall event rejected'); }
    if (!event || typeof event !== 'object' || event.data?.bot?.id !== this.botId || !this.botId) {
      throw new Error('Recall event rejected');
    }
    if (this.seen.has(id)) return false;
    if (event.event === 'transcript.data') {
      const segment = transcriptSegment(event, id);
      if (!segment || this.queue.length >= MAX_QUEUE) throw new Error('Recall transcript event rejected');
      this.queue.push(segment);
      if (segment.speakerId) this.participants.set(segment.speakerId, {
        id: segment.speakerId, name: segment.speakerLabel, isHost: segment.isHost,
        source: 'transcript', presence: 'unknown' });
    } else if (TERMINAL.has(event.event)) {
      this.state = event.event.slice(4);
      this.termination = this.leaveRequested ? 'deliberate' : 'unexpected';
    } else if (ADMITTED.has(event.event)) {
      this.admission = 'admitted';
      this.state = 'active';
    } else if (event.event === 'participant_events.join' || event.event === 'participant_events.leave') {
      const participant = event.data?.data?.participant;
      const recordingId = event.data?.recording?.id;
      if (UUID.test(recordingId || '') && Number.isSafeInteger(participant?.id) && participant.id >= 0) {
        const key = `recall:${recordingId}:${participant.id}`;
        this.participants.set(key, { id: key, name: typeof participant.name === 'string' ? participant.name.slice(0, 100) : null,
          isHost: participant.is_host === true, source: 'provider_event',
          presence: event.event === 'participant_events.join' ? 'joined' : 'left' });
      }
    }
    if (this.seen.size >= 10_000) this.seen.clear();
    this.seen.add(id);
    return true;
  }

  async poll() {
    if (!this.botId) throw new Error('Recall has no confirmed bot handle');
    await this.refreshStatus();
    return this.queue.splice(0);
  }

  async refreshStatus() {
    // Lifecycle webhooks are separate from transcript delivery. Bound this
    // fallback to two reads per minute without treating silence as closure.
    if (this.termination) return this.status;
    if (this.statusRefresh) return this.statusRefresh;
    if (this.nextStatusCheck !== undefined && this.now() < this.nextStatusCheck) return this.status;
    this.nextStatusCheck = this.now() + 30_000;
    this.statusRefresh = this.checkStopped().then(() => this.status);
    try { return await this.statusRefresh; }
    finally { this.statusRefresh = null; }
  }

  async leave() {
    if (this.state === 'join_rejected') { this.state = 'not_started'; return this.status; }
    if (this.state === 'done' || this.state === 'fatal') return this.status;
    if (!this.botId) throw new Error('Recall bot ID is unknown; remove bot manually');
    // A completed meeting can outlive its webhook delivery. Confirm terminal
    // provider state before asking an already-ended bot to leave again.
    if (await this.checkStopped()) return this.status;
    try { await this.request('POST', `/bot/${this.botId}/leave_call/`); }
    catch { throw new Error('Recall leave failed; bot handle retained for retry'); }
    this.leaveRequested = true;
    this.state = 'stopping';
    return this.status;
  }

  async checkStopped() {
    if (this.state === 'not_started') return true;
    if (!this.botId) return false;
    if (this.termination && (this.state === 'done' || this.state === 'fatal')) return true;
    // Only an authoritative terminal status for this exact bot confirms closure.
    try {
      const bot = await this.request('GET', `/bot/${this.botId}/`);
      if (bot?.id !== this.botId || !Array.isArray(bot.status_changes)) return false;
      const latest = bot.status_changes.at(-1)?.code;
      if (latest !== 'done' && latest !== 'fatal') return false;
      this.state = latest;
      this.termination = this.leaveRequested ? 'deliberate' : 'unexpected';
      return true;
    } catch { return false; }
  }

  async sendChat(text, { signal } = {}) {
    if (!this.botId || this.state !== 'active' || typeof text !== 'string' || !text.trim() || text.length > 4096) {
      throw new Error('Recall chat is unavailable for this bot');
    }
    try { await this.request('POST', `/bot/${this.botId}/send_chat_message/`, { to: 'everyone', message: text, pin: false }, { signal }); }
    catch { throw new Error('Recall chat delivery failed or is unconfirmed'); }
    return { accepted: true, delivered: false };
  }

  async speak(text, { signal } = {}) {
    if (!this.capabilities.speak || !this.botId || this.state !== 'active' ||
        typeof text !== 'string' || !text.trim() || text.length > 4_000 || signal?.aborted) {
      throw new Error('Recall voice output is unavailable for this bot');
    }
    let mp3;
    try {
      mp3 = await this.synthesizeSpeech(text, { signal });
      if (!Buffer.isBuffer(mp3) || mp3.length < 1 || mp3.length > 1_300_000 || signal?.aborted) {
        throw new Error('Invalid synthesized audio');
      }
      const result = await this.enqueueAudio(mp3, { botId: this.botId, signal });
      return { accepted: true, played: result?.confirmed === true, confirmed: result?.confirmed === true,
        clipId: typeof result?.clipId === 'string' ? result.clipId : null };
    } catch { throw new Error('Recall voice output failed or is unconfirmed'); }
  }

  async deleteData() {
    if (!this.botId || !(await this.checkStopped())) throw new Error('Recall media deletion requires confirmed bot shutdown');
    try { await this.request('POST', `/bot/${this.botId}/delete_media/`); }
    catch { throw new Error('Recall media deletion failed'); }
    return { deleted: true, scope: 'recording-media', otherDataRetained: true };
  }
}

module.exports = { RecallProvider };
