export type MobileAgentLaunchState = 'accepted' | 'starting' | 'succeeded' | 'refused' | 'failed';

export interface MobileAgentLaunchOperation {
  ok?: boolean;
  accepted?: boolean;
  operationId?: string;
  launchRequestId?: string;
  state?: MobileAgentLaunchState;
  phase?: string;
  elapsedMs?: number;
  sessionId?: string;
  reason?: string;
  message?: string;
  error?: string;
  phoneInitiated?: boolean;
}

export declare const MOBILE_AGENT_LAUNCH_TERMINAL_STATES: ReadonlySet<string>;
export declare const MOBILE_AGENT_LAUNCH_POLL_INTERVAL_MS: number;
export declare class MobileAgentLaunchOutcomeError extends Error {
  state: 'refused' | 'failed';
  operation: MobileAgentLaunchOperation;
}
export declare function createMobileAgentLaunchRequestId(): string;
export declare function describeMobileAgentLaunchProgress(operation: MobileAgentLaunchOperation): string;
export declare function waitForMobileAgentLaunch(
  initialOperation: MobileAgentLaunchOperation,
  readOperation: (operationId: string) => Promise<MobileAgentLaunchOperation>,
  options?: { pollIntervalMs?: number; signal?: AbortSignal; onProgress?: (operation: MobileAgentLaunchOperation) => void },
): Promise<MobileAgentLaunchOperation>;
