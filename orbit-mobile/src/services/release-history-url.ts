/**
 * The server's unified history projection combines legacy, dispatch, and
 * remote builds. Keep this route construction separate so the client/server
 * contract can be exercised by the release router test.
 */
export function mobileBuildsUnifiedHistoryUrl(project: string): string {
  return `/release/builds/${encodeURIComponent(project)}/history`;
}
