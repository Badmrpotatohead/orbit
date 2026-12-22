export function persistGuidedOnboardingState({
  loadConfig,
  mutateConfig,
  saveConfig,
  mutator,
  shouldSave = true,
  syncLiveConfig = null,
} = {}) {
  if (typeof loadConfig !== 'function') throw new TypeError('loadConfig is required');
  if (typeof saveConfig !== 'function') throw new TypeError('saveConfig is required');
  if (typeof mutator !== 'function') throw new TypeError('mutator is required');

  if (typeof mutateConfig === 'function' && shouldSave === true) {
    let mutationResult = {};
    const transaction = mutateConfig((diskConfig) => {
      if (!diskConfig.settings || typeof diskConfig.settings !== 'object') diskConfig.settings = {};
      mutationResult = mutator(diskConfig) || {};
      return mutationResult;
    });
    const diskConfig = transaction.config;
    if (typeof syncLiveConfig === 'function') syncLiveConfig(diskConfig, mutationResult);
    return { diskConfig, ...mutationResult };
  }

  const diskConfig = loadConfig();
  if (!diskConfig.settings || typeof diskConfig.settings !== 'object') diskConfig.settings = {};

  const result = mutator(diskConfig) || {};
  const save = typeof shouldSave === 'function'
    ? shouldSave(result, diskConfig) !== false
    : shouldSave !== false;

  if (save) {
    saveConfig(diskConfig);
    if (typeof syncLiveConfig === 'function') syncLiveConfig(diskConfig, result);
  }

  return { diskConfig, ...result };
}
