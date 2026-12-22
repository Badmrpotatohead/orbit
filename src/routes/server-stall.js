// Explicit fault injection for Phase 2's 60-second main-thread stall proof.
// No HTTP route exists in packaged builds, even if the opt-in is inherited.
export function mountServerStallDevHook({ app, requireLocalhostStrict, readActiveRuns,
  env = process.env, block = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
} = {}) {
  if (env.ORBIT_IS_PACKAGED !== '0' || env.ORBIT_RUNTIME_MODE !== 'development'
    || env.ORBIT_DEV_STALL_HOOK !== '1') return false;
  app.post('/api/devtools/server-stall', requireLocalhostStrict, (_req, res) => {
    let runs;
    try { runs = readActiveRuns(); } catch {
      return res.status(409).json({ error: 'Active runs could not be verified' });
    }
    // This read and the block are synchronous: queue dispatch cannot slip a
    // non-canary launch between the safety check and fault injection.
    if (!Array.isArray(runs) || runs.length !== 3
      || runs.some(run => run.status !== 'running')
      || runs.map(run => run.project).sort().join(',') !== 'canary-a,canary-b,canary-c') {
      return res.status(409).json({ error: 'Exactly one running prompt on each of canary-a/b/c is required; no other active runs' });
    }
    res.status(202).json({ blockMs: 60_000, canaryRunIds: runs.map(run => run.id) });
    block(60_000);
  });
  return true;
}
