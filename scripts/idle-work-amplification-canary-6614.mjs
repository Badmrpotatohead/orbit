import assert from 'node:assert/strict';
import { execFileSync } from '../src/managed-child-process.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';

const scratchParent = resolve('.orbit', 'tmp');
mkdirSync(scratchParent, { recursive: true });
const scratchRoot = mkdtempSync(join(scratchParent, 'idle-canary-6614-'));
const configDir = join(scratchRoot, 'config');
const projectsRoot = join(scratchRoot, 'projects');
const projectRoot = join(projectsRoot, 'orbit-fixture');
mkdirSync(configDir, { recursive: true });
mkdirSync(projectRoot, { recursive: true });

process.env.ORBIT_CONFIG_DIR = configDir;
process.env.ORBIT_TEST_MODE = '1';
process.env.ORBIT_SANDBOX = '1';
delete process.env.ORBIT_SANDBOX_RELAY;

execFileSync('git', ['init', '--quiet'], { cwd: projectRoot, stdio: 'ignore' });
writeFileSync(join(projectRoot, 'COMPLETION_LOG.md'), '# Completion Log — Canary\n');
const config = {
  projectsRoot,
  projects: {
    'orbit-fixture': {
      path: projectRoot,
      completion_log: 'COMPLETION_LOG.md',
      settings: { dispatchWithoutHumanApproval: false },
    },
  },
  settings: {
    port: 0,
    queuePollInterval: 30,
    requireQueueApproval: true,
    promptReview: { enabled: false },
    remoteMcpDevBypass: { enabled: false },
  },
  sivants: { relayEnabled: false },
  modelTiers: {},
};
writeFileSync(join(configDir, 'config.json'), JSON.stringify(config, null, 2));

let server = null;
let streamAbort = null;
let queueDb = null;
let resetGitExecutor = null;
try {
  const [queueModule, { createApp }, gitExecutor] = await Promise.all([
    import('../src/queue.js'),
    import('../src/server.js'),
    import('../src/git-executor.js'),
  ]);
  await queueModule.initQueue();
  queueDb = queueModule.getDb();
  resetGitExecutor = gitExecutor.resetGitExecutorForTests;
  const app = await createApp(config);
  server = await new Promise((resolveListener, reject) => {
    const listener = app.listen(0, '127.0.0.1', () => resolveListener(listener));
    listener.on('error', reject);
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const getJson = async path => {
    const response = await fetch(`${baseUrl}${path}`);
    assert.equal(response.ok, true, `${path} must remain responsive`);
    return response.json();
  };
  const getQueue = async () => {
    const response = await fetch(`${baseUrl}/queue/all`);
    assert.equal(response.ok, true, '/queue/all must remain responsive');
    await response.arrayBuffer();
    return Number(response.headers.get('x-queue-data-version'));
  };

  await getQueue();
  await new Promise(resolveWait => setTimeout(resolveWait, 8_000));

  const baselineGit = await getJson('/api/diagnostics/git-executor');
  const baselineHealth = await getJson('/api/health');
  const baselineQueue = await getJson('/api/diagnostics/queue-all');
  assert.equal(baselineHealth.queue_runner.runningSessions, 0);
  assert.equal(baselineHealth.relay.connected, false);

  let idleQueueEvents = 0;
  streamAbort = new AbortController();
  const streamTask = fetch(`${baseUrl}/events/stream`, { signal: streamAbort.signal })
    .then(async response => {
      const decoder = new TextDecoder();
      let buffered = '';
      for await (const chunk of response.body) {
        buffered += decoder.decode(chunk, { stream: true });
        const frames = buffered.split('\n\n');
        buffered = frames.pop() || '';
        for (const frame of frames) {
          for (const line of frame.split(/\r?\n/)) {
            if (!line.startsWith('data:')) continue;
            try {
              const event = JSON.parse(line.slice(5).trim());
              if (event.type === 'queue-updated') idleQueueEvents += 1;
            } catch { /* keepalive or non-JSON diagnostic */ }
          }
        }
      }
    })
    .catch(error => {
      if (error?.name !== 'AbortError') throw error;
    });

  const versions = [await getQueue()];
  await new Promise(resolveWait => setTimeout(resolveWait, 17_000));
  versions.push(await getQueue());
  await new Promise(resolveWait => setTimeout(resolveWait, 17_000));
  versions.push(await getQueue());

  const finalGit = await getJson('/api/diagnostics/git-executor');
  const finalHealth = await getJson('/api/health');
  const finalQueue = await getJson('/api/diagnostics/queue-all');
  streamAbort.abort();
  await streamTask;

  const nonCacheBuilds = counts => Object.entries(counts || {})
    .filter(([category]) => category !== 'queueAll.cacheHit')
    .reduce((sum, [, count]) => sum + Number(count || 0), 0);
  assert.equal(finalGit.spawnCount, baselineGit.spawnCount, 'Git spawn count must stay flat after settlement');
  assert.equal(new Set(versions).size, 1, 'queue data revision must stay unchanged while idle');
  assert.equal(
    nonCacheBuilds(finalQueue.counts),
    nonCacheBuilds(baselineQueue.counts),
    'idle requests must not rebuild queue/all after the settled baseline',
  );
  assert.equal(idleQueueEvents, 0, 'idle scheduler health must not emit queue-updated SSE');
  assert.equal(finalHealth.queue_runner.runningSessions, 0);
  assert.equal(finalHealth.relay.connected, false);
  const projectPolls = finalHealth.queue_runner.projects?.['orbit-fixture']?.pollCount || 0;
  assert.ok(projectPolls >= 1 && projectPolls <= 2, `expected one recursive project cadence, observed ${projectPolls} polls`);

  console.log(JSON.stringify({
    ok: true,
    relayConnected: finalHealth.relay.connected,
    runningSessions: finalHealth.queue_runner.runningSessions,
    gitSpawnCount: { baseline: baselineGit.spawnCount, final: finalGit.spawnCount },
    queueDataVersions: versions,
    queueAllNonCacheBuilds: {
      baseline: nonCacheBuilds(baselineQueue.counts),
      final: nonCacheBuilds(finalQueue.counts),
    },
    idleQueueEvents,
    projectPolls,
    healthStatus: finalHealth.status,
  }));
} finally {
  streamAbort?.abort();
  if (server) await new Promise(resolveClose => server.close(resolveClose));
  if (resetGitExecutor) await resetGitExecutor();
  try { queueDb?.close(); } catch { /* the server may already have released it */ }
  const resolvedScratch = resolve(scratchRoot);
  const resolvedParent = resolve(scratchParent);
  assert.ok(resolvedScratch.startsWith(`${resolvedParent}\\`) || resolvedScratch.startsWith(`${resolvedParent}/`));
  try { rmSync(resolvedScratch, { recursive: true, force: true }); }
  catch (error) { console.warn(`[idle-canary] deferred scratch cleanup: ${error?.code || error?.message || error}`); }
}

process.exit(0);
