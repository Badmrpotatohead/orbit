export interface PwaUpdateBuild {
  buildId: string;
  version?: string;
  buildTime?: string;
  prompt?: string;
  /** #7173 — identity of the app source this deployed bundle was built from. */
  sourceFingerprint?: string | null;
}

/** #7173 — what `/mobile/source-freshness.json` reports about the serving checkout. */
export interface PwaSourceFreshness {
  status: 'fresh' | 'stale' | 'unknown';
  reason: string;
  detail: string;
  deployedBundle: { buildId: string | null; revision: string | null; sourceFingerprint: string | null };
  integratedSource: { fingerprint: string | null; fileCount: number | null };
  rebuild: { id: string; command: string; instruction: string; detectedAt: string } | null;
  recovery: { command: string; instruction: string } | null;
  checkedAt: string;
}

export type PwaDeploymentState =
  | 'up-to-date'
  | 'newer-deployed'
  | 'bundle-behind-source'
  | 'source-unverified';

export declare const DEPLOYMENT_STATE: {
  readonly UP_TO_DATE: 'up-to-date';
  readonly NEWER_DEPLOYED: 'newer-deployed';
  readonly BUNDLE_BEHIND_SOURCE: 'bundle-behind-source';
  readonly SOURCE_UNVERIFIED: 'source-unverified';
};

export interface PwaUpdateResult {
  status:
    | 'current'
    | 'reloading'
    | 'offline'
    | 'failed'
    | 'busy'
    | 'deployment-mismatch'
    | 'deployment-behind'
    | 'bundle-behind-source';
  build?: PwaUpdateBuild;
  buildId?: string;
  freshness?: PwaSourceFreshness | null;
  deploymentState?: PwaDeploymentState;
  error?: string;
}

export interface PwaNewestBuildResult {
  status: 'ok' | 'offline' | 'failed' | 'deployment-behind';
  build?: PwaUpdateBuild;
  freshness?: PwaSourceFreshness | null;
  error?: string;
}

export declare function consumePwaUpdateResult(storage: Storage, runningBuildId: string): string | null;
export declare function fetchSourceFreshness(fetchImpl?: typeof fetch): Promise<PwaSourceFreshness | null>;
export declare function classifyDeploymentState(input: {
  runningBuildId?: string;
  build?: PwaUpdateBuild | null;
  freshness?: PwaSourceFreshness | null;
}): { state: PwaDeploymentState; bundleBehindSource: boolean; freshness: PwaSourceFreshness | null };
export declare function createPwaUpdateController(): {
  check(input: { runningBuildId: string }): Promise<PwaUpdateResult>;
  force(input: { runningBuildId: string }): Promise<PwaUpdateResult>;
  newestBuild(): Promise<PwaNewestBuildResult>;
};
