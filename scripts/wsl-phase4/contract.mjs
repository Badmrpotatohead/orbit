const FORBIDDEN_PATH = /(?:^|[\\/])mnt[\\/]c(?:[\\/]|$)|\\\\wsl(?:\.localhost)?[$\\]|(?:^|[\\/])(?:drvfs|9p)(?:[\\/]|$)|\.exe$/i;

export function isNativeLinuxPath(value) {
  const path = String(value || '');
  return path.startsWith('/')
    && !path.startsWith('//')
    && !path.includes('\\')
    && !/^\/mnt\/[a-z](?:\/|$)/i.test(path);
}

export function reducePhase4Verdict(evidence) {
  const failures = [];
  const require = (condition, cell) => {
    if (!condition) failures.push(cell);
  };
  const artifact = evidence?.artifact || {};
  const authority = evidence?.authority || {};
  const auth = evidence?.auth || {};
  const restart = evidence?.restart || {};
  const cleanup = evidence?.cleanup || {};

  require(evidence?.schema === 'orbit-wsl-phase4-live-evidence-v1', 'schema');
  require(evidence?.live === true && evidence?.stub === false, 'real-live-server');
  require(artifact.electron === '33.4.11', 'electron-runtime');
  require(artifact.entry === '/opt/orbit-node/current/app/src/index.js', 'production-entry');
  require(artifact.service === 'orbit-node.service', 'production-service');
  require(isNativeLinuxPath(artifact.executable) && /\/runtime\/electron\/electron$/.test(artifact.executable), 'packaged-executable');
  require(evidence?.startup?.server === 'src/server.js', 'production-server-entry');
  require([
    'vault', 'configuration', 'projectRegistration', 'queue', 'watcher', 'git', 'rest', 'mcp',
  ].every(name => evidence?.startup?.subsystems?.[name] === true), 'complete-startup');
  require(Object.values(auth).length === 4 && Object.values(auth).every(status => status === 401), 'authenticated-control-plane');
  require(isNativeLinuxPath(evidence?.identity?.projectPath), 'canonical-project-path');
  require(
    evidence?.registration?.method === 'POST'
      && evidence?.registration?.route === '/api/projects'
      && evidence?.registration?.canonicalStoredPath === evidence?.identity?.projectPath,
    'production-project-registration',
  );
  require(['ext2/ext3', 'ext4'].includes(authority.projectFilesystem), 'native-project-filesystem');
  require(authority.gitExecutable === '/usr/bin/git', 'linux-git');
  require(isNativeLinuxPath(authority.queueDatabase), 'native-queue-database');
  require(['ext2/ext3', 'ext4'].includes(authority.queueDatabaseFilesystem), 'native-queue-filesystem');
  require(Array.isArray(authority.forbiddenPathHits) && authority.forbiddenPathHits.length === 0, 'no-windows-path-resolution');
  require(!FORBIDDEN_PATH.test([
    artifact.executable,
    evidence?.identity?.projectPath,
    authority.gitExecutable,
    authority.queueDatabase,
  ].join('\n')), 'forbidden-path-contract');
  require(evidence?.health?.status === 'ok' && evidence?.health?.queueRunner?.alive === true, 'full-health');
  require(evidence?.health?.queueRunner?.hungPolls === 0, 'queue-not-hung');
  require(Object.values(evidence?.rest || {}).every(Boolean), 'rest-surface');
  require(evidence?.mcp?.ok === true && evidence?.mcp?.tool === 'orbit_list_context', 'mcp-surface');
  require(evidence?.watcher?.active === true && evidence?.watcher?.observed === true, 'watcher');
  require(evidence?.vault?.brokerActive === true && evidence?.vault?.recordCount === 1, 'vault');
  require(evidence?.vault?.plaintextConfigTokenAbsent === true, 'no-plaintext-token');
  require(evidence?.queue?.heldBeforeRestart === true && evidence?.queue?.agentLaunched === false, 'held-queue');
  require(evidence?.queue?.databaseRowObserved === true && evidence?.queue?.initialState === 'pending_approval', 'queue-database-row');
  require(evidence?.queue?.removedThroughProductionCancelPath === true, 'queue-cancel');
  require(restart.pidChanged && restart.nodeIdStable && restart.credentialStable && restart.queuePersisted, 'restart-persistence');
  require(evidence?.offline?.unavailable === true && evidence?.offline?.noWindowsFallback === true, 'stopped-node-no-fallback');
  require(evidence?.offline?.authenticatedRecovery === true && evidence?.offline?.rediscovered === true, 'authenticated-reconnection');
  require(evidence?.protected?.ubuntu2404Unchanged === true && evidence?.protected?.stillRunningDefault === true, 'protected-ubuntu-2404');
  require(Array.isArray(evidence?.protected?.mutationCommands) && evidence.protected.mutationCommands.length === 0, 'no-protected-mutation');
  require(cleanup.queueRemoved && cleanup.projectUnregistered && cleanup.productionUninstalled, 'production-cleanup');
  require(cleanup.projectDirectoryAbsent && cleanup.phase4StateAbsent && cleanup.servicesAbsent, 'exact-cleanup');
  require(cleanup.idempotent === true && cleanup.ubuntu2204Stopped === true, 'idempotent-stopped-cleanup');

  return {
    phase4: failures.length ? 'FAIL' : 'PASS',
    failures,
  };
}
