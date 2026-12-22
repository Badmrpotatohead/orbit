// Orbit — session warmup multi-alarm data model, validation & migration (#5311).
//
// Phase 1 of 4 for the session-warmup multi-alarm redesign. This module is the
// single owner of the ALARM data model: validation, migration, occurrence math,
// and read-time summaries. It is deliberately PURE and side-effect-light — there
// is NO live scheduler wiring here (that is Phase 2), NO server.js changes, and
// NO dashboard.html changes. The only hook outside this file is a single call to
// applySessionWarmupAlarmsMigration() from src/config.js's loadConfig() chain.
//
// The old single-schedule warmup (src/session-warmup-scheduler.js) used a fixed
// 11:00 AM absolute cutoff. That cannot survive arbitrary alarm times (an alarm
// at 15:00 could never fire), so it is replaced entirely by a per-occurrence
// catch-up window (see WARMUP_CATCHUP_WINDOW_MINUTES / isOccurrenceEligibleNow).

import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

export const WARMUP_PROVIDERS = Object.freeze(['claude', 'codex', 'gemini']);
// getDay() index → day key. 0 = Sunday. NOT weekday-limited: all seven are valid.
export const WARMUP_DAY_KEYS = Object.freeze(['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']);
export const WARMUP_DEFAULT_TIME = '07:00';

// Catch-up window: how long after an alarm's scheduled local time it stays
// eligible to fire (e.g. after a machine wake / restart). Replaces the old fixed
// 11:00 absolute cutoff. The window is ALWAYS capped at the end of the same local
// calendar day — it never spills into the next day.
export const WARMUP_CATCHUP_WINDOW_MINUTES = 4 * 60;

export const WARMUP_MAX_ALARMS = 20;
export const WARMUP_MAX_LABEL_LENGTH = 100;

// Deterministic id for the one alarm produced when migrating the legacy singular
// sessionWarmup shape. A literal (not a fresh UUID) so a migration retried after
// a failed persist can never create a duplicate legacy alarm.
export const LEGACY_ALARM_ID = 'legacy-weekday-warmup';
export const LEGACY_ALARM_DAYS = Object.freeze(['mon', 'tue', 'wed', 'thu', 'fri']);

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
// Bounded, safe id format: lowercase alphanumerics + hyphens, 1..64 chars. UUID
// v4 (as produced by randomUUID) and LEGACY_ALARM_ID both satisfy this.
const ALARM_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
// Control chars: C0 range (0x00–0x1F) and DEL (0x7F). eslint-disable for the
// intentional control-character class.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1F\x7F]/g;

const PROVIDER_SET = new Set(WARMUP_PROVIDERS);
const DAY_SET = new Set(WARMUP_DAY_KEYS);

const ORBIT_DIR = join(homedir(), '.orbit');
const STATUS_PATH = join(ORBIT_DIR, 'session-warmup-status.json');

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

export function generateAlarmId() {
  return randomUUID();
}

export function isValidAlarmId(id) {
  return typeof id === 'string' && ALARM_ID_RE.test(id);
}

// Strip control characters from a label. This is the ONE permitted normalization
// on user input — everything else fails closed (validateAlarm rejects rather than
// coercing). Reject on LENGTH only, never on the presence of control chars.
export function stripControlChars(value) {
  return typeof value === 'string' ? value.replace(CONTROL_CHARS_RE, '') : '';
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function localDateKey(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function parseTime(time) {
  const [hours, minutes] = String(time).split(':').map(Number);
  return { hours, minutes };
}

function isPlainObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

// Order-insensitive equality for the string arrays (providers / days).
function sameStringSet(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b)) return false;
  if (a.length !== b.length) return false;
  const sortedA = [...a].sort();
  const sortedB = [...b].sort();
  return sortedA.every((value, index) => value === sortedB[index]);
}

// ---------------------------------------------------------------------------
// Occurrence math (#2)
// ---------------------------------------------------------------------------

/**
 * Next ISO timestamp at which an alarm should run, given its days/time and now.
 * Returns the next STRICTLY-FUTURE matching occurrence — a one-time alarm created
 * Monday 10:00 for "Monday 07:00" resolves to NEXT Monday, never today (which is
 * already past) and never a retroactive catch-up. Recompute + persist whenever an
 * alarm is created or materially edited (see isMaterialEdit).
 *
 * @param {{days: string[], time: string}} alarm
 * @param {Date} now
 * @returns {string|null} ISO timestamp, or null if days is empty/invalid.
 */
