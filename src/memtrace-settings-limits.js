export const MEMTRACE_LIMIT_KEYS = Object.freeze([
  'MEMTRACE_CPU_BUDGET_CORES',
  'MEMTRACE_MAX_THREADS',
  'MEMTRACE_SIDECAR_PRIORITY',
  'MEMTRACE_CPU_IDLE_BOOST',
]);

const MEMTRACE_LIMIT_KEY_SET = new Set(MEMTRACE_LIMIT_KEYS);

function _extractFirstJsonObject(text) {
  const source = String(text || '');
  const start = source.indexOf('{');
  if (start < 0) throw new Error('Memtrace settings output did not contain JSON.');
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < source.length; i += 1) {
    const char = source[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error('Memtrace settings JSON was incomplete.');
}

export function parseMemtraceSettingsOutput(stdout, stderr = '') {
  const candidates = [stdout, stderr, `${stdout || ''}\n${stderr || ''}`, `${stderr || ''}\n${stdout || ''}`];
  let lastError = null;
  for (const candidate of candidates) {
    if (!String(candidate || '').includes('{')) continue;
    try {
      const parsed = JSON.parse(_extractFirstJsonObject(candidate));
      if (Array.isArray(parsed?.settings)) return parsed;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('Memtrace settings output did not contain a settings payload.');
}

export function selectMemtraceLimitSettings(payload) {
  const byKey = new Map((payload?.settings || []).filter(setting => MEMTRACE_LIMIT_KEY_SET.has(setting?.key)).map(setting => [setting.key, setting]));
  return MEMTRACE_LIMIT_KEYS.map(key => byKey.get(key)).filter(Boolean);
}

export function validateMemtraceLimitValue(setting, requestedValue) {
  if (!setting || !MEMTRACE_LIMIT_KEY_SET.has(setting.key)) {
    return { ok: false, error: 'Unknown Memtrace CPU limit setting.' };
  }
  if (requestedValue === 'default') return { ok: true, cliValue: 'default' };
  const control = setting.control || {};
  if (control.type === 'toggle') {
    if (requestedValue === true || requestedValue === 'on') return { ok: true, cliValue: 'on' };
    if (requestedValue === false || requestedValue === 'off') return { ok: true, cliValue: 'off' };
    return { ok: false, error: `${setting.title || setting.key} must be on or off.` };
  }
  if (control.type !== 'slider') return { ok: false, error: 'Unsupported Memtrace CPU limit control.' };
  if (requestedValue === 'auto') {
    return control.hasAuto
      ? { ok: true, cliValue: 'auto' }
      : { ok: false, error: `${setting.title || setting.key} does not support Auto.` };
  }
  const value = typeof requestedValue === 'number' ? requestedValue : Number(requestedValue);
  const min = Number(control.min);
  const max = Number(control.max);
  const step = Number(control.step);
  if (!Number.isFinite(value) || !Number.isFinite(min) || !Number.isFinite(max) || value < min || value > max) {
    return { ok: false, error: `${setting.title || setting.key} must be between ${control.min} and ${control.max}.` };
  }
  if (Number.isFinite(step) && step > 0) {
    const steps = (value - min) / step;
    if (Math.abs(steps - Math.round(steps)) > 1e-8) {
      return { ok: false, error: `${setting.title || setting.key} must use increments of ${control.step}.` };
    }
  }
  return { ok: true, cliValue: String(value) };
}

