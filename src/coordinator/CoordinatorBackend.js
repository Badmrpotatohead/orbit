// ============================================================
// Orbit — CoordinatorBackend interface
// ============================================================
// Abstract base class for coordinator execution backends.
// Concrete implementations (e.g. OrbitNativeCoordinator) extend
// this class and override execute().
//
// @typedef {{ id: number, title: string, prompt: string, worktree: string, phase: number }} Subtask
// @typedef {{ projectPath: string, coordinatorId: number, baseCommit: string, sharedContext: string, maxParallel: number, model?: string }} ExecutionOptions
// @typedef {{ type: 'started'|'completed'|'failed'|'skipped', subtaskId: number, commitHash?: string, error?: string }} SubtaskEvent

class CoordinatorBackend {
  /**
   * Execute a set of subtasks, yielding SubtaskEvents as each progresses.
   * Implementations must yield at minimum a 'started' event followed by
   * either 'completed', 'failed', or 'skipped' for each subtask.
   *
   * @param {Subtask[]} subtasks
   * @param {ExecutionOptions} options
   * @yields {SubtaskEvent}
   */
  async *execute(subtasks, options) {
    throw new Error('Not implemented');
  }
}

export { CoordinatorBackend };