export function computeNextRunAt(alarm, now = new Date()) {
  const days = Array.isArray(alarm?.days) ? alarm.days : [];
  if (days.length === 0 || !TIME_RE.test(String(alarm?.time || ''))) return null;
  const daysSet = new Set(days);
  const { hours, minutes } = parseTime(alarm.time);

  // Scan today (offset 0) through the same weekday next week (offset 7). Offset 0
  // only qualifies when its scheduled time is strictly in the future relative to
  // now, which is what keeps a one-time alarm from being immediately eligible.
  for (let offset = 0; offset <= 7; offset += 1) {
    const candidate = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset, hours, minutes, 0, 0);
    const dayKey = WARMUP_DAY_KEYS[candidate.getDay()];
    if (!daysSet.has(dayKey)) continue;
    if (candidate.getTime() > now.getTime()) return candidate.toISOString();
  }
  return null;
}

/**
 * Is `now` inside the alarm's catch-up window for TODAY's scheduled occurrence?
 * Eligible when now is on a configured day, at/after the scheduled local time, and
 * within WARMUP_CATCHUP_WINDOW_MINUTES of it — with the window capped at the end
 * of the same local calendar day so it never spills into the next day.
 *
 * @param {{days: string[], time: string}} alarm
 * @param {Date} now
 * @returns {boolean}
 */
export function isOccurrenceEligibleNow(alarm, now = new Date()) {
  const days = Array.isArray(alarm?.days) ? alarm.days : [];
  if (!TIME_RE.test(String(alarm?.time || ''))) return false;
  const dayKey = WARMUP_DAY_KEYS[now.getDay()];
  if (!new Set(days).has(dayKey)) return false;

  const { hours, minutes } = parseTime(alarm.time);
  const scheduledMinutes = hours * 60 + minutes;
  const nowMinutes = now.getHours() * 60 + now.getMinutes();
  // 23:59 is the last minute of the local day. Capping the window here (rather
  // than at scheduled + window) is what prevents a late alarm (e.g. 23:00) from
  // staying eligible past midnight — nowMinutes can never exceed 1439 within the
  // day, and after midnight it resets below the scheduled minute.
  const endOfDayMinutes = 24 * 60 - 1;
  const windowEnd = Math.min(scheduledMinutes + WARMUP_CATCHUP_WINDOW_MINUTES, endOfDayMinutes);
  return nowMinutes >= scheduledMinutes && nowMinutes <= windowEnd;
}

/**
 * Stable occurrence key: `${alarmId}:${revision}:${scheduledLocalDateTime}`.
 * Phase 2's status tracking keys fired/succeeded state by this string, so a later
 * revision (a material edit) never inherits stale occurrence state from before the
 * edit. `date` is the calendar day of the occurrence (its scheduled local time is
 * taken from the alarm).
 */
export function occurrenceKey(alarm, date = new Date()) {
  return `${alarm.id}:${alarm.revision}:${localDateKey(date)}T${alarm.time}`;
}

// ---------------------------------------------------------------------------
// Revision semantics (#3)
// ---------------------------------------------------------------------------

// The MATERIAL fields. A change to any of these is a "material edit": it bumps
// revision by 1 and requires recomputing nextRunAt. label and enabled are NOT
// material. Phase 2's mutation API calls isMaterialEdit on every alarm edit to
// decide whether to bump revision / recompute — keep this the single source.
export const MATERIAL_ALARM_FIELDS = Object.freeze(['providers', 'days', 'time', 'recurring']);

export function isMaterialEdit(oldAlarm, newAlarm) {
  if (!isPlainObject(oldAlarm) || !isPlainObject(newAlarm)) return false;
  if (!sameStringSet(oldAlarm.providers, newAlarm.providers)) return true;
  if (!sameStringSet(oldAlarm.days, newAlarm.days)) return true;
  if (oldAlarm.time !== newAlarm.time) return true;
  if (oldAlarm.recurring !== newAlarm.recurring) return true;
  return false;
}

// The revision an edited alarm should carry: bumped by 1 on a material edit,
// unchanged on a label-only / enabled-only edit.
export function nextRevision(oldAlarm, newAlarm) {
  const base = Number.isInteger(oldAlarm?.revision) ? oldAlarm.revision : 1;
  return isMaterialEdit(oldAlarm, newAlarm) ? base + 1 : base;
}

// ---------------------------------------------------------------------------
// Read-time summaries
// ---------------------------------------------------------------------------

