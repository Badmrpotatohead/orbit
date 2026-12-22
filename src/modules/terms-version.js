// Keep the accepted terms version in one module shared by Electron main and
// the dashboard renderer. The API account is authoritative; local settings
// only cache the version after a successful acceptance.
export const ORBIT_TOS_VERSION = '2026-07-12';

export function isTermsVersionOutdated(accountVersion) {
  const version = String(accountVersion || '').trim();
  return !version || version < ORBIT_TOS_VERSION;
}

export function needsTermsAcceptance(account = {}) {
  return account?.loggedIn === true && isTermsVersionOutdated(account?.terms_version ?? account?.termsVersion);
}
