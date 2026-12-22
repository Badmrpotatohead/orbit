export function excludeArchivedPipelineItems(items = [], queueRowStatusById = new Map()) {
  return items.filter((item) => {
    const queueRowId = Number(item?.queueRowId);
    const canonicalStatus = Number.isFinite(queueRowId)
      ? queueRowStatusById.get(queueRowId)
      : null;
    return String(canonicalStatus || item?.status || '').trim().toLowerCase() !== 'archived';
  });
}
