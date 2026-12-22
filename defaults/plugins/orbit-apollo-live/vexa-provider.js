'use strict';

const MAX_RESPONSE_BYTES = 1_048_576;
const MAX_SEGMENTS = 2_000;
const MAX_SEGMENT_TEXT = 4_000;
const MEET_CODE = /^[a-z]{3}-[a-z]{4}-[a-z]{3}$/i;

function gatewayUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError('Invalid Vexa gateway URL'); }
  if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new TypeError('Invalid Vexa gateway URL');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new TypeError('Invalid Vexa gateway URL');
  }
  if (url.protocol === 'http:') {
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
    const octets = host.split('.').map(Number);
    const privateV4 = octets.length === 4 && octets.every((n) => Number.isInteger(n) && n >= 0 && n <= 255) &&
      (octets[0] === 10 || octets[0] === 127 ||
        (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
        (octets[0] === 192 && octets[1] === 168) ||
        (octets[0] === 169 && octets[1] === 254));
    const privateV6 = host === '::1' || /^f[cd][0-9a-f:]+$/i.test(host) || /^fe[89ab][0-9a-f:]+$/i.test(host);
    if (host !== 'localhost' && !privateV4 && !privateV6) {
      throw new TypeError('HTTP Vexa gateway must use a local or private address');
    }
  }
  return url.origin;
}

function meetId(value) {
  let url;
  try { url = new URL(value); } catch { throw new TypeError('Invalid Google Meet URL'); }
  if (url.protocol !== 'https:' || url.hostname !== 'meet.google.com' || url.port ||
      url.username || url.password || url.search || url.hash) throw new TypeError('Invalid Google Meet URL');
  const code = url.pathname.slice(1);
  if (!MEET_CODE.test(code)) throw new TypeError('Invalid Google Meet URL');
  return code.toLowerCase();
}

function timeSeconds(segment, preferred, legacy) {
  const value = segment[preferred] ?? segment[legacy];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function recordId(value) {
  if (Number.isSafeInteger(value) && value > 0) return String(value);
  if (typeof value === 'string' && value.trim() && value.length <= 100) return value.trim();
  return null;
}

function normalizedSegment(segment, meetingId) {
  if (!segment || typeof segment !== 'object' || Array.isArray(segment) ||
      typeof segment.text !== 'string' || segment.text.length > MAX_SEGMENT_TEXT) return null;
  const start = timeSeconds(segment, 'start', 'start_time');
  const end = timeSeconds(segment, 'end', 'end_time');
  if (start === null || end === null || end < start ||
      !Number.isSafeInteger(Math.round(start * 1000)) ||
      !Number.isSafeInteger(Math.round(end * 1000))) return null;
  const speaker = typeof segment.speaker === 'string' ? segment.speaker.trim().slice(0, 100) : '';
  const providerId = segment.segment_id ?? segment.id;
  const id = typeof providerId === 'string' && providerId.trim()
    ? providerId.trim().slice(0, 200)
    : `legacy:${meetingId}:${start}:${speaker.toLowerCase()}`;
  return { id, text: segment.text, isFinal: segment.completed === true,
    speakerId: speaker ? `unverified:${speaker.toLowerCase()}` : null,
    speakerLabel: speaker || null, audioSource: 'unknown',
    startMs: Math.round(start * 1000), endMs: Math.round(end * 1000) };
}

async function readJson(response) {
  const length = Number(response.headers?.get?.('content-length'));
  if (Number.isFinite(length) && length > MAX_RESPONSE_BYTES) throw new Error('Vexa response too large');
  let raw;
  if (response.body?.getReader) {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_RESPONSE_BYTES) throw new Error('Vexa response too large');
        chunks.push(value);
      }
    } catch (error) {
      await reader.cancel().catch(() => {});
      throw error;
    } finally { reader.releaseLock(); }
    raw = new TextDecoder().decode(Buffer.concat(chunks));
  } else {
    raw = await response.text();
    if (Buffer.byteLength(raw) > MAX_RESPONSE_BYTES) throw new Error('Vexa response too large');
  }
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { throw new Error('Invalid Vexa response'); }
}

class VexaProvider {
  constructor({ baseUrl, apiKey, fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
    if (typeof apiKey !== 'string' || !apiKey.trim()) throw new TypeError('Vexa API key is required');
    if (typeof fetchImpl !== 'function') throw new TypeError('fetchImpl must be a function');
    if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 60_000) {
      throw new TypeError('timeoutMs must be a positive bounded integer');
    }
    this.baseUrl = gatewayUrl(baseUrl);
    this.apiKey = apiKey.trim();
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.meetingId = null;
    this.meetingRowId = null;
    this.attemptedMeetingId = null;
    this.state = 'idle';
    this.admission = 'unknown';
    this.termination = null;
    this.leaveRequested = false;
    this.capabilities = Object.freeze({ transcript: true, status: true, speak: false,
      postChat: false, participantEvents: false, attendance: false, deleteData: true });
  }

  get status() {
    return { state: this.state, admission: this.admission,
      platform: this.attemptedMeetingId ? 'google_meet' : null,
      nativeMeetingId: this.attemptedMeetingId, confirmedHandle: Boolean(this.meetingId),
      meetingRowId: this.meetingRowId,
      termination: this.termination,
      capabilities: this.capabilities };
  }

