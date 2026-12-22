// Usage: node --import <this file> ...   with BENCH_NODE_MODULES_ROOT=<main checkout dir that holds node_modules>
// ESM ignores NODE_PATH. This hook retries a failed bare-specifier resolution as if it were
// imported from the main checkout, so a fresh git worktree (no node_modules) can resolve
// packages that already exist in the main checkout. Nothing is linked or installed.
import { register } from 'node:module';
const root = process.env.BENCH_NODE_MODULES_ROOT;
if (root) register('./resolve-fallback-hooks.mjs', import.meta.url, { data: { root } });
