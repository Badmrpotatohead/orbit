'use strict';
class ManagedProvider {
  constructor({ api, requestKey, maxSeconds = 7200, publicVoice = false }) {
    this.api = api; this.requestKey = requestKey; this.maxSeconds = maxSeconds;
    this.session = null; this.cursor = 0; this.participants = new Map();
    this.capabilities = { speak: false, postChat: false, deleteData: false };
    this.publicVoice = publicVoice; this.voiceSeen = new Set(); this.voiceQueue = []; this.voiceBusy = false; this.voiceError = null;
  }
  get status() {
    return { state: this.session?.state || 'idle', botId: this.session?.bot_id || null,
      meetingRowId: this.session?.id || null, confirmedHandle: !!this.session?.id,
      termination: !this.hasMore && (this.session?.stop_confirmed || this.session?.state === 'failed') ? 'deliberate' : null,
      participants: [...this.participants.values()], capabilities: this.capabilities,
      capture: this.session, publicVoice: { enabled: this.session?.public_voice === true,
        reply: this.session?.voice_reply, error: this.voiceError || this.session?.voice_reply?.error } };
  }
  async join(meetingUrl) {
    this.session = await this.api.meetingCapture('start', { meeting_url: meetingUrl,
      idempotency_key: this.requestKey, max_seconds: this.maxSeconds, public_voice: this.publicVoice });
    return this.status;
  }
  restore(_meetingUrl, { meetingRowId, requestKey } = {}) {
    this.session = { id: meetingRowId, state: 'recovery-required' };
    this.requestKey = requestKey || this.requestKey;
  }
  async recover(meetingUrl) {
    if (!this.session?.id) await this.join(meetingUrl);
  }
  async poll() {
    const value = await this.api.meetingCapture('events', { id: this.session.id, after: this.cursor });
    if (!Array.isArray(value.segments) || !Number.isSafeInteger(value.cursor) || value.cursor < this.cursor) throw new Error('Invalid managed transcript response');
    this.session = value.session; this.cursor = value.cursor; this.hasMore = value.has_more === true;
    if (this.session.public_voice && this.session.state === 'active' && !this.session.stop_requested) {
      for (const segment of value.segments) {
        if (!segment.isFinal || !/^(?:hey\s+)?apollo[\s,:]/i.test(segment.text || '') ||
            /^apollo\b/i.test(segment.speakerLabel || '') || this.voiceSeen.has(segment.id)) continue;
        this.voiceSeen.add(segment.id);
        segment.publicVoiceHandled = true;
        this.voiceQueue.push(segment.id);
      }
      void this.drainVoice();
    }
    for (const s of value.segments) if (s.speakerId) this.participants.set(s.speakerId, {
      id: s.speakerId, name: s.speakerLabel, isHost: s.isHost === true, presence: 'unknown' });
    return value.segments;
  }
  async drainVoice() {
    if (this.voiceBusy) return;
    this.voiceBusy = true;
    try {
      while (this.voiceQueue.length && this.session?.public_voice && this.session.state === 'active' && !this.session.stop_requested) {
        const segmentId = this.voiceQueue.shift();
        try {
          const result = await this.api.meetingCapture('voice', { id: this.session.id, segment_id: segmentId });
          this.voiceError = result.error || null;
        } catch (error) {
          // Do not automatically repeat uncertain paid requests.
          this.voiceError = error.message || 'Public voice failed.';
        }
      }
    } finally { this.voiceBusy = false; }
  }
  async disableVoice() {
    await this.api.meetingCapture('disableVoice', { id: this.session.id });
    this.session.public_voice = false; this.voiceQueue = [];
  }
  async leave() {
    this.voiceQueue = [];
    this.session = await this.api.meetingCapture('stop', { id: this.session.id });
    return this.status;
  }
  async checkStopped() {
    this.session = await this.api.meetingCapture('get', { id: this.session.id });
    return this.session.stop_confirmed === true || this.session.state === 'failed';
  }
}
function captureStatus(data) {
  const c = data?.capture;
  if (!c || c.mode !== 'managed') throw new Error('Managed capture status is unavailable.');
  const configured = c.transcript_delivery === true && Number.isFinite(c.included_seconds) && Number.isFinite(c.remaining_seconds);
  return { serviceAvailable: configured, account: { signedIn: true }, capture: c, publicVoice: data.public_voice,
    serviceMessage: c.reason ? c.reason.replaceAll('_', ' ') : c.paid_capture_configured === false
      ? 'Credit-funded capture is not configured on the service. Capture can only use remaining included time.'
      : c.allowed ? 'Sivants managed capture is available.' : 'Included capture is used up. Enable credits within your limit to continue.',
    entitlement: configured ? { scope: 'capture', subscriptionActive: true, joinAllowed: c.allowed === true,
      includedMinutes: c.included_seconds / 60, usedMinutes: (c.included_seconds - c.remaining_seconds) / 60,
      renewsAt: c.period_end, creditBalance: c.spendable_credits,
      meetingRate: Number.isFinite(c.credits_per_minute) ? { display: c.credits_per_minute + ' credits/minute' } : null,
      spend: { authorized: c.spending_enabled, limit: c.monthly_credit_limit,
        spentThisPeriod: c.credits_spent, reserved: c.credits_reserved, spentNow: c.credits_spent + c.credits_reserved },
    } : null };
}
module.exports = { ManagedProvider, captureStatus };
