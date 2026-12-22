'use strict';
// Pure helpers for Sentry crash-reporting DSN resolution + consent gating.
// Kept dependency-free and CommonJS so both electron/main.js (at boot) and the
// node:test suite can use them without pulling in Electron. See design doc
// context/design-memtrace-first-tier.md (telemetry section).

// DSN precedence: explicit env override → vault (opt-in flag) → build-time baked
// value → none. Returns null when no DSN is available (Sentry stays disabled).
function resolveEffectiveSentryDsn({ envDsn = '', vaultFlagOn = false, vaultGet = null, bakedDsn = '' } = {}) {
  if (envDsn) return String(envDsn);
  if (vaultFlagOn && typeof vaultGet === 'function') {
    try {
      const v = vaultGet();
      if (v) return String(v);
    } catch { /* vault unavailable — fall through */ }
  }
  if (bakedDsn) return String(bakedDsn);
  return null;
}

// Opt-in: crash reporting is OFF unless the user has explicitly consented.
function crashReportingConsentGranted(settings) {
  return settings?.crashReportingConsent === true;
}

// Event-time gate (used in beforeSend) so revoking consent stops sending immediately.
function shouldSendCrashEvent(consent) {
  return consent === true;
}

// Init-time gate for Sentry.init({ enabled }). Requires a DSN, explicit consent,
// and a production build (or an explicit SENTRY_ENABLED override for dev testing).
function crashReportingEnabled({ dsn = null, packaged = false, sentryEnabledEnv = false, consent = false } = {}) {
  return !!dsn && consent === true && (packaged === true || sentryEnabledEnv === true);
}

module.exports = {
  resolveEffectiveSentryDsn,
  crashReportingConsentGranted,
  shouldSendCrashEvent,
  crashReportingEnabled,
};
