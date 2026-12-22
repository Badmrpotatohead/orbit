import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  resolveEffectiveSentryDsn,
  crashReportingConsentGranted,
  shouldSendCrashEvent,
  crashReportingEnabled,
} = require('../src/sentry-consent.cjs');

test('resolveEffectiveSentryDsn honors precedence env > vault > baked > none', () => {
  // env wins over everything
  assert.equal(
    resolveEffectiveSentryDsn({ envDsn: 'env-dsn', vaultFlagOn: true, vaultGet: () => 'vault-dsn', bakedDsn: 'baked-dsn' }),
    'env-dsn',
  );
  // vault only when the opt-in flag is on
  assert.equal(
    resolveEffectiveSentryDsn({ envDsn: '', vaultFlagOn: true, vaultGet: () => 'vault-dsn', bakedDsn: 'baked-dsn' }),
    'vault-dsn',
  );
  // vault flag off → skip vault, fall to baked
  assert.equal(
    resolveEffectiveSentryDsn({ envDsn: '', vaultFlagOn: false, vaultGet: () => 'vault-dsn', bakedDsn: 'baked-dsn' }),
    'baked-dsn',
  );
  // baked used when nothing else
  assert.equal(resolveEffectiveSentryDsn({ bakedDsn: 'baked-dsn' }), 'baked-dsn');
  // nothing available → null
  assert.equal(resolveEffectiveSentryDsn({}), null);
  assert.equal(resolveEffectiveSentryDsn({ envDsn: '', bakedDsn: '' }), null);
});

test('resolveEffectiveSentryDsn tolerates a throwing vault getter', () => {
  assert.equal(
    resolveEffectiveSentryDsn({ vaultFlagOn: true, vaultGet: () => { throw new Error('keytar down'); }, bakedDsn: 'baked-dsn' }),
    'baked-dsn',
  );
});

test('crash reporting is opt-in — off unless consent is exactly true', () => {
  assert.equal(crashReportingConsentGranted(undefined), false);
  assert.equal(crashReportingConsentGranted({}), false);
  assert.equal(crashReportingConsentGranted({ crashReportingConsent: false }), false);
  assert.equal(crashReportingConsentGranted({ crashReportingConsent: 'true' }), false);
  assert.equal(crashReportingConsentGranted({ crashReportingConsent: true }), true);
});

test('shouldSendCrashEvent drops events unless consent is true', () => {
  assert.equal(shouldSendCrashEvent(true), true);
  assert.equal(shouldSendCrashEvent(false), false);
  assert.equal(shouldSendCrashEvent(undefined), false);
});

test('crashReportingEnabled requires dsn AND consent AND (packaged OR SENTRY_ENABLED)', () => {
  // the happy path
  assert.equal(crashReportingEnabled({ dsn: 'd', packaged: true, consent: true }), true);
  assert.equal(crashReportingEnabled({ dsn: 'd', packaged: false, sentryEnabledEnv: true, consent: true }), true);
  // missing any requirement disables
  assert.equal(crashReportingEnabled({ dsn: '', packaged: true, consent: true }), false, 'no dsn → off');
  assert.equal(crashReportingEnabled({ dsn: 'd', packaged: true, consent: false }), false, 'no consent → off');
  assert.equal(crashReportingEnabled({ dsn: 'd', packaged: false, sentryEnabledEnv: false, consent: true }), false, 'dev without override → off');
  assert.equal(crashReportingEnabled({}), false);
});
