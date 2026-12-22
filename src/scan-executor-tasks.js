// The reviewed launch operation list is shared by admission and dispatch.
// Prefixes are deliberately insufficient: background cleanup also has some
// launch-* names, and must never enter the reserved worker.
export const LAUNCH_SCAN_OPERATIONS = Object.freeze([
  'launch-prepare-claim', 'launch-recover-row', 'launch-stranded-work',
  'launch-harness', 'launch-bootstrap-write', 'launch-token-hash',
  'launch-token-compare', 'launch-preamble', 'launch-agent-trust',
  'launch-grok-registered-trust', 'launch-codex-hook-trust',
  'launch-pty-git-guard', 'launch-pty-capture-write',
]);

export function isLaunchScanTask(name) {
  return name === 'cli-probe' || LAUNCH_SCAN_OPERATIONS.includes(name);
}
