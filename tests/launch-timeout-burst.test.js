// Required release-gate partition; keep the runner's default timeout.
import { registerBurstTest } from './helpers/launch-timeout-stress.mjs';
registerBurstTest();
