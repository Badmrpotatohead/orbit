// #8635 — a recorded PID is a number, and the OS reuses numbers. After a reboot
// the number written into a run's durable record can belong to an unrelated
// program (2026-11-30: PID 47840 of StudioAnchor Marketing q13350 was chrome.exe,
// started 21 minutes after the reboot that killed the run). Two facts prove that
// without trusting the number:
//
//   1. A process cannot have been created AFTER the record that names it was
//      last written: the PID is only known once the process exists. This needs
//      no boot clock, so it also holds where Windows Fast Startup keeps the
//      kernel uptime running across a shutdown.
//   2. A durable record last written before the current boot cannot describe
//      anything that is alive now: no run survives a reboot.
//
// Both only ever answer "this is NOT that process". They never authorize a
// signal; the existing identity authority still decides everything else.

import os from 'node:os';

// SQLite CURRENT_TIMESTAMP has one-second resolution and the owner record can
// be written slightly before the OS reports the process creation time.
export const RECORD_VS_CREATION_SLACK_MS = 120_000;

export function systemBootTimeMs({ nowMs = Date.now(), uptimeSeconds = os.uptime() } = {}) {
  const uptime = Number(uptimeSeconds);
  return Number.isFinite(uptime) && uptime >= 0 ? nowMs - Math.round(uptime * 1000) : null;
}

export function timestampMs(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null;
  const raw = String(value).trim();
  // SQLite CURRENT_TIMESTAMP is UTC but carries no zone; Date.parse would read
  // it as local time.
  if (/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(\.\d+)?$/.test(raw)) {
    const utc = Date.parse(`${raw.replace(' ', 'T')}Z`);
    return Number.isFinite(utc) ? utc : null;
  }
  const direct = Date.parse(raw);
  return Number.isFinite(direct) ? direct : null;
}

/** Latest instant at which any of these durable fields was written. */
export function latestRecordedMs(...values) {
  const times = values.map(timestampMs).filter(Number.isFinite);
  return times.length ? Math.max(...times) : null;
}

/** True when the OS process was created after the record naming its PID. */
export function processCreatedAfterRecord(createdAt, recordedAt, { slackMs = RECORD_VS_CREATION_SLACK_MS } = {}) {
  const created = timestampMs(createdAt);
  const recorded = timestampMs(recordedAt);
  return created != null && recorded != null && created > recorded + slackMs;
}

/** True when a durable record was last written before the current boot. */
export function recordPredatesBoot(recordedAt, { bootMs = systemBootTimeMs() } = {}) {
  const recorded = timestampMs(recordedAt);
  return recorded != null && Number.isFinite(bootMs) && recorded < bootMs;
}
