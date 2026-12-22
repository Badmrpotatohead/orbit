export async function getGitHubSignInCapability() {
  // Returning sign-in is hosted by api.sivants.com. Its availability therefore
  // does not depend on a developer OAuth app being configured in this vault.
  return { available: true, missingKeys: [], reason: null };
}

function failureCause(stage) {
  switch (stage) {
    case 'startup':
      return 'GitHub sign-in could not start its local authorization listener — use Google, or try GitHub again';
    case 'github-authorization':
      return 'GitHub sign-in could not complete GitHub authorization — use Google, or try GitHub again';
    case 'orbit-account':
      return 'GitHub sign-in could not activate your Orbit account — use Google, or try GitHub again';
    case 'provisioning':
      return 'GitHub sign-in succeeded, but Orbit could not finish setting up this machine — use Google, or retry GitHub sign-in';
    default:
      return 'GitHub sign-in could not start — use Google, or try GitHub again';
  }
}

export function getGitHubSignInFailure({ stage, incidentId, timedOut = false } = {}) {
  const safeIncidentId = String(incidentId || '').trim();
  if (!safeIncidentId) throw new Error('GitHub sign-in failures require an incident ID');
  const cause = timedOut
    ? 'GitHub sign-in timed out — use Google, or try GitHub again'
    : failureCause(stage);
  return {
    referenceId: safeIncidentId,
    error: `${cause}. Reference ID: ${safeIncidentId}.`,
  };
}
