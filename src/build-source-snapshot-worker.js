// Worker-thread entry for build-source snapshot capture/materialize.
//
// Perf recovery lane F: both operations recursively walk an entire project
// tree with synchronous fs calls (lstatSync/readdirSync/readFileSync to
// capture, mkdirSync/writeFileSync to materialize). Run on the server main
// thread, a 61s CPU capture during a live dual PC+Mac build stall showed
// self-time dominated by exactly this shape of call (spawn/open/read/mkdir/
// lstat) — the whole server, including unrelated GET/POST routes on other
// projects, is blocked for as long as the walk takes. Running the identical
// synchronous walk in here blocks only this worker.
import { parentPort, workerData } from 'node:worker_threads';
import {
  captureBuildSourceSnapshotFromPinnedWorktree,
  captureBuildSourceSnapshotFromGit,
  materializeBuildSourceSnapshot,
} from './modules/build-source-snapshot.js';

try {
  const { task, projectRoot, pinnedCommit, maxBase64Bytes, snapshot, workspacePath } = workerData || {};
  const result = task === 'materialize'
    ? materializeBuildSourceSnapshot(snapshot, workspacePath)
    : task === 'capture-git'
      ? captureBuildSourceSnapshotFromGit(projectRoot, { pinnedCommit, maxBase64Bytes })
      : captureBuildSourceSnapshotFromPinnedWorktree(projectRoot, { pinnedCommit, maxBase64Bytes });
  parentPort.postMessage({ ok: true, result });
} catch (error) {
  parentPort.postMessage({
    ok: false,
    error: {
      name: error?.name || 'Error',
      code: error?.code || null,
      message: String(error?.message || error || 'build source snapshot worker failed'),
      rawBytes: error?.rawBytes,
      projectedBase64Bytes: error?.projectedBase64Bytes,
      capBytes: error?.capBytes,
      largestDirectories: error?.largestDirectories,
    },
  });
}
