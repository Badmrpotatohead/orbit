export const MEMTRACE_SERVER_LICENSE_SERVICE = 'memtrace-server-license';
export const MEMTRACE_SERVER_LICENSE_REFRESH_MS = 6 * 60 * 60 * 1000;
export const MEMTRACE_SERVER_LICENSE_MAX_BACKOFF_MS = 60 * 60 * 1000;
export const MEMTRACE_SERVER_LICENSE_DEFAULT_TTL_HOURS = 72;

function nowIso(nowMs = Date.now()) {
  return new Date(nowMs).toISOString();
}

function parsePayload(raw) {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    const license = typeof parsed.license === 'string' ? parsed.license.trim() : '';
    const issuedAt = typeof parsed.issued_at === 'string' ? parsed.issued_at : '';
    const ttlHours = Number(parsed.ttl_hours);
    if (!license || !issuedAt || !Number.isFinite(ttlHours) || ttlHours <= 0) return null;
    const issuedMs = Date.parse(issuedAt);
    if (!Number.isFinite(issuedMs)) return null;
    return { license, issued_at: issuedAt, ttl_hours: ttlHours };
  } catch {
    return null;
  }
}

export function isMemtraceServerLicenseExpired(payload, nowMs = Date.now()) {
  const parsed = typeof payload === 'string' ? parsePayload(payload) : payload;
  if (!parsed) return true;
  const issuedMs = Date.parse(parsed.issued_at);
  const ttlMs = Number(parsed.ttl_hours) * 60 * 60 * 1000;
  return !Number.isFinite(issuedMs) || !Number.isFinite(ttlMs) || nowMs >= issuedMs + ttlMs;
}

export function readMemtraceServerLicenseFromVault(getSecret, nowMs = Date.now(), { allowExpired = false } = {}) {
  let raw = null;
  try {
    raw = getSecret(MEMTRACE_SERVER_LICENSE_SERVICE);
  } catch {
    return null;
  }
  const payload = parsePayload(raw);
  if (!payload) return null;
  if (!allowExpired && isMemtraceServerLicenseExpired(payload, nowMs)) return null;
  return payload;
}

export function serializeMemtraceServerLicensePayload(payload, nowMs = Date.now()) {
  const license = typeof payload?.license === 'string' ? payload.license.trim() : '';
  if (!license) throw new Error('missing Memtrace license');
  const issuedAt = typeof payload?.issued_at === 'string' && payload.issued_at.trim()
    ? payload.issued_at.trim()
    : nowIso(nowMs);
  const ttlHours = Number(payload?.ttl_hours || MEMTRACE_SERVER_LICENSE_DEFAULT_TTL_HOURS);
  if (!Number.isFinite(Date.parse(issuedAt))) throw new Error('invalid Memtrace license issued_at');
  if (!Number.isFinite(ttlHours) || ttlHours <= 0) throw new Error('invalid Memtrace license ttl_hours');
  return JSON.stringify({ license, issued_at: issuedAt, ttl_hours: ttlHours });
}

export class MemtraceLicenseRefresher {
  constructor({
    apiBaseUrl,
    getJwt,
    getCached,
    setCached,
    clearCached,
    fetchImpl = globalThis.fetch,
    log = () => {},
    onLicenseStored = () => {},
    onLicenseRevoked = () => {},
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
    now = () => Date.now(),
  } = {}) {
    this.apiBaseUrl = String(apiBaseUrl || '').replace(/\/+$/, '');
    this.getJwt = getJwt;
    this.getCached = getCached;
    this.setCached = setCached;
    this.clearCached = clearCached;
    this.fetchImpl = fetchImpl;
    this.log = log;
    this.onLicenseStored = onLicenseStored;
    this.onLicenseRevoked = onLicenseRevoked;
    this.setTimeoutImpl = setTimeoutImpl;
    this.clearTimeoutImpl = clearTimeoutImpl;
    this.now = now;
    this.timer = null;
    this.inFlight = false;
    this.backoffMs = 30_000;
  }

  start() {
    this.schedule(0);
  }

  stop() {
    if (this.timer) this.clearTimeoutImpl(this.timer);
    this.timer = null;
  }

  schedule(delayMs) {
    this.stop();
    this.timer = this.setTimeoutImpl(() => {
      this.refresh().catch((err) => this.log(`[memtrace-license] refresh failed: ${err?.message || err}`));
    }, Math.max(0, delayMs));
    this.timer.unref?.();
  }

  async refresh() {
    if (this.inFlight) return { ok: false, skipped: 'in-flight' };
    this.inFlight = true;
    try {
      const jwt = await this.getJwt?.();
      if (!jwt) {
        this.schedule(MEMTRACE_SERVER_LICENSE_REFRESH_MS);
        return { ok: false, skipped: 'no-jwt' };
      }

      const cached = await this.getCached?.({ allowExpired: true });
      if (cached && !isMemtraceServerLicenseExpired(cached, this.now())) {
        this.schedule(MEMTRACE_SERVER_LICENSE_REFRESH_MS);
        return { ok: true, skipped: 'cache-valid' };
      }

      const response = await this.fetchImpl(`${this.apiBaseUrl}/memtrace/license`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${jwt}` },
      });

      if (response.status === 401 || response.status === 403) {
        await this.clearCached?.();
        this.backoffMs = 30_000;
        this.log(`[memtrace-license] server license revoked (status ${response.status}); cached license cleared`);
        await this.onLicenseRevoked?.();
        this.schedule(MEMTRACE_SERVER_LICENSE_REFRESH_MS);
        return { ok: false, revoked: true, status: response.status };
      }

      if (!response.ok) {
        this.log(`[memtrace-license] server license fetch unavailable (status ${response.status}); keeping cached license`);
        this.scheduleBackoff();
        return { ok: false, transient: true, status: response.status };
      }

      const payload = await response.json();
      const serialized = serializeMemtraceServerLicensePayload(payload, this.now());
      await this.setCached?.(serialized);
      this.backoffMs = 30_000;
      this.log('[memtrace-license] server license cached in vault');
      await this.onLicenseStored?.();
      this.schedule(MEMTRACE_SERVER_LICENSE_REFRESH_MS);
      return { ok: true, stored: true };
    } catch (err) {
      this.log(`[memtrace-license] server license fetch failed; keeping cached license (${err?.message || err})`);
      this.scheduleBackoff();
      return { ok: false, transient: true, error: err?.message || String(err) };
    } finally {
      this.inFlight = false;
    }
  }

  scheduleBackoff() {
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, MEMTRACE_SERVER_LICENSE_MAX_BACKOFF_MS);
    this.schedule(delay);
  }
}