  async request(method, path, body) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
        method, redirect: 'error', signal: controller.signal,
        headers: { 'X-API-Key': this.apiKey, 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      if (!response || typeof response.status !== 'number') throw new Error('Invalid Vexa response');
      if (response.status < 200 || response.status >= 300) {
        const error = new Error(`Vexa ${method} failed (HTTP ${response.status})`);
        error.status = response.status;
        throw error;
      }
      return await readJson(response);
    } finally { clearTimeout(timer); }
  }

  async join(meetingUrl) {
    if (this.state !== 'idle') throw new Error('Vexa join already attempted');
    const id = meetId(meetingUrl);
    this.attemptedMeetingId = id;
    this.state = 'joining';
    try {
      const created = await this.request('POST', '/bots', { platform: 'google_meet', native_meeting_id: id,
        bot_name: 'Apollo (Sivants)', recording_enabled: false });
      this.meetingRowId = recordId(created?.id ?? created?.meeting_id);
      this.meetingId = id;
      this.state = 'requested';
      return this.status;
    } catch (error) {
      if (typeof error.status === 'number' && error.status >= 400 && error.status < 500) {
        this.state = 'join_rejected';
        throw new Error(`Vexa join rejected (HTTP ${error.status})`);
      }
      this.state = 'join_outcome_unknown';
      throw new Error('Vexa join failed; outcome may be unknown');
    }
  }

  restore(meetingUrl, { meetingRowId = null } = {}) {
    if (this.state !== 'idle') throw new Error('Vexa session already initialized');
    this.attemptedMeetingId = meetId(meetingUrl);
    this.meetingRowId = recordId(meetingRowId);
    this.state = 'recovery-required';
    return this.status;
  }

  async poll() {
    if (!this.meetingId) throw new Error('No confirmed Vexa session handle');
    let data;
    try { data = await this.request('GET', `/transcripts/google_meet/${this.meetingId}`); }
    catch { throw new Error('Vexa transcript poll failed'); }
    if (!data || typeof data !== 'object' || !Array.isArray(data.segments) ||
        data.segments.length > MAX_SEGMENTS) throw new Error('Invalid Vexa transcript shape');
    if (typeof data.status === 'string') {
      if (data.status === 'active') this.admission = 'admitted';
      if (data.status === 'failed' || data.status === 'completed') {
        this.state = data.status;
        this.termination = this.leaveRequested ? 'deliberate' : 'unexpected';
      }
    }
    return data.segments.map((segment) => normalizedSegment(segment, this.meetingId)).filter(Boolean);
  }

  async leave() {
    if (this.state === 'join_rejected') {
      this.state = 'not_started';
      return this.status;
    }
    const id = this.meetingId ||
      (['join_outcome_unknown', 'recovery-required'].includes(this.state) ? this.attemptedMeetingId : null);
    if (!id) throw new Error('No Vexa meeting to stop');
    try { await this.request('DELETE', `/bots/google_meet/${id}`); }
    catch { throw new Error('Vexa leave failed; session handle retained for retry'); }
    this.leaveRequested = true;
    this.state = 'stopping';
    return this.status;
  }

  async checkStopped() {
    if (this.state === 'not_started' || this.state === 'stopped') return true;
    const id = this.meetingId || this.attemptedMeetingId;
    if (!id) return false;
    try {
      const bots = await this.request('GET', '/bots/status');
      if (!bots || typeof bots !== 'object' || !Array.isArray(bots.running_bots)) {
        this.termination = 'unknown';
        return false;
      }
      const lists = [bots.running_bots];
      if (bots.running !== undefined) {
        if (!Array.isArray(bots.running)) { this.termination = 'unknown'; return false; }
        lists.push(bots.running);
      }
      for (const list of lists) {
        if (list.some((bot) => !bot || typeof bot !== 'object' ||
            typeof bot.platform !== 'string' || typeof bot.native_meeting_id !== 'string' ||
            (bot.platform === 'google_meet' && bot.native_meeting_id === id))) {
          this.termination = 'unknown';
          return false;
        }
      }
      // A requested bot can be queued before a container appears in /bots/status.
      // Require the meeting record to be terminal as well as absent from both lists.
      const meeting = await this.request('GET', `/transcripts/google_meet/${id}`);
      if (!meeting || !this.meetingRowId ||
          recordId(meeting.id ?? meeting.meeting_id) !== this.meetingRowId ||
          (meeting.status !== 'completed' && meeting.status !== 'failed')) {
        this.termination = 'unknown';
        return false;
      }
      this.state = 'stopped';
      this.termination = this.leaveRequested ? 'deliberate' : 'unexpected';
      return true;
    } catch {
      this.termination = 'unknown';
      return false;
    }
  }

  async sendChat() { throw new Error('Vexa in-meeting chat sending is unavailable'); }

  async speak() { throw new Error('Vexa voice output is unavailable'); }

  async deleteData() {
    if (!this.meetingRowId || this.state !== 'stopped') {
      throw new Error('Vexa artifact deletion requires a verified stopped meeting');
    }
    const id = this.meetingId || this.attemptedMeetingId;
    if (!id) throw new Error('No Vexa meeting to delete');
    try { await this.request('DELETE', `/meetings/google_meet/${id}`); }
    catch { throw new Error('Vexa meeting artifact deletion failed'); }
    return { deleted: true, scope: 'primary-storage', backups: 'operator-retention' };
  }
}

module.exports = { VexaProvider };
