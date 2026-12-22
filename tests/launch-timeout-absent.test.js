// Required release-gate partition; keep the runner's default timeout.
import { registerMatrixTests } from './helpers/launch-timeout-stress.mjs';
for (const mode of ['none', 'pool']) registerMatrixTests({ absent: true, mode });
