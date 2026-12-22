import { spawnSync } from '../src/managed-child-process.js';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withoutConflictingColorEnvironment } from './lib/child-process-environment.mjs';

// The release comparator selects .test.js only. Run these real .mjs runtime
// cases separately, without baselines, for pre-push and both CI authorities.
// Measured 2026-11-03 on this PC, file alone: tests/review-publication-8374.test.mjs
// ran four real-git cases in 164.8s, 92.4s, 66.7s and 47.3s (file 372.4s). Node
// applies --test-timeout to the file root, so the runner default of 240s cancelled
// the file before those cases finished and blocked pre-push twice. 600000 covers
// that file and stays within the runner's 600s child bound.
const root = dirname(dirname(fileURLToPath(import.meta.url)));
// Measured 2026-11-03 on this PC during the #8433 push: review-publication-8374
// was killed at the inherited 240000ms file budget after its real-git cases had
// already reported 110358ms and 76234ms, with one sibling case still running.
// An isolated "first review publication" case took 62473ms. Four sequential
// cases in that one file need more than 240s. 600000 matches the runner's
// existing ORBIT_TEST_CHILD_TIMEOUT_MS batch ceiling.
const result = spawnSync(process.execPath, [join(root, 'scripts/run-electron-node-test.mjs'),
  '--test-timeout=600000',
  '--test-name-pattern=reversible probe packages|probe runtime manifest|actual copied probe|missing probe helpers|same-boundary gate|required push, CI and release|#7019|#8346|#8373|#8374|#8401|#8475|Mac run host survives',
  'tests/linked-worktree-git-boundary-7887.test.mjs', 'tests/mac-launch-runtime-contract-7019.test.mjs', 'tests/mac-run-host-lifetime-8346.test.mjs', 'tests/completion-verdict-reconcile-5509.test.mjs', 'tests/completion-decision-convergence-7187.test.mjs', 'tests/codex-run-runtime-8373.test.mjs', 'tests/review-publication-8374.test.mjs', 'tests/review-admission-8374.test.mjs', 'tests/live-agent-interaction-6448.test.mjs', 'tests/codex-message-carrier-8475.test.mjs'],
{ cwd: root, stdio: 'inherit', env: withoutConflictingColorEnvironment() });
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
