// Index janitor: attribute ownership on the server, then park the staged tree
// entirely inside the Git worker so patch bytes and index copies never touch
// the request-serving event loop.
import { resolve } from 'node:path';
import { runGitJob, runGitTaskInWorker } from './git-executor.js';
import { notifySalvageRefChanged } from './salvage-ref-events.js';

const LIVE_STATUSES = new Set(['launching', 'running', 'awaiting_input', 'needs_input', 'cancel_requested', 'pending_confirmation', 'executing', 'retrying']);

async function gitPathInventory(root, { allowDuringHeavyOp = null, timeout = 25_000 } = {}) {
  const env = { ...process.env, GIT_OPTIONAL_LOCKS: '0' };
  delete env.GIT_INDEX_FILE; delete env.GIT_DIR; delete env.GIT_WORK_TREE;
  const configCount = Number.parseInt(String(env.GIT_CONFIG_COUNT || '0'), 10);
  for (let i = 0; Number.isFinite(configCount) && i < configCount; i += 1) {
    delete env[`GIT_CONFIG_KEY_${i}`];
    delete env[`GIT_CONFIG_VALUE_${i}`];
  }
  delete env.GIT_CONFIG_COUNT;
  try {
    const result = await runGitJob({
      label: 'launch-index-janitor-inventory',
      cwd: root,
      args: ['diff', '--cached', '--name-only', '-z'],
      scope: 'maintenance',
      priority: 5,
      resourceType: 'git',
      interactive: false,
      env,
      encoding: 'utf8',
      windowsHide: true,
      maxBuffer: 4 * 1024 * 1024,
      timeout,
      allowDuringHeavyOp,
    });
    return {
      ok: result.status === 0,
      paths: String(result.stdout || '').split('\0').filter(Boolean).map(path => path.replace(/\\/g, '/')),
    };
  } catch (error) {
    if (String(error?.code || '').toUpperCase() === 'ETIMEDOUT') throw error;
    return { ok: false, paths: [] };
  }
}

function metadataPaths(metadata) {
  let value = metadata;
  if (typeof value === 'string') { try { value = JSON.parse(value); } catch { return []; } }
  const found = new Set();
  const visit = (node, key = '') => {
    if (!node) return;
    if (Array.isArray(node)) { node.forEach(item => visit(item, key)); return; }
    if (typeof node !== 'object') {
      if (/^(?:outcome|owned|changed|file).*paths?$/i.test(key) && typeof node === 'string') {
        found.add(node.replace(/\\/g, '/').replace(/^\.\//, ''));
      }
      return;
    }
    for (const [childKey, child] of Object.entries(node)) visit(child, childKey);
  };
  visit(value);
  return [...found];
}

export function indexJanitorOwnership({ db, slug, stagedPaths }) {
  if (!db?.prepare) return { live: false, suspectedOrigin: null };
  let rows = [];
  try { rows = db.prepare('SELECT id, status, metadata FROM prompts WHERE project = ?').all(slug); }
  catch { return { live: true, suspectedOrigin: null, reason: 'ownership-query-unavailable' }; }
  const live = rows.filter(row => LIVE_STATUSES.has(String(row.status || '').toLowerCase()));
  // Fail closed: a live run with no persisted path attribution may own any staged
  // hunk, so janitor leaves the index alone rather than guessing.
  if (live.length) return { live: true, suspectedOrigin: null, liveRunIds: live.map(row => row.id), reason: 'live-run' };
  const wanted = new Set(stagedPaths);
  const dead = rows.filter(row => !LIVE_STATUSES.has(String(row.status || '').toLowerCase())).reverse();
  const origin = dead.find(row => metadataPaths(row.metadata).some(path => wanted.has(path)));
  return { live: false, suspectedOrigin: origin ? `q${origin.id}` : null };
}

function operatorAction(refName) {
  return { kind: 'cherry-pick', command: `git cherry-pick ${refName}`, refName };
}

export async function runIndexJanitor(options = {}) {
  const {
    projectRoot, db = null, slug = '', log = () => {}, retention = 20,
    now = () => new Date().toISOString(), allowDuringHeavyOp = null, timeoutMs = 25_000,
  } = options;
  const root = resolve(projectRoot);
  const timeout = Math.max(100, Number(timeoutMs) || 25_000);
  const inventory = await gitPathInventory(root, { allowDuringHeavyOp, timeout });
  if (!inventory.ok) return { ran: false, reason: 'index-read-failed' };
  if (!inventory.paths.length) return { ran: false, reason: 'index-clean' };
  const ownership = indexJanitorOwnership({ db, slug, stagedPaths: inventory.paths });
  if (ownership.live) {
    log(`[index-janitor] skipped: ${ownership.reason}${ownership.liveRunIds?.length ? ` (${ownership.liveRunIds.map(id => `q${id}`).join(', ')})` : ''}`);
    return { ran: false, reason: ownership.reason, paths: inventory.paths };
  }

  const parked = await runGitTaskInWorker(root, 'park-index-janitor', {
    projectRoot: root,
    stamp: String(now()),
    retention,
  }, {
    label: 'launch-index-janitor',
    scope: 'maintenance',
    priority: 5,
    resourceType: 'git',
    timeout,
    allowDuringHeavyOp: options.allowDuringHeavyOp,
  });
  if (!parked?.ok) {
    return {
      ran: false,
      reason: parked?.reason || 'park-worker-failed',
      paths: inventory.paths,
      salvagePath: parked?.salvagePath || null,
    };
  }
  notifySalvageRefChanged(root);
  const action = operatorAction(parked.refName);
  log(`[index-janitor]${parked.secretPattern ? ' SECRET-PATTERN' : ''} parked staged content for ${inventory.paths.join(', ')} at ${parked.refName}; index left untouched; recover with: ${action.command}`);
  return {
    ran: true,
    parked: true,
    paths: inventory.paths,
    salvagePath: parked.salvagePath,
    refName: parked.refName,
    commit: parked.commit,
    operatorAction: action,
    suspectedOrigin: ownership.suspectedOrigin,
    secretPattern: parked.secretPattern === true,
  };
}

export async function runIndexJanitorAsync(options = {}) {
  return runIndexJanitor(options);
}
