// Compose the config object captured by createApp(). Disk config comes first so
// every top-level feature key remains available; runtime-derived paths and
// project metadata intentionally override their persisted counterparts.
export function composeServerAppConfig(diskConfig = {}, derivedConfig = {}) {
  const persisted = diskConfig && typeof diskConfig === 'object' ? diskConfig : {};
  const derived = derivedConfig && typeof derivedConfig === 'object' ? derivedConfig : {};
  return {
    ...persisted,
    ...derived,
    settings: derived.settings ?? persisted.settings ?? {},
    memtrace: derived.memtrace ?? persisted.memtrace ?? {},
    modelTiers: derived.modelTiers ?? persisted.modelTiers ?? {},
  };
}
