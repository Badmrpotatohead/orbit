import './modules/pipeline-item-contract.js';

const contract = globalThis.OrbitPipelineItemContract;

export const {
  PIPELINE_STATUS_CLASSIFICATIONS,
  RESOLUTION_EVIDENCE_KEYS,
  RESOLUTION_STAMPED_FIELDS,
  RUN_ACTIVITY_FALLBACK_FIELDS,
  RUN_COMPLETED_AT_LADDER,
  RUN_END_EVIDENCE_FIELDS,
  TERMINAL_PIPELINE_STATUSES,
  VERDICT_VISIBLE_STATUS,
  canonicalPipelineStatus,
  classifyPipelineStatus,
  hasActiveEvidenceReconciliation,
  columnNameFor,
  hasRecordedResolution,
  isTerminalPipelineStatus,
  mergeCanonicalPipelineItems,
  normalizeLiveProcess,
  normalizePipelineItem,
  normalizePipelineItems,
  normalizePipelineTransition,
  pipelineRenderKey,
  projectedStatusForVerdict,
  resolveRunActivityTime,
  resolveRunEndTime,
  runActivityTimeSql,
  runCompletedAtSql,
  timestampMs,
} = contract;

export default contract;
