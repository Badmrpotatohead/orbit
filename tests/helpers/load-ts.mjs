// Runtime-selecting loader for the erasable-syntax TypeScript modules that the
// mobile surface owns (orbit-mobile/src/**/*.ts).
//
// Several suites import those files directly on the premise that "verdict.ts is
// erasable-only syntax, so it imports under Node's native type stripping". That
// premise holds under the machine's system Node (>= 22.6), and NOT under the
// only sanctioned runner: scripts/run-electron-node-test.mjs runs Electron with
// ELECTRON_RUN_AS_NODE, and Electron 33 bundles Node 20.18.3, which has no type
// stripping at all. Those imports therefore died at module load with
// ERR_UNKNOWN_FILE_EXTENSION and the suites could never run in the real runtime
// — the same runtime-lock that tests/helpers/sqlite.mjs exists to undo.
//
// Strategy, in order:
//   1. Native dynamic import. Correct wherever type stripping exists; keeps the
//      test bound to the real module resolution when it can be.
//   2. typescript.transpileModule. Pure JS, loads under Electron, and only
//      erases types — it does not rewrite semantics for erasable-only sources.
//
// Restriction: the transpiled fallback is imported through a data: URL, which
// has no base for relative specifiers. Only use this for leaf modules that
// import nothing (which is what the mobile verdict/label modules are). A module
// with imports will throw here rather than silently resolve against the wrong
// base.
import { readFileSync } from 'node:fs';

const RELATIVE_IMPORT = /^\s*(?:import|export)\b[^;\n]*\bfrom\s*['"][.\/]/m;

export async function importErasableTs(url) {
  try {
    return await import(url);
  } catch (error) {
    if (error?.code !== 'ERR_UNKNOWN_FILE_EXTENSION') throw error;
  }
  const source = readFileSync(url, 'utf8');
  if (RELATIVE_IMPORT.test(source)) {
    throw new Error(`importErasableTs cannot load ${url}: the data: URL fallback has no base for relative imports.`);
  }
  const ts = (await import('typescript')).default;
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ESNext,
      target: ts.ScriptTarget.ES2022,
      verbatimModuleSyntax: false,
      sourceMap: false,
    },
  });
  return import(`data:text/javascript;base64,${Buffer.from(outputText, 'utf8').toString('base64')}`);
}

export default importErasableTs;
