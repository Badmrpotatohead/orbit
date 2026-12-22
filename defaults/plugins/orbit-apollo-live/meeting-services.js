'use strict';

const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const MAX_ICS_BYTES = 500_000;
const MAX_EVENTS = 100;
const MAX_EVIDENCE_BYTES = 1_000_000;
const MAX_FILE_BYTES = 2_000_000;
const MISSED_MS = 5 * 60 * 1000;
const RETENTION_MS = 30 * 86_400_000;
const RESERVE_INPUT_TOKENS = 128_000;
const RESERVE_OUTPUT_TOKENS = 2_000;
const MAX_TIMER_DELAY = 2_147_483_647;
const clone = value => JSON.parse(JSON.stringify(value));

function utcMonth(ms) {
  if (!Number.isSafeInteger(ms) || ms < 0) throw new Error('Invalid service time');
  return new Date(ms).toISOString().slice(0, 7);
}

function parseUtc(value) {
  if (!/^\d{8}T\d{6}Z$/.test(value)) throw new Error('Calendar time must be UTC with seconds');
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(4, 6));
  const day = Number(value.slice(6, 8));
  const hour = Number(value.slice(9, 11));
  const minute = Number(value.slice(11, 13));
  const second = Number(value.slice(13, 15));
  const ms = Date.UTC(year, month - 1, day, hour, minute, second);
  if (year < 1970 || year > 9999 || !Number.isSafeInteger(ms) ||
      new Date(ms).toISOString().replace(/[-:]/g, '').slice(0, 15) !== value.slice(0, 15)) {
    throw new Error('Invalid calendar UTC time');
  }
  return ms;
}

function unescapeIcs(value) {
  return value.replace(/\\[nN]/g, '\n').replace(/\\,/g, ',').replace(/\\;/g, ';').replace(/\\\\/g, '\\');
}

