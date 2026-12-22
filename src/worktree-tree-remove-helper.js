// Short-lived helper process for removeRunOrPoolTreeAsync.
//
// Started by the scan executor worker (task 'run-or-pool-tree-remove') with
// ELECTRON_RUN_AS_NODE=1. The recursive delete stays the unchanged synchronous
// removeRunOrPoolTree — canonical-tree containment first, then rmSync — but it
// runs here, inside withoutAsar, so neither the multi-second walk nor the
// process-global process.noAsar flag ever touches Orbit's server thread.
// Process exit is also the hard release boundary for any handle the walk held.
import { withoutAsar } from './no-asar-fs.js';
import {
  RUN_OR_POOL_TREE_REMOVE_RESULT_MARKER,
  removeRunOrPoolTree,
} from './worktree-delete-containment.js';

function emit(envelope) {
  process.stdout.write(`${RUN_OR_POOL_TREE_REMOVE_RESULT_MARKER}${JSON.stringify(envelope)}\n`);
}

try {
  const [targetPath, projectRoot, operation, optionsJson] = process.argv.slice(2);
  if (!targetPath || !projectRoot || !operation) {
    throw new TypeError('usage: worktree-tree-remove-helper <target> <projectRoot> <operation> [optionsJson]');
  }
  const options = optionsJson ? JSON.parse(optionsJson) : {};
  const removed = withoutAsar(() => removeRunOrPoolTree(targetPath, projectRoot, options, operation));
  emit({ ok: true, removed });
} catch (error) {
  emit({
    ok: false,
    error: {
      message: error?.message || String(error),
      code: error?.code ?? null,
      attemptedPath: error?.attemptedPath,
      resolvedPath: error?.resolvedPath,
      canonicalDependencyRoot: error?.canonicalDependencyRoot,
      reason: error?.reason,
      quarantineRecord: error?.quarantineRecord,
      quarantineError: error?.quarantineError,
    },
  });
  process.exitCode = 1;
}
