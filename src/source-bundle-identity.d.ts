// Types for the Node-side source→bundle identity helpers (#7173). Declared so
// `orbit-mobile/vite.config.ts` can stamp a build with the same identity the
// Orbit server, the finalization gate, and the rebuild reconciler verify.

export declare const SOURCE_IDENTITY_ALGORITHM: string;
export declare const BUILD_MANIFEST_FILENAME: string;

export interface SourceFingerprint {
  available: boolean;
  fingerprint: string | null;
  fileCount: number;
  algorithm: string;
  reason: string | null;
}

export interface BundleFreshnessClassification {
  status: 'fresh' | 'stale' | 'unknown';
  reason: string;
  manifestFingerprint: string | null;
  sourceFingerprint: string | null;
  manifestRevision: string | null;
  buildId: string | null;
}

export declare const FRESHNESS_STATUS: {
  readonly FRESH: 'fresh';
  readonly STALE: 'stale';
  readonly UNKNOWN: 'unknown';
};

export declare function looksBinary(buffer: Buffer): boolean;
export declare function normalizeForGitBlob(buffer: Buffer): Buffer;
export declare function gitBlobSha1(buffer: Buffer | string): string;
export declare function fingerprintFromBlobEntries(
  entries: Array<{ path: string; blob: string }>,
): { fingerprint: string | null; fileCount: number; algorithm: string };
export declare function fingerprintSourceDir(
  absSrcDir: string,
  opts?: { maxFiles?: number; readFile?: (path: string) => Buffer },
): SourceFingerprint;
export declare function fingerprintFromLsTree(lsTreeOutput: string, srcDir: string): SourceFingerprint;
export declare function parseBuildManifest(raw: string | Buffer | null): Record<string, unknown> | null;
export declare function readBuildManifestFromDir(
  absDistDir: string,
  opts?: { readFile?: (path: string) => Buffer },
): Record<string, unknown> | null;
export declare function classifyBundleFreshness(input: {
  manifest?: Record<string, unknown> | null;
  sourceFingerprint?: string | null;
  sourceAvailable?: boolean;
  sourceReason?: string | null;
}): BundleFreshnessClassification;
export declare function describeFreshnessReason(reason: string): string;