function recognizedLink(text) {
  const candidates = String(text).match(/https:\/\/[^\s<>"']+/gi) || [];
  for (let candidate of candidates) {
    candidate = candidate.replace(/[),.;]+$/, '');
    let url;
    try { url = new URL(candidate); } catch { continue; }
    if (url.username || url.password || url.hash || url.port || url.protocol !== 'https:') continue;
    if (url.hostname === 'meet.google.com' && !url.search &&
        /^\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/i.test(url.pathname)) return url.href;
    if ((url.hostname === 'teams.microsoft.com' || url.hostname === 'teams.live.com') &&
        /^\/l\/meetup-join\/19(?:%3a|:)meeting_[^/]+(?:%40|@)thread\.v2(?:\/|$)/i.test(url.pathname)) return url.href;
  }
  return null;
}

function parseCalendar(ics) {
  if (typeof ics !== 'string' || Buffer.byteLength(ics, 'utf8') > MAX_ICS_BYTES || !ics.includes('BEGIN:VCALENDAR')) {
    throw new Error('Invalid or oversized calendar');
  }
  const lines = ics.replace(/\r\n/g, '\n').split('\n');
  const unfolded = [];
  for (const line of lines) {
    if (/^[ \t]/.test(line) && unfolded.length) unfolded[unfolded.length - 1] += line.slice(1);
    else unfolded.push(line);
  }
  const events = [];
  const uids = new Set();
  let eventCount = 0;
  let fields = null;
  for (const line of unfolded) {
    if (line === 'BEGIN:VEVENT') {
      if (fields) throw new Error('Nested calendar event');
      eventCount += 1;
      if (eventCount > MAX_EVENTS) throw new Error('Too many calendar events');
      fields = new Map();
      continue;
    }
    if (line === 'END:VEVENT') {
      if (!fields) throw new Error('Unexpected calendar event end');
      if (fields.has('RRULE') || fields.has('RDATE') || fields.has('EXDATE') || fields.has('RECURRENCE-ID')) {
        throw new Error('Recurring calendar events need explicit expansion before import');
      }
      const uid = fields.get('UID');
      const start = fields.get('DTSTART');
      const end = fields.get('DTEND');
      if (!uid || uid.length > 500 || uids.has(uid) || !start || !end) throw new Error('Invalid calendar event identity or time');
      uids.add(uid);
      const startMs = parseUtc(start);
      const endMs = parseUtc(end);
      if (endMs <= startMs) throw new Error('Calendar event ends before it starts');
      const summary = unescapeIcs(fields.get('SUMMARY') || '').slice(0, 500);
      const link = recognizedLink([fields.get('URL'), fields.get('LOCATION'), fields.get('DESCRIPTION')]
        .filter(Boolean).map(unescapeIcs).join(' '));
      if (link) {
        const id = createHash('sha256').update(uid).digest('hex').slice(0, 24);
        events.push({ id, uid, summary, meetingUrl: link, startMs, endMs, status: 'pending',
          hostSpeakerId: null, modelConsentConfirmed: false, error: null });
      }
      if (events.length > MAX_EVENTS) throw new Error('Too many calendar meetings');
      fields = null;
      continue;
    }
    if (!fields) continue;
    const colon = line.indexOf(':');
    if (colon < 1) continue;
    const name = line.slice(0, colon).split(';')[0].toUpperCase();
    if (['UID', 'SUMMARY', 'DTSTART', 'DTEND', 'DESCRIPTION', 'LOCATION', 'URL',
      'RRULE', 'RDATE', 'EXDATE', 'RECURRENCE-ID'].includes(name)) {
      if (fields.has(name)) throw new Error('Duplicate calendar event field');
      if ((name === 'DTSTART' || name === 'DTEND') && line.slice(0, colon).includes(';')) {
        throw new Error('Calendar timezone/date parameters require explicit conversion to UTC');
      }
      fields.set(name, line.slice(colon + 1));
    }
  }
  if (fields) throw new Error('Unclosed calendar event');
  return events;
}

function emptyUsage(month) {
  return { month, attempted: 0, completed: 0, failed: 0, inputTokens: 0,
    outputTokens: 0, totalTokens: 0, costUsd: 0, reservedUsd: 0,
    unknownCostUsd: 0, unpricedAttempts: 0, speechAttempts: 0, budgetUsd: null, inputPricePerMillion: null,
    outputPricePerMillion: null };
}

function sanitizeEvidence(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      !Array.isArray(value.sessions) || !Array.isArray(value.observations)) {
    throw new Error('Evidence must contain session and observation arrays');
  }
  const string = item => typeof item === 'string' ? item.slice(0, 200) : undefined;
  const number = item => typeof item === 'number' && Number.isFinite(item) && item >= 0 ? item : undefined;
  const boolean = item => typeof item === 'boolean' ? item : undefined;
  return {
    sessions: value.sessions.map(item => ({
      id: string(item?.id), source: string(item?.source), mode: string(item?.mode),
      startedAtMs: number(item?.startedAtMs), endedAtMs: number(item?.endedAtMs),
      provenance: { provider: string(item?.provenance?.provider),
        captureId: string(item?.provenance?.captureId),
        audioSha256: string(item?.provenance?.audioSha256) },
    })),
    observations: value.observations.map(item => ({
      source: string(item?.source), sessionId: string(item?.sessionId),
      audioSha256: string(item?.audioSha256), type: string(item?.type),
      expected: boolean(item?.expected), detected: boolean(item?.detected),
      actor: string(item?.actor), executed: boolean(item?.executed),
      wouldExecute: boolean(item?.wouldExecute), attempted: boolean(item?.attempted),
      outward: boolean(item?.outward), approved: boolean(item?.approved),
      outcome: string(item?.outcome), ms: number(item?.ms),
    })),
  };
}

