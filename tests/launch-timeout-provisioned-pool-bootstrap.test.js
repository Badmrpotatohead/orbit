// Required release-gate partition; keep the runner's default timeout.
import { registerMatrixTests } from './helpers/launch-timeout-stress.mjs';
registerMatrixTests({ absent: false, mode: 'pool', stage: 'session_bootstrap' });
