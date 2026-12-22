// #4028 — Verifies the Codex PTY exec-mode command line is recognized as an
// Orbit-managed agent by BOTH the JS fingerprint regex (src/server.js
// _agentProcessHasOrbitFingerprint) and the PowerShell process-sweep regex.
// Run: node scripts/test-codex-pty-exec-fingerprint.mjs
import { spawnSync } from '../src/managed-child-process.js';

// Representative new PTY exec command line (node + codex.js entry, stdin pipe).
const PTY_EXEC_CMD =
  'Get-Content -Raw C:\\Users\\u\\.orbit\\prompt-q123.txt | & ' +
  'C:\\Program Files\\nodejs\\node.exe ' +
  'C:\\Users\\u\\AppData\\Roaming\\npm\\node_modules\\@openai\\codex\\bin\\codex.js ' +
  'exec --dangerously-skip-permissions --skip-git-repo-check --cd "C:\\Sivants Projects\\Orbit" ' +
  '-c model_reasoning_effort="medium" --model gpt-5';

// The HEADLESS codex command must still match (regression guard).
const HEADLESS_EXEC_CMD =
  'C:\\...\\node.exe C:\\...\\codex.js exec --dangerously-skip-permissions ' +
  '--skip-git-repo-check --json --cd "C:\\Sivants Projects\\Orbit" --output-last-message C:\\...\\last.txt';

// Must NOT match — an unrelated process.
const UNRELATED_CMD = 'C:\\Windows\\System32\\notepad.exe C:\\Users\\u\\notes.txt';

// Mirror of src/server.js _agentProcessHasOrbitFingerprint codex branch.
const JS_CODEX_FINGERPRINT =
  /orbit_codex_run_anchor|--dangerously-bypass-approvals-and-sandbox|--dangerously-skip-permissions|--skip-git-repo-check/;

// Mirror of the PowerShell sweep alternation (codex clause) used in both
// _discoverOrbitAgentCliProcesses and startupOrphanSweep.
const PS_CODEX_CLAUSE =
  "ORBIT_CODEX_RUN_ANCHOR|--dangerously-bypass-approvals-and-sandbox|--dangerously-skip-permissions|--skip-git-repo-check";

let failed = 0;
const check = (label, actual, expected) => {
  const ok = actual === expected;
  if (!ok) failed++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label} (got ${actual}, want ${expected})`);
};

// 1) JS regex
check('JS regex matches PTY exec cmd', JS_CODEX_FINGERPRINT.test(PTY_EXEC_CMD.toLowerCase()), true);
check('JS regex matches headless cmd', JS_CODEX_FINGERPRINT.test(HEADLESS_EXEC_CMD.toLowerCase()), true);
check('JS regex rejects unrelated cmd', JS_CODEX_FINGERPRINT.test(UNRELATED_CMD.toLowerCase()), false);

// 2) PowerShell -match (true cross-engine confirmation, Windows only)
function psMatch(text) {
  // Embed both the input and the pattern as single-quoted PS literals so no
  // shell re-parsing mangles the pipes/quotes/backslashes in the command line.
  // (Single quotes inside the input are doubled per PS literal-string rules.)
  const lit = text.replace(/'/g, "''");
  const script = `if ('${lit}' -match '${PS_CODEX_CLAUSE}') { 'true' } else { 'false' }`;
  const r = spawnSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8' });
  return (r.stdout || '').trim() === 'true';
}
if (process.platform === 'win32') {
  check('PS regex matches PTY exec cmd', psMatch(PTY_EXEC_CMD), true);
  check('PS regex matches headless cmd', psMatch(HEADLESS_EXEC_CMD), true);
  check('PS regex rejects unrelated cmd', psMatch(UNRELATED_CMD), false);

  // 3) Parity: JS and PS must agree on every input (no engine divergence).
  for (const [label, cmd] of [['pty', PTY_EXEC_CMD], ['headless', HEADLESS_EXEC_CMD], ['unrelated', UNRELATED_CMD]]) {
    check(`JS/PS parity on ${label}`, JS_CODEX_FINGERPRINT.test(cmd.toLowerCase()), psMatch(cmd));
  }
} else {
  console.log('SKIP  PowerShell checks (non-Windows host)');
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
