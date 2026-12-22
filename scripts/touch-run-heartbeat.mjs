import fs from 'node:fs';
import { dirname } from 'node:path';
const path = process.argv[2] || process.env.ORBIT_TOOL_HEARTBEAT;
if (!path) process.exit(0); // The shared hook is inert outside an Orbit run.
// Advisory only: healthy medium/high runs reason for 15–50 minutes without a
// tool call (2026-09-08 batch). No termination policy may depend on this file
// until production data establishes otherwise. This hook adds zero tokens.
//
// Because it is advisory, it must never fail. openSync creates the file but not
// its parent, so a run whose .orbit/runs/<row> directory did not exist yet made
// every PostToolUse hook throw ENOENT, and Codex printed "hook exited with code
// 1" after each tool call (observed on q11986 for hours while the run itself was
// perfectly healthy). Create the parent, and treat any remaining failure as the
// no-op this hook is documented to be.
try {
  // Hooks are inherited from user-level Codex configuration. A malformed or
  // stale environment value is not a reason to turn an advisory heartbeat into
  // a failing tool call.
  if (!path.endsWith('.heartbeat')) process.exit(0);
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.closeSync(fs.openSync(path, 'w'));
} catch { /* advisory: a heartbeat we could not write is not a tool failure */ }