const DAY_LABELS = { sun: 'Sun', mon: 'Mon', tue: 'Tue', wed: 'Wed', thu: 'Thu', fri: 'Fri', sat: 'Sat' };
const PROVIDER_LABELS = { claude: 'Claude', codex: 'Codex', gemini: 'Gemini' };

// Human summary computed at READ/RENDER time — never baked into storage. If the
// alarm has an explicit non-empty label, that wins; otherwise a summary is derived
// from providers/days/time.
export function summarizeAlarm(alarm) {
  const label = typeof alarm?.label === 'string' ? alarm.label.trim() : '';
  if (label) return label;
  const providers = Array.isArray(alarm?.providers)
    ? alarm.providers.map((p) => PROVIDER_LABELS[p] || p)
    : [];
  const days = Array.isArray(alarm?.days)
    ? WARMUP_DAY_KEYS.filter((key) => alarm.days.includes(key)).map((key) => DAY_LABELS[key])
    : [];
  const parts = [];
  if (providers.length) parts.push(providers.join(', '));
  if (days.length) parts.push(days.join(' '));
  if (TIME_RE.test(String(alarm?.time || ''))) parts.push(alarm.time);
  return parts.join(' · ') || 'Warmup alarm';
}

// ---------------------------------------------------------------------------
// Validation (#4) — fails closed. Never silently coerces a malformed value into a
// different valid shape; the only permitted normalization is stripping control
// chars from the label.
// ---------------------------------------------------------------------------

// Validate the user-controllable fields shared by create/edit. Returns an errors
// array (empty === valid) plus the cleaned label. Does NOT check count caps or
// create/edit id-presence rules — those live in validateAlarm.
function validateAlarmFields(input) {
  const errors = [];
  if (!isPlainObject(input)) {
    return { errors: ['alarm must be an object'], cleanLabel: '' };
  }

  // Label — strip control chars, then reject only on length.
  const cleanLabel = stripControlChars(input.label ?? '');
  if (typeof input.label !== 'undefined' && typeof input.label !== 'string') {
    errors.push('label must be a string');
  } else if (cleanLabel.length > WARMUP_MAX_LABEL_LENGTH) {
    errors.push(`label exceeds ${WARMUP_MAX_LABEL_LENGTH} characters`);
  }

  // Providers — non-empty subset of WARMUP_PROVIDERS, no duplicates.
  if (!Array.isArray(input.providers) || input.providers.length === 0) {
    errors.push('providers must be a non-empty array');
  } else if (input.providers.some((p) => !PROVIDER_SET.has(p))) {
    errors.push('providers contains an unknown provider');
  } else if (new Set(input.providers).size !== input.providers.length) {
    errors.push('providers contains duplicates');
  }

  // Days — non-empty subset of the seven day keys, no duplicates.
  if (!Array.isArray(input.days) || input.days.length === 0) {
    errors.push('days must be a non-empty array');
  } else if (input.days.some((d) => !DAY_SET.has(d))) {
    errors.push('days contains an invalid day key');
  } else if (new Set(input.days).size !== input.days.length) {
    errors.push('days contains duplicates');
  }

  // Time — strict HH:MM 24h.
  if (!TIME_RE.test(String(input.time || '')) || typeof input.time !== 'string') {
    errors.push('time must match strict HH:MM 24h format');
  }

  // recurring / enabled — strictly boolean.
  if (typeof input.recurring !== 'boolean') errors.push('recurring must be a boolean');
  if (typeof input.enabled !== 'boolean') errors.push('enabled must be a boolean');

  return { errors, cleanLabel };
}

/**
 * Validate a single alarm create/edit payload. Fails closed.
 *
 * @param {object} input
 * @param {object} [options]
 * @param {'create'|'edit'} [options.mode='create']
 * @param {object[]} [options.existingAlarms=[]] — current stored alarms (for the count cap).
 * @returns {{ok: boolean, errors: string[], value?: object}}
 *   On success, `value` is the input with its label control-char-stripped.
 */
export function validateAlarm(input, { mode = 'create', existingAlarms = [] } = {}) {
  const { errors, cleanLabel } = validateAlarmFields(input);

  // Id rules: required + well-formed in both modes. "Missing/malformed id when
  // editing" and "invalid generated id format when creating" collapse to the same
  // fail-closed check.
  if (!isValidAlarmId(input?.id)) {
    errors.push(mode === 'edit' ? 'id is missing or malformed' : 'generated id has an invalid format');
  }

  // Count cap of WARMUP_MAX_ALARMS across the project. On create the new alarm
  // adds one; on edit it replaces an existing id (no growth) unless the id is not
  // already present, in which case it grows like a create.
  const existing = Array.isArray(existingAlarms) ? existingAlarms : [];
  const idExists = isValidAlarmId(input?.id) && existing.some((a) => a?.id === input.id);
  const projectedCount = (mode === 'edit' && idExists) ? existing.length : existing.length + 1;
  if (projectedCount > WARMUP_MAX_ALARMS) {
    errors.push(`alarm count would exceed the maximum of ${WARMUP_MAX_ALARMS}`);
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, errors: [], value: { ...input, label: cleanLabel } };
}

