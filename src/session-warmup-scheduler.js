// Orbit — scheduled subscription session warmups (#5120, multi-alarm Phase 2 #5322).
// Warmup CLI calls stay entirely outside the prompt queue and use only Orbit's
// isolated scratch directory.

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { log } from './logger.js';
import {
  WARMUP_PROVIDERS,
  isOccurrenceEligibleNow,
  occurrenceKey,
} from './session-warmup-config.js';
import {
  resolveCheapestWarmupModel,
  resolveWarmupModelFallbackReason,
} from './session-warmup-model-selector.js';
import { writeJsonAtomic } from './utils/atomic-json.js';

export { WARMUP_PROVIDERS };
export const WARMUP_TICK_MS = 60 * 1000;

const ORBIT_DIR = join(homedir(), '.orbit');
const STATUS_PATH = join(ORBIT_DIR, 'session-warmup-status.json');
const LOG_PATH = join(ORBIT_DIR, 'logs', 'session-warmup.log');
const SCRATCH_DIR = join(ORBIT_DIR, 'warmup-scratch');

let _scheduler = null;

function formatLocalTimestamp(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function shortError(error) {
  return String(error?.message || error || 'unknown error').replace(/\s+/g, ' ').slice(0, 180);
}

function alarmListFromSettings(settings) {
  return Array.isArray(settings?.sessionWarmupAlarms) ? settings.sessionWarmupAlarms : [];
}

function cloneStatus(status) {
  return status && typeof status === 'object' && !Array.isArray(status)
    ? structuredClone(status)
    : {};
}

export function readSessionWarmupStatus() {
  try {
    const parsed = JSON.parse(readFileSync(STATUS_PATH, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return { alarms: {} };
  }
}

export async function writeSessionWarmupStatus(status) {
  try {
    await writeJsonAtomic(STATUS_PATH, status && typeof status === 'object' ? status : {});
  } catch (error) {
    log(`[session-warmup] could not persist warmup status: ${shortError(error)}`);
    throw error;
  }
}

function appendWarmupLog(line) {
  try {
    mkdirSync(join(ORBIT_DIR, 'logs'), { recursive: true });
    appendFileSync(LOG_PATH, `${line}\n`, 'utf8');
  } catch (error) {
    log(`[session-warmup] could not write warmup log: ${shortError(error)}`);
  }
}

/**
 * Schedule isolated provider pings for live-configured alarms. `patchAlarm` is
 * the targeted settings mutation service used to advance nextRunAt and disable
 * a completed one-time alarm; the scheduler never writes config directly.
 */
export function createSessionWarmupScheduler({
  getSettings = () => ({}),
  readStatus = readSessionWarmupStatus,
  writeStatus = writeSessionWarmupStatus,
  spawnProvider,
  patchAlarm = async () => null,
  runNightlyOccurrence = null,
  appendLog = appendWarmupLog,
  now = () => new Date(),
  ensureScratchDir = () => mkdirSync(SCRATCH_DIR, { recursive: true }),
  scratchDir = SCRATCH_DIR,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  tickMs = WARMUP_TICK_MS,
  logger = log,
} = {}) {
  if (typeof spawnProvider !== 'function') throw new Error('spawnProvider is required');
  let timer = null;
  let tickPromise = null;
  let statusQueue = Promise.resolve();
  const completionPromises = new Set();

  function logAttempt(date, alarm, provider, outcome, detail = '') {
    appendLog(`${formatLocalTimestamp(date)} alarm=${alarm.id} revision=${alarm.revision} provider=${provider} ${outcome}${detail ? ` ${detail}` : ''}`);
  }

  function currentAlarm(alarmId) {
    const settings = getSettings() || {};
    return alarmListFromSettings(settings).find((alarm) => alarm?.id === alarmId) || null;
  }

  function queueStatusMutation(mutator) {
    const operation = statusQueue.then(async () => {
      const current = cloneStatus(await readStatus());
      const result = await mutator(current);
      if (!result?.changed) return { status: current, value: result?.value };
      await writeStatus(result.status);
      return { status: result.status, value: result.value };
    });
    statusQueue = operation.catch((error) => {
      logger(`[session-warmup] status update failed: ${shortError(error)}`);
    });
    return operation;
  }

  async function markInFlight(alarm, provider, key, attemptedAt) {
    const result = await queueStatusMutation((status) => {
      const alarms = status.alarms && typeof status.alarms === 'object' ? status.alarms : {};
      const alarmStatus = alarms[alarm.id] && typeof alarms[alarm.id] === 'object' ? alarms[alarm.id] : {};
      const providers = alarmStatus.providers && typeof alarmStatus.providers === 'object' ? alarmStatus.providers : {};
      if (providers[provider]?.occurrenceKey === key) {
        return { changed: false, value: false };
      }
      return {
        changed: true,
        value: true,
        status: {
          ...status,
          alarms: {
            ...alarms,
            [alarm.id]: {
              ...alarmStatus,
              providers: {
                ...providers,
                [provider]: {
                  occurrenceKey: key,
                  state: 'in_flight',
                  attemptedAt,
                  completedAt: null,
                },
              },
            },
          },
        },
      };
    });
    return result.value === true;
  }

  async function finalizeOccurrence(alarm, key, status, completedAt) {
    const records = status?.alarms?.[alarm.id]?.providers || {};
    const occurrenceRecords = alarm.providers.map((provider) => records[provider]);
    if (occurrenceRecords.some((record) => record?.occurrenceKey !== key || record.state === 'in_flight')) return;

    const allSucceeded = occurrenceRecords.every((record) => record.state === 'succeeded');
    const patch = !alarm.recurring && allSucceeded ? { enabled: false } : {};
    await patchAlarm(alarm.id, patch, {
      expectedRevision: alarm.revision,
      advanceNextRunAt: !(!alarm.recurring && allSucceeded),
      now: completedAt,
    });
  }

  async function completeProvider(alarm, provider, key, state, detail) {
    const completedAt = now();
    const result = await queueStatusMutation((status) => {
      const liveAlarm = currentAlarm(alarm.id);
      if (!liveAlarm || liveAlarm.revision !== alarm.revision) {
        logger(`[session-warmup] discarded stale callback alarm=${alarm.id} revision=${alarm.revision}`);
        return { changed: false, value: { stale: true } };
      }
      const record = status?.alarms?.[alarm.id]?.providers?.[provider];
      if (record?.occurrenceKey !== key || record.state !== 'in_flight') {
        return { changed: false, value: { stale: true } };
      }
      const next = cloneStatus(status);
      next.alarms[alarm.id].providers[provider] = {
        occurrenceKey: key,
        state,
        attemptedAt: record.attemptedAt,
        completedAt: completedAt.toISOString(),
      };
      return { changed: true, status: next, value: { alarm: liveAlarm } };
    });
    if (result.value?.stale) return;
    logAttempt(completedAt, alarm, provider, state === 'succeeded' ? 'success' : 'failure', detail);
    await finalizeOccurrence(result.value.alarm, key, result.status, completedAt);
  }

  function handleCompletion(alarm, provider, key, state, detail = '') {
    const promise = Promise.resolve()
      .then(() => completeProvider(alarm, provider, key, state, detail))
      .catch((error) => {
        logger(`[session-warmup] completion handler failed alarm=${alarm.id} provider=${provider}: ${shortError(error)}`);
      });
    completionPromises.add(promise);
    void promise.finally(() => completionPromises.delete(promise));
  }

  async function startProvider(alarm, provider, date, key) {
    const attemptedAt = date.toISOString();
    if (!await markInFlight(alarm, provider, key, attemptedAt)) return false;

    let result;
    try {
      // Re-read live model state for every provider launch. Catalog flags can
      // change between alarms (and even between providers in the same tick).
      const modelState = (getSettings() || {}).modelState;
      const model = resolveCheapestWarmupModel(provider, modelState);
      const fallbackReason = model === null
        ? resolveWarmupModelFallbackReason(provider, modelState)
        : null;
      logger(`[session-warmup] provider=${provider} model=${model || 'ambient-default'}${fallbackReason ? ` reason=${fallbackReason}` : ''}`);
      result = await spawnProvider(provider, scratchDir, alarm, model ? { model } : {});
    } catch (error) {
      await completeProvider(alarm, provider, key, 'failed', `error=spawn:${shortError(error)}`);
      return true;
    }

    if (result?.skipped) {
      await completeProvider(alarm, provider, key, 'failed', `error=missing-cli:${shortError(result.reason || 'unavailable')}`);
      return true;
    }
    if (!result?.once) {
      await completeProvider(alarm, provider, key, 'failed', 'error=spawn:no-child');
      return true;
    }

    let settled = false;
    const settle = (state, detail = '') => {
      if (settled) return;
      settled = true;
      handleCompletion(alarm, provider, key, state, detail);
    };
    try {
      result.once('error', (error) => settle('failed', `error=spawn:${shortError(error)}`));
      result.once('exit', (code, signal) => {
        if (signal) settle('failed', `error=signal:${signal}`);
        else if (code === 0) settle('succeeded');
        else settle('failed', `error=exit:${code ?? 'unknown'}`);
      });
      result.unref?.();
    } catch (error) {
      settle('failed', `error=spawn:${shortError(error)}`);
    }
    return true;
  }

  async function runTick() {
    const date = now();
    // Exactly one live settings read per tick. loadConfig's mtime cache makes
    // this a stat + structuredClone on the common path.
    const settings = getSettings() || {};
    if (runNightlyOccurrence) {
      // Like provider completion, this job settles outside tickPromise. A long
      // attribution must not prevent the next normal tick's warmup alarms.
      const completion = Promise.resolve().then(() => runNightlyOccurrence(settings, date))
        .catch(error => logger(`[nightly-release-check] occurrence failed: ${shortError(error)}`));
      completionPromises.add(completion);
      void completion.finally(() => completionPromises.delete(completion));
    }
    const alarms = alarmListFromSettings(settings).filter((alarm) => (
      alarm?.enabled === true && isOccurrenceEligibleNow(alarm, date)
    ));
    if (alarms.length === 0) return false;

    try {
      ensureScratchDir();
    } catch (error) {
      logger(`[session-warmup] scratch directory unavailable: ${shortError(error)}`);
      return false;
    }

    let started = false;
    for (const alarm of alarms) {
      const key = occurrenceKey(alarm, date);
      for (const provider of alarm.providers) {
        if (await startProvider(alarm, provider, date, key)) started = true;
      }
    }
    return started;
  }

  function tick() {
    if (tickPromise) return Promise.resolve(false);
    tickPromise = runTick().finally(() => { tickPromise = null; });
    return tickPromise;
  }

  return {
    isEligible: (alarm, date = now()) => alarm?.enabled === true && isOccurrenceEligibleNow(alarm, date),
    tick,
    async whenIdle() {
      if (tickPromise) await tickPromise;
      await statusQueue;
      if (completionPromises.size > 0) await Promise.allSettled([...completionPromises]);
      await statusQueue;
    },
    start() {
      if (timer) return;
      void tick().catch((error) => logger(`[session-warmup] tick failed: ${shortError(error)}`));
      timer = setIntervalFn(() => {
        void tick().catch((error) => logger(`[session-warmup] tick failed: ${shortError(error)}`));
      }, tickMs);
      timer?.unref?.();
    },
    stop() {
      if (!timer) return;
      clearIntervalFn(timer);
      timer = null;
    },
  };
}

export function startSessionWarmupScheduler(options = {}) {
  if (_scheduler) return;
  _scheduler = createSessionWarmupScheduler(options);
  _scheduler.start();
  log('[session-warmup] live multi-alarm scheduler started');
}

export function stopSessionWarmupScheduler() {
  _scheduler?.stop();
  _scheduler = null;
}
