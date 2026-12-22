const FIRST_LAUNCH_OAUTH_WINDOW_MS = 5 * 60_000;

function _accountSource(account) {
  return account?.account && typeof account.account === 'object' ? account.account : (account || {});
}

// The hosted account is authoritative for whether this sign-in created a new
// account. Explicit API flags win. Older API responses do not carry that flag,
// so an account created during the OAuth listener's five-minute lifetime is the
// backwards-compatible signal; every older account is returning.
export function resolveFirstLaunchAccountPath(account, {
  now = Date.now(),
  oauthWindowMs = FIRST_LAUNCH_OAUTH_WINDOW_MS,
} = {}) {
  const source = _accountSource(account);
  const explicit = [
    account?.is_new_account,
    account?.isNewAccount,
    account?.new_account,
    source?.is_new_account,
    source?.isNewAccount,
    source?.new_account,
  ].find(value => typeof value === 'boolean');
  if (explicit === true) return 'first_time';
  if (explicit === false) return 'returning';

  const createdAt = Date.parse(
    source?.created_at || source?.createdAt || account?.created_at || account?.createdAt || '',
  );
  const ageMs = Number(now) - createdAt;
  if (Number.isFinite(createdAt) && ageMs >= 0 && ageMs <= oauthWindowMs) return 'first_time';
  return 'returning';
}

export { FIRST_LAUNCH_OAUTH_WINDOW_MS };
