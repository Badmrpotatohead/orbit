// scripts/test-finalize-result-paths.mjs — result-file coverage guard for #2991a
//
// Static fixture checks for observe-only result-file writes added outside the
// main process-exit path. These guard the important invariants: authoritative
// facts only, queue-row ids, project-root writes, and terminal-failure null exits.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const server = readFileSync(join(root, 'src', 'server.js'), 'utf8');
const coordinator = readFileSync(join(root, 'src', 'coordinator', 'OrbitNativeCoordinator.js'), 'utf8');
const queueRoute = readFileSync(join(root, 'src', 'routes', 'queue.js'), 'utf8');

let failures = 0;
function assert(cond, msg) {
  if (cond) console.log(`  ok  - ${msg}`);
  else {
    failures++;
    console.error(`  FAIL - ${msg}`);
  }
}

console.log('server finalize result paths:');
assert(/exitCode:\s*null[\s\S]{0,260}label:\s*'terminal-failure'/.test(server), 'terminal failure writes exitCode null');
assert(!/label:\s*'terminal-failure'[\s\S]{0,500}sessionResult/.test(server), 'terminal failure does not use legacy sessionResult');
assert(/label:\s*'aider'/.test(server) && /_aiderHeadBefore/.test(server), 'aider captures pre-run head');
assert(/label:\s*'qubic-themed-build'/.test(server) && /_qubicHeadBefore/.test(server), 'qubic themed build captures pre-run head');
assert(/agentSummary:\s*null[\s\S]{0,260}label:\s*'parked-pty-safety-net'/.test(server), 'parked PTY result omits scraped agent summary');

console.log('coordinator finalize result path:');
assert(/_resolveSubtaskQueueRow/.test(coordinator), 'coordinator maps subtask to prompt row');
assert(/queue_entry_id/.test(coordinator), 'coordinator uses queue_entry_id mapping');
assert(/writeResultFileAtomic\(row\.id,\s*resultObj,\s*projectRoot\)/.test(coordinator), 'coordinator writes by prompt row id in project root');
assert(/headBefore\s*=\s*this\._getLastCommit\(worktreePath\)/.test(coordinator), 'coordinator captures worktree head before spawn');
assert(/timed out \(watchdog\)[\s\S]{0,320}exitCode:\s*null/.test(coordinator), 'coordinator timeout writes honest unknown exit code');
assert(/catch \(err\)[\s\S]{0,360}exitCode:\s*null/.test(coordinator), 'coordinator catch writes honest unknown exit code');

console.log('queue route finalize result path:');
assert(/writeQueueRouteResultFileObserveOnly/.test(queueRoute), 'queue route has force-cancel result helper');
assert(/label:\s*'queue-force-cancel'/.test(queueRoute), 'force-cancel fallback writes a result file');
assert(/exitCode:\s*null/.test(queueRoute), 'force-cancel fallback uses exitCode null');

if (failures > 0) {
  console.error(`\n${failures} finalize result path check(s) FAILED`);
  process.exit(1);
}
console.log('\nAll finalize result path checks passed.');
