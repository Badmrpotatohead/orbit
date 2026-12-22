export function backfillVeteranQubicTourMilestones(config = {}) {
  const settings = config.settings;
  if (!settings || typeof settings !== 'object') return { changed: false };

  const milestones = settings.onboardingMilestones;
  const veteranInstall = settings.onboardingComplete === true ||
    milestones?.completedOnboarding === true ||
    milestones?.firstPromptShipped === true;
  if (!veteranInstall || milestones?.qubicBuilt === true) return { changed: false };

  settings.onboardingMilestones = { ...(milestones || {}) };
  settings.onboardingMilestones.qubicBuilt = true;
  settings.onboardingMilestones.completedOnboarding = true;
  return { changed: true, milestones: settings.onboardingMilestones };
}
