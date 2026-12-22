'use strict';

const { createDraft, cancelDraft } = require('./action-ledger.js');

// Resource limits for optional shadow inference, not measured latency or release targets.
const MAX_REQUESTS = 200;
const MAX_WAITING = 20;
const MAX_DRAFTS = 100;
const fingerprint = segment => JSON.stringify([segment.id, segment.text, segment.isFinal,
  segment.speakerId, segment.speakerLabel, segment.audioSource]);
const emptyModelState = () => ({ pending: 0, processed: 0, failed: 0, skipped: 0,
  attempted: 0, lastError: null, inputTokens: 0, outputTokens: 0, totalTokens: 0 });

class ModelSession {
  constructor({ record, engine, save, active, getToolContext = async () => ({}), onDraft = async () => {} }) {
    this.record = record;
    this.engine = engine;
    this.save = save;
    this.active = active;
    this.getToolContext = getToolContext;
    this.onDraft = onDraft;
    this.queue = [];
    this.current = null;
    this.stopped = false;
    this.pending = Promise.resolve();
  }

  invalidate(segmentId, reason = 'Transcript corrected') {
    this.queue = this.queue.filter(job => job.segment.id !== segmentId);
    if (this.current?.segment.id === segmentId) {
      this.current.cancelled = true;
      this.current.controller.abort();
    }
    this.record.drafts = this.record.drafts.map(draft => draft.segmentId === segmentId
      ? cancelDraft(draft, reason) : draft);
    this.updatePending();
  }

  enqueue(segment, localDecision, segments) {
    if (this.stopped || !this.active() || !localDecision?.addressed || !segment.isFinal) return;
    const state = this.record.modelState;
    if (this.queue.length >= MAX_WAITING || state.attempted + this.queue.length >= MAX_REQUESTS) {
      state.skipped++;
      state.lastError = 'The shadow analysis limit was reached. This command was not sent to the model.';
      return;
    }
    let remaining = 32_000 - JSON.stringify(segment).length;
    const context = [];
    for (const item of segments.slice(-100).reverse()) {
      if (!item.isFinal || item.endMs > segment.endMs || segment.endMs - item.endMs > 300_000) continue;
      const length = JSON.stringify(item).length;
      if (length > remaining) break;
      context.unshift(item);
      remaining -= length;
    }
    const snapshot = JSON.parse(JSON.stringify({ segment, segments: context }));
    this.queue.push({ ...snapshot, fingerprint: fingerprint(segment), controller: new AbortController(), cancelled: false });
    this.updatePending();
    this.drain();
  }

  updatePending() {
    this.record.modelState.pending = this.queue.length + (this.current && !this.current.cancelled ? 1 : 0);
  }

  drain() {
    if (this.current || this.stopped || !this.active() || !this.queue.length) return;
    const job = this.queue.shift();
    this.current = job;
    const state = this.record.modelState;
    state.attempted++;
    this.updatePending();
    this.pending = (async () => {
      try {
        const toolContext = await this.getToolContext();
        if (this.stopped || !this.active() || job.cancelled) return;
        const result = await this.engine.decide({ command: job.segment.text, segments: job.segments, toolContext },
          { signal: job.controller.signal });
        if (this.stopped || !this.active()) return;
        // Billing can accrue even when a corrected transcript makes the response unusable.
        for (const key of ['inputTokens', 'outputTokens', 'totalTokens']) {
          const count = result.usage?.[key];
          if (Number.isSafeInteger(count) && count >= 0) state[key] += count;
        }
        const source = this.record.segments.find(s => s.id === job.segment.id);
        if (job.cancelled || !source || fingerprint(source) !== job.fingerprint) return;
        state.processed++;
        state.lastError = null;
        if (result.decision.intent !== 'ignore' && result.decision.addressedConfidence >= 0.6) {
          const draft = createDraft({ sessionId: this.record.id, segment: job.segment,
            decision: { ...result.decision, addressed: true } });
          this.record.drafts.push(draft);
          if (this.record.drafts.length > MAX_DRAFTS) {
            this.record.drafts.splice(0, this.record.drafts.length - MAX_DRAFTS);
            this.record.historyTruncated = true;
          }
          await this.save();
          if (!this.stopped && this.active() && !job.cancelled) await this.onDraft(draft, toolContext);
        }
      } catch {
        if (!this.stopped && this.active() && !job.cancelled) {
          state.failed++;
          state.lastError = 'AI analysis failed. The transcript is retained; no action was taken.';
        }
      } finally {
        this.current = null;
        this.updatePending();
        if (!this.stopped && this.active()) await this.save();
      }
    })().catch(() => {
      // Storage errors are reported by the runtime; never let a background job escape.
    }).finally(() => this.drain());
  }

  stop(reason = 'Meeting stopped') {
    this.stopped = true;
    this.queue = [];
    if (this.current) {
      this.current.cancelled = true;
      this.current.controller.abort();
    }
    this.record.drafts = this.record.drafts.map(draft => cancelDraft(draft, reason));
    this.updatePending();
  }
}

module.exports = { ModelSession, emptyModelState, fingerprint };
