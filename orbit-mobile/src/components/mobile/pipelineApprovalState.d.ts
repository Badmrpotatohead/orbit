export interface PipelineApprovalDecision {
  approvable: boolean;
  authoritativeApproved: boolean;
  needsApprovalToRetry: boolean;
  receiptProblem: boolean;
  showApprovalWarning: boolean;
  showApprovalControls: boolean;
  showApprovalProvenance: boolean;
  approvalProvenanceText: string;
}

export function currentApprovalDecision(entry: unknown): PipelineApprovalDecision;
export function currentlyApprovable(entry: unknown): boolean;
export function historicalApprovalProvenanceText(provenance: unknown): string;