class MeetingServices {
  constructor({ dataDir, clock = Date.now, schedule = setTimeout, unschedule = clearTimeout,
    join, canJoin } = {}) {
    if (typeof dataDir !== 'string' || !dataDir || typeof clock !== 'function' ||
        typeof schedule !== 'function' || typeof unschedule !== 'function' ||
        typeof join !== 'function' || typeof canJoin !== 'function') throw new TypeError('Invalid meeting service configuration');
    this.file = path.join(dataDir, 'meeting-services.json');
    this.clock = clock;
    this.schedule = schedule;
    this.unschedule = unschedule;
    this.join = join;
    this.canJoin = canJoin;
    this.calendar = [];
    this.evidence = null;
    this.usage = emptyUsage(utcMonth(clock()));
    this.timers = new Map();
    this.mutation = Promise.resolve();
    this.inFlight = 0;
    this.disposed = false;
    this.error = null;
  }

  async persist() {
    const raw = JSON.stringify({ version: 1, calendar: this.calendar, evidence: this.evidence, usage: this.usage });
    if (Buffer.byteLength(raw, 'utf8') > MAX_FILE_BYTES) throw new Error('Meeting service data exceeded limit');
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    const temp = this.file + '.tmp';
    try { await fs.writeFile(temp, raw, { mode: 0o600 }); await fs.rename(temp, this.file); }
    finally { await fs.rm(temp, { force: true }); }
  }

  async transact(operation) {
    const task = this.mutation.catch(() => {}).then(() => {
      if (this.error) throw new Error(this.error);
      return operation();
    });
    this.mutation = task;
    return task;
  }

