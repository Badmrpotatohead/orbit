// Preloaded with `node --import` in the test process and in the worker child.
import { register } from 'node:module';
register('./loader.mjs', import.meta.url);
await import('./net-redirect.mjs');
