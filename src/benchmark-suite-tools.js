const string = { type: 'string' };
const suiteId = { type: 'integer', minimum: 1 };
const reviewFields = ['provider', 'model', 'secondProvider', 'secondModel', 'consolidatorProvider', 'consolidatorModel'];
const schema = (properties, required) => ({ type: 'object', properties, required });

export const benchmarkSuiteTools = [
  { name: 'orbit_benchmark_suite_create', description: 'Run saved coding replays across model configurations with two independent judges.',
    inputSchema: schema({
    tasks: { type: 'array', items: { type: 'object', properties: { project: string, replay_id: string }, required: ['project', 'replay_id'] } },
    configs: { type: 'array', items: { type: 'object', properties: { agent: string, model: string, label: string, tier: string } } },
    review: { type: 'object', properties: Object.fromEntries(reviewFields.map(key => [key, string])), required: reviewFields },
    idempotencyKey: string, effort: string, dryRun: { type: 'boolean' }, groupSize: { type: 'integer', minimum: 1 },
    maxParallelJobs: { type: 'integer', minimum: 1 }, agenticTimeoutMinutes: { type: 'integer', minimum: 1, maximum: 60 },
    retryPolicy: { type: 'object', properties: { neverStarted: { type: 'integer', minimum: 0, maximum: 3 }, timeouts: { type: 'boolean' } } },
  }, ['tasks', 'configs', 'review', 'idempotencyKey']) },
  { name: 'orbit_benchmark_suite_status', description: 'Read suite settings, status and job IDs.',
    inputSchema: schema({ suiteId }, ['suiteId']) },
  { name: 'orbit_benchmark_suite_results', description: 'Read every current cell, attempt history and model rollup.',
    inputSchema: schema({ suiteId }, ['suiteId']) },
  { name: 'orbit_benchmark_suite_cancel', description: 'Stop launches and cancel active jobs.',
    inputSchema: schema({ suiteId }, ['suiteId']) },
  { name: 'orbit_benchmark_suite_rerun_cell', description: 'Queue one new attempt and preserve earlier results.',
    inputSchema: schema({ suiteId, replay_id: string, configLabel: string, reason: string },
    ['suiteId', 'replay_id', 'configLabel', 'reason']) },
];