/**
 * Validate a full alarms array: every entry valid, no duplicate ids, and the
 * count-of-20 cap across the whole list. Fails closed.
 * @returns {{ok: boolean, errors: string[]}}
 */
export function validateAlarmList(alarms) {
  const errors = [];
  if (!Array.isArray(alarms)) return { ok: false, errors: ['alarms must be an array'] };
  if (alarms.length > WARMUP_MAX_ALARMS) {
    errors.push(`alarm count ${alarms.length} exceeds the maximum of ${WARMUP_MAX_ALARMS}`);
  }

  const seenIds = new Set();
  alarms.forEach((alarm, index) => {
    if (!isValidAlarmId(alarm?.id)) {
      errors.push(`alarm[${index}] has a missing or malformed id`);
    } else if (seenIds.has(alarm.id)) {
      errors.push(`duplicate alarm id "${alarm.id}"`);
    } else {
      seenIds.add(alarm.id);
    }
    const { errors: fieldErrors } = validateAlarmFields(alarm);
    for (const err of fieldErrors) errors.push(`alarm[${index}]: ${err}`);
  });

  return { ok: errors.length === 0, errors };
}

/**
 * Build a full, stored alarm from a partial create payload. Generates an id when
 * absent, stamps createdAt, sets revision 1, computes nextRunAt, and strips label
 * control chars. Validates before building; throws on invalid input so a caller
 * cannot persist a malformed alarm.
 */
export function createAlarm(input = {}, { now = new Date(), existingAlarms = [] } = {}) {
  const id = isValidAlarmId(input.id) ? input.id : generateAlarmId();
  const draft = {
    id,
    label: stripControlChars(input.label ?? ''),
    enabled: typeof input.enabled === 'boolean' ? input.enabled : true,
    providers: Array.isArray(input.providers) ? [...input.providers] : [],
    days: Array.isArray(input.days) ? [...input.days] : [],
    time: input.time,
    recurring: typeof input.recurring === 'boolean' ? input.recurring : true,
  };
  const result = validateAlarm(draft, { mode: 'create', existingAlarms });
  if (!result.ok) {
    throw new Error(`Invalid alarm: ${result.errors.join('; ')}`);
  }
  return {
    ...draft,
    createdAt: now.toISOString(),
    nextRunAt: computeNextRunAt(draft, now),
    revision: 1,
  };
}

// ---------------------------------------------------------------------------
// Status file (new per-alarm shape) — local read/write. We deliberately do NOT
// reuse the scheduler's writeSessionWarmupStatus (which serializes only the old
// { providers } shape and would drop the new alarms map), and we do NOT modify
// the scheduler (Phase 2 owns it).
// ---------------------------------------------------------------------------

