interface PipelineActionResult {
  allowed: boolean;
  disabledReason: string | null;
  confirmationRequired: boolean;
}

interface PipelineActionPolicy {
  evaluatePipelineAction(action: string, item: unknown, context?: Record<string, unknown>): PipelineActionResult;
  isConflictPauseReason(reason: unknown): boolean;
  partialEvidence(item: unknown): Record<string, unknown>;
  partialOutcome(item: unknown): Record<string, unknown>;
}

declare const policy: PipelineActionPolicy;
export = policy;
