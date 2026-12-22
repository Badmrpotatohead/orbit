export interface PwaBuildIdentity {
  buildId: string;
  version: string;
  buildTime: string;
  revision: string;
  prompt: string | null;
  // #7173 — identity of the source this bundle was compiled from. Present on
  // every build stamped after the source-to-bundle freshness contract; null on a
  // bundle built before it, which is itself a freshness signal.
  sourceFingerprint?: string | null;
}

export const runningPwaBuild: PwaBuildIdentity = {
  buildId: __BUILD_ID__,
  version: __APP_VERSION__,
  buildTime: __BUILD_TIME__,
  revision: __BUILD_REVISION__,
  prompt: __BUILD_PROMPT__,
  sourceFingerprint: __BUILD_SOURCE_FINGERPRINT__,
};
