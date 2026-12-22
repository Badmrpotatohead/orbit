import { readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { posix } from 'node:path';
import { parse } from 'acorn';

// Reviewed allowlist, not a recursive source-tree copy. Keep original relative
// paths so both the managed entry and NODE_OPTIONS guard preload resolve alike.
export const GIT_PROBE_RUNTIME_FILES = Object.freeze([
  'managed-child-process.cjs',
  'test-process-termination-guard.cjs',
  'git-execution-contract.cjs',
]);

export function validateGitProbeRuntime(sources) {
  for (const [file, source] of sources) {
    const syntax = parse(source, { ecmaVersion: 'latest', sourceType: 'script' });
    function visit(node) {
      if (!node || typeof node !== 'object') return;
      const loading = node.type === 'ImportExpression'
        || (node.type === 'CallExpression' && node.callee?.type === 'Identifier' && node.callee.name === 'require');
      if (loading) {
        const argument = node.type === 'ImportExpression' ? node.source : node.arguments[0];
        const dependency = argument?.type === 'Literal' && typeof argument.value === 'string' ? argument.value : null;
        if (!dependency) throw new Error(`Git probe runtime dependency drift: ${file} has a dynamic module load`);
        if (!isBuiltin(dependency)) {
          const local = posix.normalize(posix.join(posix.dirname(file), dependency));
          if ((!dependency.startsWith('./') && !dependency.startsWith('../')) || !sources.has(local)) {
            throw new Error(`Git probe runtime dependency drift: ${file} requires unlisted ${dependency}`);
          }
        }
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach(visit);
        else if (value && typeof value === 'object') visit(value);
      }
    }
    visit(syntax);
  }
}

export function readGitProbeRuntime() {
  try {
    const sources = new Map(GIT_PROBE_RUNTIME_FILES.map(file => [file, readFileSync(new URL(file, import.meta.url), 'utf8')]));
    validateGitProbeRuntime(sources);
    return sources;
  } catch (cause) {
    throw Object.assign(new Error(`Git probe runtime could not be packaged: ${cause.message}`, { cause }),
      { code: 'ORBIT_GIT_PROBE_RUNTIME_LOAD' });
  }
}
