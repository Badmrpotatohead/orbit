// Keep mobile placement and ordering on the desktop Pipeline contract.
// Install the completion-verdict authority and item contract before the store
// so the browser path never executes a CommonJS require() branch.
import '../../../../src/completion-verdict-reader.cjs';
import '../../../../src/modules/pipeline-item-contract.js';
import '../../../../src/modules/pipeline-store.js';

const desktopPipelineStore = globalThis.OrbitPipelineStore;

if (!desktopPipelineStore) {
  throw new Error('Orbit Pipeline ordering contract is unavailable');
}

export const PIPELINE_SECTION_ORDER = Object.freeze([...desktopPipelineStore.PIPELINE_SECTIONS]);
const SECTION_RANK = new Map(PIPELINE_SECTION_ORDER.map((section, index) => [section, index]));

export function pipelineSectionFor(entry) {
  return desktopPipelineStore.derivePresentation(entry).section;
}

function numericQueuePosition(entry) {
  const position = Number(entry?.queueDisplay?.position);
  return Number.isFinite(position) && position > 0 ? position : Number.POSITIVE_INFINITY;
}

function numericQueueRowId(entry) {
  const queueRowId = Number(entry?.queueRowId ?? entry?.id);
  return Number.isFinite(queueRowId) ? queueRowId : 0;
}

function activeSortTime(entry) {
  for (const value of [
    entry?.updatedAt,
    entry?.updated_at,
    entry?.updated,
    entry?.time,
    entry?.timestamp,
    entry?.createdAt,
    entry?.created_at,
    entry?.created,
  ]) {
    if (value == null || value === '') continue;
    const parsed = typeof value === 'number' ? value : Date.parse(String(value));
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function stableEntryKey(entry) {
  return String(
    entry?.renderKey
      ?? entry?.id
      ?? `${entry?.project ?? ''}:${entry?.promptNumber ?? entry?.number ?? ''}`,
  );
}

/**
 * Match desktop section order and tie-breakers without using observation
 * recency ahead of the server-owned queue position.
 */
export function sortPipelineEntries(entries) {
  return [...(Array.isArray(entries) ? entries : [])]
    .map((entry, sourceIndex) => ({ entry, sourceIndex, section: pipelineSectionFor(entry) }))
    .sort((left, right) => {
      const sectionDelta = (SECTION_RANK.get(left.section) ?? Number.MAX_SAFE_INTEGER)
        - (SECTION_RANK.get(right.section) ?? Number.MAX_SAFE_INTEGER);
      if (sectionDelta) return sectionDelta;

      const leftPosition = numericQueuePosition(left.entry);
      const rightPosition = numericQueuePosition(right.entry);
      if (leftPosition !== rightPosition) return leftPosition - rightPosition;

      const queueRowDelta = numericQueueRowId(right.entry) - numericQueueRowId(left.entry);
      if (queueRowDelta) return queueRowDelta;

      const timeDelta = activeSortTime(right.entry) - activeSortTime(left.entry);
      if (timeDelta) return timeDelta;

      const keyDelta = stableEntryKey(left.entry).localeCompare(stableEntryKey(right.entry));
      return keyDelta || left.sourceIndex - right.sourceIndex;
    })
    .map(({ entry }) => entry);
}
