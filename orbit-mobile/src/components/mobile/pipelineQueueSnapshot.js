export function publishQueueSnapshot(snapshot, minimumVersion, applySnapshot, loadEnrichment) {
  const version = Number(snapshot?.dataVersion);
  const normalizedVersion = Number.isSafeInteger(version) && version >= 0 ? version : 0;
  if (normalizedVersion < minimumVersion) {
    return Object.freeze({ applied: false, stale: true, dataVersion: minimumVersion });
  }

  const entries = Array.isArray(snapshot?.entries) ? snapshot.entries : [];
  applySnapshot(entries);
  // Enrichment is deliberately detached from first paint. Rejections are
  // contained so optional data can never remove an authoritative queue card.
  void Promise.resolve().then(() => loadEnrichment(entries)).catch(() => {});
  return Object.freeze({
    applied: true,
    stale: false,
    dataVersion: Math.max(minimumVersion, normalizedVersion),
  });
}
