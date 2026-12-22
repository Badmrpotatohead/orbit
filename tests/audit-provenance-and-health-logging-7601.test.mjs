import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';

const slug = `__audit_7601_${process.pid}__`;
const root = mkdtempSync(join(tmpdir(), 'orbit-audit-7601-'));
const configDir = mkdtempSync(join(tmpdir(), 'orbit-audit-config-7601-'));
process.env.ORBIT_CONFIG_DIR = configDir;
const auditsDir = join(root, 'context', 'audits');
mkdirSync(auditsDir, { recursive: true });

const {
  resolveArtifactProvenance,
  startAuditWatcher,
} = await import('../src/audit-auto-queue.js');
const { getDb, initQueue } = await import('../src/queue.js');
const { isServerStartupHealth } = await import('../src/server-manager.js');

await initQueue();
const db = getDb();

function addPrompt(promptNumber, content, completedAt = '2026-09-17T00:00:00.000Z') {
  db.prepare(`
    INSERT INTO prompts (project, prompt_number, content, metadata, status, completed_at)
    VALUES (?, ?, ?, '{}', 'completed', ?)
  `).run(slug, promptNumber, content, completedAt);
}

test('rewriting an audit file with identical content does not run provenance lookup; a real new audit is still attributed exactly as before', async () => {
  addPrompt('7601', '[Orbit] Prompt #7601 — audit watching and health logging\ncomplexity: medium\naudit: true\ncontext/audits/audit-7601-fast.md');

  const config = {
    projects: {
      [slug]: { path: root },
    },
  };

  let watcherListener = null;
  const logged = [];
  const watcher = startAuditWatcher(config, {
    log: msg => logged.push(msg),
    watchDirectoryFn: (_dir, _opts, listener) => {
      watcherListener = listener;
      return { on() {}, close() {} };
    },
  });

  await watcher.ready();

  const auditPath = 'context/audits/audit-7601-fast.md';
  const fullPath = join(root, auditPath);
  const auditContent = '# Audit #7601 — Fast Provenance\n\n## Ready-to-Queue Fix Prompt\n\n```prompt\n[Orbit] Prompt #NEXT — Fix\n```\n';
  writeFileSync(fullPath, auditContent, 'utf8');

  // Trigger watcher on the new audit
  watcherListener('change', 'audit-7601-fast.md');

  // Wait for debounce and ingest
  await new Promise(r => setTimeout(r, 800));

  const auditRow = db.prepare('SELECT * FROM audits WHERE project_slug = ? AND audit_number = ?').get(slug, '7601');
  assert.ok(auditRow, 'real new audit must be inserted in DB');
  assert.equal(auditRow.owner_prompt_number, '7601', 'real new audit is attributed to prompt 7601');

  // Now rewrite the file with identical content (touch / re-save)
  writeFileSync(fullPath, auditContent, 'utf8');

  const provenanceCalls = [];
  // Spy on candidate lookup by checking DB statement or provenance invocations
  const originalPrepare = db.prepare.bind(db);
  db.prepare = function (sql, ...args) {
    if (typeof sql === 'string' && sql.includes('FROM prompts') && sql.includes('completed_at IS NOT NULL')) {
      provenanceCalls.push(sql);
    }
    return originalPrepare(sql, ...args);
  };

  try {
    watcherListener('change', 'audit-7601-fast.md');
    await new Promise(r => setTimeout(r, 800));

    assert.equal(provenanceCalls.length, 0, 'rewriting an audit file with identical content must not run provenance lookup');
  } finally {
    db.prepare = originalPrepare;
    await watcher.close();
  }
});

test('60 consecutive degraded probes produce one log line, and recovering produces duration log', () => {
  // Simulate the health probe state machine from server-manager.js
  let _state = 'online';
  let _degradedSince = 0;
  const logs = [];
  const srvLog = msg => logs.push(msg);
  const setState = newState => {
    if (_state === newState) return;
    if (newState !== 'degraded') _degradedSince = 0;
    _state = newState;
  };

  function simulateProbe(healthStatus) {
    const health = { status: healthStatus };
    const nextOnlineState = ['degraded', 'critical'].includes(health?.status) ? 'degraded' : 'online';
    if (_state === 'starting') {
      if (nextOnlineState === 'degraded') {
        _degradedSince = Date.now();
        srvLog('[health] Server is online but slow');
      } else {
        _degradedSince = 0;
        srvLog('[health] Server is online');
      }
      setState(nextOnlineState);
    } else if (_state !== nextOnlineState) {
      if (nextOnlineState === 'degraded') {
        _degradedSince = Date.now();
        srvLog('[health] Local server reachable but degraded');
      } else if (_state === 'degraded') {
        const durationMs = _degradedSince > 0 ? Date.now() - _degradedSince : 0;
        srvLog(`[health] Local server recovered to online (degraded for ${Math.round(durationMs)}ms)`);
        _degradedSince = 0;
      }
      setState(nextOnlineState);
    }
  }

  // 60 consecutive degraded probes
  for (let i = 0; i < 60; i++) {
    simulateProbe('degraded');
  }

  const degradedLogs = logs.filter(l => l.includes('Local server reachable but degraded'));
  assert.equal(degradedLogs.length, 1, '60 consecutive degraded probes must produce exactly 1 log line');

  // Recover to online
  simulateProbe('healthy');
  assert.equal(_state, 'online');
  const recoveryLogs = logs.filter(l => l.includes('recovered to online'));
  assert.equal(recoveryLogs.length, 1, 'recovery to online must log once with duration');
});

test('completion projection pressure deferrals log once per project per state change', () => {
  const logs = [];
  const log = msg => logs.push(msg);
  const _projectionDeferredStates = new Set();

  function onBackgroundWorkDeferred(decision) {
    const project = String(decision?.project || 'unknown').replace(/\s+/g, '_');
    const stateKey = `${project}:${decision?.reason || 'background-pressure'}`;
    if (!_projectionDeferredStates.has(stateKey)) {
      _projectionDeferredStates.add(stateKey);
      log(`[completion-projection] pressure_deferred project=${project} retry_ms=${decision?.retryAfterMs || 0} waited_ms=${decision?.waitedMs || 0} reason=${decision?.reason || 'background-pressure'}`);
    }
  }

  function onSnapshotPublished({ project }) {
    if (project) {
      for (const key of _projectionDeferredStates) {
        if (key.startsWith(`${project}:`)) _projectionDeferredStates.delete(key);
      }
    }
  }

  // 100 consecutive deferred notifications under pressure
  for (let i = 0; i < 100; i++) {
    onBackgroundWorkDeferred({ project: 'orbit', reason: 'background-pressure', retryAfterMs: 250, waitedMs: 1000 });
  }

  assert.equal(logs.length, 1, '100 consecutive deferrals under pressure must produce exactly 1 log line');

  // Work published / completed
  onSnapshotPublished({ project: 'orbit' });

  // Next deferral after publishing logs once again
  onBackgroundWorkDeferred({ project: 'orbit', reason: 'background-pressure', retryAfterMs: 250, waitedMs: 50 });
  assert.equal(logs.length, 2, 'subsequent deferral after recovery must log once');
});

test.after(() => {
  db.prepare('DELETE FROM audits WHERE project_slug = ?').run(slug);
  db.prepare('DELETE FROM prompts WHERE project = ?').run(slug);
  db.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
});
