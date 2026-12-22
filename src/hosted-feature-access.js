const reasons = Object.freeze({
  apollo: 'Apollo uses hosted AI on your Sivants account.',
  checks: 'Hosted AI checks use your Sivants account.',
  remote: 'Remote access connects your devices through your Sivants account.',
  memtrace: 'Memtrace uses a licence issued to your Sivants account.',
  pro: 'A Pro subscription belongs to your Sivants account.',
});

export function hostedFeatureAccess(feature, signedIn, flags) {
  if (!Object.hasOwn(reasons, feature) || !flags) return { message: 'Orbit could not check access. Try again when connected.' };
  if (feature === 'pro' && flags.purchasesPaused) return { message: 'Pro purchases are paused during the alpha.' };
  if (feature === 'memtrace' && flags.memtraceAvailable === false) return { message: 'Memtrace licensing is currently unavailable.' };
  if ((feature === 'checks' || feature === 'apollo') && flags.hostedAiAllowed === false) {
    return { message: 'Your account does not currently have access to hosted AI.' };
  }
  if (feature !== 'remote' && flags.alphaAccessRequired && signedIn) return { message: 'This feature requires an account with alpha access.' };
  if (signedIn) return { allowed: true };
  return { signIn: true, message: feature !== 'remote' && flags.alphaAccessRequired ? 'An approved alpha account is required for this feature.' : reasons[feature] };
}