function readWarmupStatusFile() {
  try {
    const parsed = JSON.parse(readFileSync(STATUS_PATH, 'utf8'));
    return isPlainObject(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeWarmupStatusFile(status) {
  mkdirSync(ORBIT_DIR, { recursive: true });
  const tmp = `${STATUS_PATH}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(status, null, 2), 'utf8');
  renameSync(tmp, STATUS_PATH);
}

// ---------------------------------------------------------------------------
// Migration (#5) — the one hook outside this file (wired into config.js).
// ---------------------------------------------------------------------------

/**
 * Translate the OLD status shape into the new per-alarm shape. The legacy status
 * keyed last-fired date per provider: status.providers[provider] = dateKey. We map
 * each known-fired date to a SUCCEEDED occurrence under the legacy alarm so a
 * warmup does not immediately re-fire on the same day right after migration (the
 * real risk). We can't recover true success/failure, so known-fired == succeeded.
 *
 * Pure and idempotent: if the status already carries an `alarms` map it is left
 * untouched. Returns { changed, status }.
 */
export function migrateSessionWarmupStatus(oldStatus, { legacyTime = WARMUP_DEFAULT_TIME, now = new Date() } = {}) {
  const source = isPlainObject(oldStatus) ? oldStatus : {};
  if (isPlainObject(source.alarms)) {
    return { changed: false, status: source };
  }
  const providers = isPlainObject(source.providers) ? source.providers : {};
  const time = TIME_RE.test(String(legacyTime)) ? legacyTime : WARMUP_DEFAULT_TIME;
  const { hours, minutes } = parseTime(time);

  const migratedProviders = {};
  for (const [provider, dateKey] of Object.entries(providers)) {
    if (!PROVIDER_SET.has(provider)) continue;
    if (typeof dateKey !== 'string' || !DATE_KEY_RE.test(dateKey)) continue;
    const [year, month, day] = dateKey.split('-').map(Number);
    const firedAt = new Date(year, month - 1, day, hours, minutes, 0, 0).toISOString();
    migratedProviders[provider] = {
      occurrenceKey: `${LEGACY_ALARM_ID}:1:${dateKey}T${time}`,
      state: 'succeeded',
      attemptedAt: firedAt,
      completedAt: firedAt,
    };
  }

  if (Object.keys(migratedProviders).length === 0) {
    return { changed: false, status: source };
  }

  // Drop the stale top-level `providers` key so the old-shape writer can't
  // resurrect it; carry any other keys through untouched.
  const { providers: _legacyProviders, ...rest } = source;
  void _legacyProviders;
  void now;
  return {
    changed: true,
    status: {
      ...rest,
      alarms: {
        [LEGACY_ALARM_ID]: { providers: migratedProviders },
      },
    },
  };
}

/**
 * Migrate legacy session-warmup config into the new multi-alarm shape. Mutates
 * `config` in place and returns true iff it changed anything (so loadConfig folds
 * it into its save condition, exactly like applyModelStateMigration).
 *
 * Rules:
 *  - Trigger ONLY when settings.sessionWarmupAlarms is absent (undefined/missing).
 *    An intentionally empty array ([]) must NOT re-trigger or resurrect a legacy
 *    alarm — this is what makes the migration idempotent.
 *  - If the old singular settings.sessionWarmup exists, convert it into exactly
 *    one alarm with the DETERMINISTIC id LEGACY_ALARM_ID (never a fresh UUID), and
 *    translate the old status file into the new per-alarm shape.
 *  - Delete settings.sessionWarmup afterward so no stale writer resurrects it.
 *
 * @param {object} config
 * @param {object} [deps] — injectable for tests; default to the real status file.
 * @returns {boolean} changed
 */
export function applySessionWarmupAlarmsMigration(config, {
  now = new Date(),
  readStatus = readWarmupStatusFile,
  writeStatus = writeWarmupStatusFile,
} = {}) {
  if (!isPlainObject(config)) return false;
  if (!isPlainObject(config.settings)) config.settings = {};
  const settings = config.settings;

  // Absent === undefined/missing key ONLY. A present [] short-circuits here, so
  // the migration never runs twice and never resurrects a legacy alarm.
  if (Object.prototype.hasOwnProperty.call(settings, 'sessionWarmupAlarms')
      && settings.sessionWarmupAlarms !== undefined) {
    return false;
  }

  const legacy = settings.sessionWarmup;
  const hasLegacy = isPlainObject(legacy);
  const alarms = [];

  if (hasLegacy) {
    const time = TIME_RE.test(String(legacy.time || '')) ? legacy.time : WARMUP_DEFAULT_TIME;
    const days = [...LEGACY_ALARM_DAYS];
    alarms.push({
      id: LEGACY_ALARM_ID,
      label: '',
      enabled: legacy.enabled === true,
      providers: [...WARMUP_PROVIDERS],
      days,
      time,
      recurring: true,
      createdAt: now.toISOString(),
      nextRunAt: computeNextRunAt({ days, time }, now),
      revision: 1,
    });

    // Translate the old status file (best-effort). Write only when it actually
    // changed so we don't churn the file. Status is written BEFORE config is
    // persisted by loadConfig; both writes are atomic (tmp → rename), and the
    // status translation is idempotent, so a retry after a partial failure
    // converges rather than duplicating state.
    try {
      const migrated = migrateSessionWarmupStatus(readStatus(), { legacyTime: time, now });
      if (migrated.changed) writeStatus(migrated.status);
    } catch {
      // A status-file read/write hiccup must not abort the config migration; the
      // translation is idempotent and will be retried on the next load.
    }
  }

  settings.sessionWarmupAlarms = alarms;
  if (hasLegacy) delete settings.sessionWarmup;
  return true;
}