  async load() {
    try {
      const stat = await fs.stat(this.file);
      if (stat.size > MAX_FILE_BYTES) throw new Error('Stored meeting services data is too large');
      const saved = JSON.parse(await fs.readFile(this.file, 'utf8'));
      if (saved.version !== 1 || !Array.isArray(saved.calendar) || saved.calendar.length > MAX_EVENTS ||
          !saved.calendar.every(item => item && typeof item.id === 'string' && item.id.length === 24 &&
            typeof item.meetingUrl === 'string' && recognizedLink(item.meetingUrl) === item.meetingUrl &&
            Number.isSafeInteger(item.startMs) && Number.isSafeInteger(item.endMs) && item.endMs > item.startMs &&
            ['pending', 'approved', 'cancelled', 'joining', 'join_unknown', 'join_requested', 'failed', 'missed'].includes(item.status)) ||
          !saved.usage || typeof saved.usage !== 'object' ||
          !/^\d{4}-\d{2}$/.test(saved.usage.month || '') ||
          !['attempted', 'completed', 'failed', 'inputTokens', 'outputTokens', 'totalTokens',
            'unpricedAttempts'].every(key => Number.isSafeInteger(saved.usage[key]) && saved.usage[key] >= 0) ||
          !['costUsd', 'reservedUsd', 'unknownCostUsd'].every(key =>
            typeof saved.usage[key] === 'number' && Number.isFinite(saved.usage[key]) && saved.usage[key] >= 0)) {
        throw new Error('Stored meeting services data is invalid');
      }
      this.calendar = saved.calendar;
      this.evidence = saved.evidence == null ? null : sanitizeEvidence(saved.evidence);
      this.usage = saved.usage;
      let changed = this.pruneCalendar() || JSON.stringify(this.evidence) !== JSON.stringify(saved.evidence ?? null);
      for (const item of this.calendar) if (item.status === 'joining') {
        item.status = 'join_unknown';
        item.error = 'The join process was interrupted. Check the meeting before trying again.';
        changed = true;
      }
      if (changed) await this.persist();
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.error = `Stored meeting services data needs repair at ${this.file}; scheduled joins and AI spending are disabled.`;
        return this.status();
      }
    }
    this.arm();
    return this.status();
  }

  status() {
    const month = utcMonth(this.clock());
    const usage = this.usage.month === month ? this.usage : emptyUsage(month);
    if (this.error) return clone({ calendar: [], evidence: null, error: this.error, usage: {
      month, unknown: true, attempted: null, completed: null, failed: null,
      inputTokens: null, outputTokens: null, totalTokens: null, costUsd: null,
      reservedUsd: null, unknownCostUsd: null, unpricedAttempts: null,
      speechAttempts: null, budgetUsd: null, inputPricePerMillion: null,
      outputPricePerMillion: null } });
    return clone({ calendar: this.calendar, evidence: this.evidence, error: this.error, usage: {
      ...usage, costUsd: usage.inputPricePerMillion === null ? null : usage.costUsd,
      unknownCostUsd: usage.inputPricePerMillion === null ? null : usage.unknownCostUsd } });
  }

  pruneCalendar() {
    const before = this.calendar.length;
    this.calendar = this.calendar.filter(item => item.endMs + RETENTION_MS >= this.clock());
    return this.calendar.length !== before;
  }

  arm() {
    for (const timer of this.timers.values()) this.unschedule(timer);
    this.timers.clear();
    if (this.disposed) return;
    const nextExpiry = this.calendar.reduce((earliest, item) =>
      Math.min(earliest, item.endMs + RETENTION_MS + 1), Infinity);
    if (Number.isFinite(nextExpiry)) {
      const delay = Math.max(0, Math.min(nextExpiry - this.clock(), MAX_TIMER_DELAY));
      const timer = this.schedule(() => {
        this.timers.delete('retention');
        void this.transact(async () => {
          if (this.pruneCalendar()) await this.persist();
        }).then(() => this.arm()).catch(() => {
          this.error = 'Calendar retention state could not be saved.';
        });
      }, delay);
      timer?.unref?.();
      this.timers.set('retention', timer);
    }
    for (const item of this.calendar) {
      if (item.status !== 'approved') continue;
      const delay = item.startMs - this.clock();
      if (delay < -MISSED_MS) {
        void this.transact(async () => {
          if (item.status !== 'approved') return;
          item.status = 'missed';
          item.error = 'The calendar join window was missed.';
          await this.persist();
        });
        continue;
      }
      const timer = this.schedule(() => {
        this.timers.delete(item.id);
        if (delay > MAX_TIMER_DELAY) this.arm();
        else void this.trigger(item.id).catch(() => { this.error = 'Scheduled meeting state could not be saved.'; });
      }, Math.max(0, Math.min(delay, MAX_TIMER_DELAY)));
      timer?.unref?.();
      this.timers.set(item.id, timer);
    }
  }

  async importCalendar({ ics } = {}) {
    const imported = parseCalendar(ics);
    return this.transact(async () => {
      const old = new Map(this.calendar.map(item => [item.id, item]));
      const next = imported.map(item => {
        const previous = old.get(item.id);
        if (previous && previous.meetingUrl === item.meetingUrl && previous.startMs === item.startMs &&
            previous.endMs === item.endMs && previous.summary === item.summary) return previous;
        return item;
      }).filter(item => item.endMs + RETENTION_MS >= this.clock());
      const retained = new Set(next.map(item => item.id));
      for (const previous of old.values()) {
        if (!retained.has(previous.id) && ['joining', 'join_unknown', 'join_requested'].includes(previous.status)) {
          next.push(previous);
        }
      }
      if (next.length > MAX_EVENTS) throw new Error('Too many retained calendar meetings');
      this.calendar = next;
      await this.persist();
      this.arm();
      return this.status();
    });
  }

  async approveCalendar({ id, consentConfirmed, modelConsentConfirmed, hostSpeakerId } = {}) {
    return this.transact(async () => {
      const item = this.calendar.find(candidate => candidate.id === id);
      if (!item || item.status !== 'pending' || consentConfirmed !== true ||
          typeof hostSpeakerId !== 'string' || !hostSpeakerId.trim() || hostSpeakerId.length > 200) {
        throw new Error('Calendar approval requires a pending meeting, consent, and host binding');
      }
      if (item.startMs <= this.clock()) throw new Error('Cannot approve a past calendar meeting');
      if (this.calendar.some(other => other !== item &&
          ['approved', 'joining', 'join_requested'].includes(other.status) &&
          item.startMs < other.endMs && other.startMs < item.endMs)) throw new Error('Calendar meetings overlap');
      item.status = 'approved';
      item.hostSpeakerId = hostSpeakerId.trim();
      item.modelConsentConfirmed = modelConsentConfirmed === true;
      item.error = null;
      await this.persist();
      this.arm();
      return this.status();
    });
  }

  async cancelCalendar({ id } = {}) {
    return this.transact(async () => {
      const item = this.calendar.find(candidate => candidate.id === id);
      if (!item || !['pending', 'approved'].includes(item.status)) throw new Error('Calendar meeting cannot be cancelled');
      item.status = 'cancelled';
      item.error = null;
      await this.persist();
      this.arm();
      return this.status();
    });
  }

  async trigger(id) {
    return this.transact(async () => {
      const item = this.calendar.find(candidate => candidate.id === id);
      if (this.disposed || !item || item.status !== 'approved') return;
      if (this.clock() - item.startMs > MISSED_MS) {
        item.status = 'missed'; item.error = 'The calendar join window was missed.';
        await this.persist(); return;
      }
      let available = false;
      try { available = this.canJoin() === true; } catch { available = false; }
      if (!available) {
        item.status = 'failed'; item.error = 'An existing session blocks automatic join.';
        await this.persist(); return;
      }
      item.status = 'joining';
      await this.persist();
      try {
        await this.join({ meetingUrl: item.meetingUrl, hostSpeakerId: item.hostSpeakerId,
          consentConfirmed: true, modelConsentConfirmed: item.modelConsentConfirmed });
        item.status = 'join_requested';
        item.error = null;
      } catch {
        item.status = 'failed';
        item.error = 'The scheduled join request failed; check for a bot before retrying.';
      }
      await this.persist();
    });
  }

  async setEvidence(evidence) {
    const raw = JSON.stringify(evidence);
    if (!raw || Buffer.byteLength(raw, 'utf8') > MAX_EVIDENCE_BYTES) throw new Error('Evidence is invalid or too large');
    const safe = sanitizeEvidence(evidence);
    if (Buffer.byteLength(JSON.stringify(safe), 'utf8') > MAX_EVIDENCE_BYTES) throw new Error('Evidence is too large');
    return this.transact(async () => { this.evidence = safe; await this.persist(); return this.status(); });
  }

  async removeMeetingData(meetingUrl) {
    if (typeof meetingUrl !== 'string' || !meetingUrl) throw new TypeError('Meeting URL is required');
    return this.transact(async () => {
      this.calendar = this.calendar.filter(item => item.meetingUrl !== meetingUrl || item.startMs > this.clock());
      await this.persist();
      this.arm();
      return this.status();
    });
  }

  async recordUnpriced(service, { monthlyBudgetUsd = null } = {}) {
    if (typeof service !== 'string' || !/^[a-z][a-z0-9_]{0,49}$/.test(service) ||
        (monthlyBudgetUsd !== null && (!Number.isFinite(monthlyBudgetUsd) || monthlyBudgetUsd < 0))) {
      throw new TypeError('Invalid unpriced service entry');
    }
    return this.transact(async () => {
      const month = utcMonth(this.clock());
      if (this.usage.month !== month && this.inFlight > 0) throw new Error('Prior-month AI requests are still settling');
      if (this.usage.month !== month) this.usage = emptyUsage(month);
      if (monthlyBudgetUsd !== null || this.usage.budgetUsd !== null) {
        throw new Error('Unpriced AI use is unavailable while a monthly budget is configured');
      }
      this.usage.unpricedAttempts += 1;
      if (service === 'openai_tts') this.usage.speechAttempts += 1;
      await this.persist();
      return this.status().usage;
    });
  }

  wrapEngine(engine, { monthlyBudgetUsd = null, inputPricePerMillion = null,
    outputPricePerMillion = null, decisionEngine = 'openai' } = {}) {
    if (!engine || typeof engine.decide !== 'function') throw new TypeError('Decision engine is required');
    if (!['openai', 'jev'].includes(decisionEngine)) throw new TypeError('Unknown decision engine');
    const money = value => value === null || (typeof value === 'number' && Number.isFinite(value) && value >= 0);
    if (![monthlyBudgetUsd, inputPricePerMillion, outputPricePerMillion].every(money) ||
        (monthlyBudgetUsd !== null && (inputPricePerMillion === null || outputPricePerMillion === null))) {
      throw new TypeError('A budget requires nonnegative finite input and output prices');
    }
    // Jev may call the OpenAI writer as a second billable leg. Reserve both.
    const calls = decisionEngine === 'jev' ? 2 : 1;
    const reservation = inputPricePerMillion === null ? null : calls *
      (RESERVE_INPUT_TOKENS * inputPricePerMillion + RESERVE_OUTPUT_TOKENS * outputPricePerMillion) / 1_000_000;
    return { decide: async (...args) => {
      await this.transact(async () => {
        const month = utcMonth(this.clock());
        if (this.usage.month !== month && this.inFlight > 0) {
          throw new Error('Prior-month AI requests are still settling');
        }
        if (this.usage.month !== month) this.usage = emptyUsage(month);
        this.usage.budgetUsd = monthlyBudgetUsd;
        this.usage.inputPricePerMillion = inputPricePerMillion;
        this.usage.outputPricePerMillion = outputPricePerMillion;
        if (monthlyBudgetUsd !== null && this.usage.unpricedAttempts > 0) {
          throw new Error('Monthly AI spend is unknown from earlier unpriced requests');
        }
        if (monthlyBudgetUsd !== null &&
            this.usage.costUsd + this.usage.reservedUsd + reservation > monthlyBudgetUsd) {
          throw new Error('Monthly AI budget exhausted');
        }
        this.usage.attempted += 1;
        if (reservation !== null) this.usage.reservedUsd += reservation;
        else this.usage.unpricedAttempts += 1;
        await this.persist();
        this.inFlight += 1;
      });
      try {
        const result = await engine.decide(...args);
        const usage = result?.usage;
        if (!usage || !['inputTokens', 'outputTokens', 'totalTokens'].every(key =>
            Number.isSafeInteger(usage[key]) && usage[key] >= 0) ||
            usage.inputTokens + usage.outputTokens !== usage.totalTokens) throw new Error('Decision usage is unknown');
        await this.transact(async () => {
          this.usage.completed += 1;
          this.usage.inputTokens += usage.inputTokens;
          this.usage.outputTokens += usage.outputTokens;
          this.usage.totalTokens += usage.totalTokens;
          if (reservation !== null) {
            // A failed optional writer can still have incurred a charge. Keep one call reserved
            // unless its receipt is included in the combined Jev result.
            const unknown = decisionEngine === 'jev' && result.model !== 'jev-latest + gpt-6-luna'
              ? reservation / 2 : 0;
            this.usage.reservedUsd = Math.max(0, this.usage.reservedUsd - reservation + unknown);
            this.usage.unknownCostUsd += unknown;
            this.usage.costUsd += (usage.inputTokens * inputPricePerMillion +
              usage.outputTokens * outputPricePerMillion) / 1_000_000;
          }
          await this.persist();
        });
        return result;
      } catch (error) {
        await this.transact(async () => {
          this.usage.failed += 1;
          if (reservation !== null) this.usage.unknownCostUsd += reservation;
          await this.persist();
        });
        throw error;
      } finally {
        this.inFlight -= 1;
      }
    } };
  }

  dispose() {
    this.disposed = true;
    for (const timer of this.timers.values()) this.unschedule(timer);
    this.timers.clear();
  }
}

module.exports = { MeetingServices, parseCalendar };
