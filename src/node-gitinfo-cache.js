// Cache and background prefetch for remote-node project git state.
//
// The Import Project wizard asks a peer node for git remote/branch/dirty state
// of every project it lists. That round trip runs git on the peer for each
// project and used to start only when the wizard opened, so a node with ~50
// projects kept the dialog on "checking..." for half a minute or more.
//
// This cache keeps the last answer per (node, slug), refreshes it in the
// background while the roster is live, and lets the wizard answer from it at
// once. A stale answer is still served immediately; a refresh runs behind it.

const DEFAULT_FRESH_MS = 2 * 60 * 1000;     // younger than this: no refresh needed
const DEFAULT_MAX_AGE_MS = 30 * 60 * 1000;  // older than this: never served
const DEFAULT_PREFETCH_INTERVAL_MS = 5 * 60 * 1000;

function normalizeKey(value) {
  return String(value || '').trim().toLowerCase();
}

export function createNodeGitInfoCache({
  request,                 // async (nodeName, slugs) => { results, failed, reason }
  now = () => Date.now(),
  freshMs = DEFAULT_FRESH_MS,
  maxAgeMs = DEFAULT_MAX_AGE_MS,
  log = () => {},
} = {}) {
  if (typeof request !== 'function') throw new Error('request is required');

  // nodeKey -> Map(slug -> { info, at })
  const entries = new Map();
  // nodeKey -> { slugs:Set, promise }
  const inFlight = new Map();

  function nodeEntries(nodeKey) {
    let map = entries.get(nodeKey);
    if (!map) { map = new Map(); entries.set(nodeKey, map); }
    return map;
  }

  function lookup(nodeName, slugs) {
    const map = entries.get(normalizeKey(nodeName));
    const t = now();
    const results = [];
    let oldestAt = Infinity;
    for (const slug of slugs) {
      const hit = map?.get(slug);
      if (!hit || t - hit.at > maxAgeMs) return null;
      results.push(hit.info);
      oldestAt = Math.min(oldestAt, hit.at);
    }
    return { results, ageMs: slugs.length ? Math.max(0, t - oldestAt) : 0 };
  }

  function refresh(nodeName, slugs) {
    const nodeKey = normalizeKey(nodeName);
    const current = inFlight.get(nodeKey);
    if (current && slugs.every(slug => current.slugs.has(slug))) return current.promise;
    const wanted = [...new Set([...(current ? current.slugs : []), ...slugs])];
    const promise = (async () => {
      try {
        const response = await request(nodeName, wanted);
        if (response?.failed) return { failed: true, reason: response.reason || 'could not reach node', results: [] };
        const results = Array.isArray(response?.results) ? response.results : [];
        const at = now();
        const map = nodeEntries(nodeKey);
        for (const info of results) {
          if (info && typeof info.slug === 'string' && info.slug) map.set(info.slug, { info, at });
        }
        return { failed: false, results };
      } catch (err) {
        log(`[node-gitinfo-cache] refresh for ${nodeName} failed: ${err?.message || err}`);
        return { failed: true, reason: err?.message || 'could not reach node', results: [] };
      } finally {
        if (inFlight.get(nodeKey)?.promise === promise) inFlight.delete(nodeKey);
      }
    })();
    inFlight.set(nodeKey, { slugs: new Set(wanted), promise });
    return promise;
  }

  // Answer for the wizard. Serves the cache at once when it covers every slug;
  // otherwise waits for a live answer. `fresh` forces the live round trip.
  async function get(nodeName, slugs, { fresh = false } = {}) {
    const list = [...new Set((slugs || []).filter(s => typeof s === 'string' && s))];
    if (!list.length) return { failed: false, results: [], cached: false, ageMs: 0 };
    if (!fresh) {
      const hit = lookup(nodeName, list);
      if (hit) {
        if (hit.ageMs > freshMs) void refresh(nodeName, list);
        return { failed: false, results: hit.results, cached: true, ageMs: hit.ageMs };
      }
    }
    const live = await refresh(nodeName, list);
    if (live.failed) return { ...live, cached: false, ageMs: 0 };
    const bySlug = new Map(live.results.map(info => [info.slug, info]));
    return {
      failed: false,
      results: list.map(slug => bySlug.get(slug)).filter(Boolean),
      cached: false,
      ageMs: 0,
    };
  }

  // Background warm-up. Never throws; skips slugs that are still fresh.
  function prefetch(nodeName, slugs) {
    const list = [...new Set((slugs || []).filter(s => typeof s === 'string' && s))];
    if (!nodeName || !list.length) return Promise.resolve(null);
    const map = entries.get(normalizeKey(nodeName));
    const t = now();
    const stale = list.filter(slug => {
      const hit = map?.get(slug);
      return !hit || t - hit.at > freshMs;
    });
    if (!stale.length) return Promise.resolve(null);
    return refresh(nodeName, stale);
  }

  function forget(nodeName) {
    entries.delete(normalizeKey(nodeName));
  }

  return { get, prefetch, forget, _entries: entries };
}

// Picks the peer nodes worth warming from a relay roster: online, not this
// machine, and listing at least one project.
export function prefetchTargetsFromRoster(nodes, { selfNodeId = null, selfNodeName = null } = {}) {
  const selfId = normalizeKey(selfNodeId);
  const selfName = normalizeKey(selfNodeName);
  const targets = [];
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (!node || node.online === false) continue;
    const id = normalizeKey(node.nodeId || node.node_id || node.id);
    const name = String(node.nodeLabel || node.nodeName || node.name || '').trim();
    if ((selfId && id === selfId) || (selfName && normalizeKey(name) === selfName)) continue;
    const slugs = (Array.isArray(node.projects) ? node.projects : [])
      .map(p => p && p.slug)
      .filter(s => typeof s === 'string' && s);
    if (!name || !slugs.length) continue;
    targets.push({ nodeName: name, slugs });
  }
  return targets;
}

// Runs prefetch for each target one node at a time, so a large roster never
// fans out a burst of git work across every peer at once.
export function createRosterPrefetcher({
  cache,
  getRoster,
  getSelf = () => ({}),
  isConnected = () => true,
  intervalMs = DEFAULT_PREFETCH_INTERVAL_MS,
  debounceMs = 5_000,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  setRepeat = setInterval,
  log = () => {},
} = {}) {
  let running = null;
  let debounce = null;
  let repeat = null;

  async function runOnce() {
    if (running) return running;
    running = (async () => {
      try {
        if (!isConnected()) return;
        const targets = prefetchTargetsFromRoster(getRoster(), getSelf());
        for (const target of targets) {
          if (!isConnected()) return;
          await cache.prefetch(target.nodeName, target.slugs);
        }
      } catch (err) {
        log(`[node-gitinfo-cache] prefetch failed: ${err?.message || err}`);
      } finally {
        running = null;
      }
    })();
    return running;
  }

  function schedule() {
    if (debounce) clearTimer(debounce);
    debounce = setTimer(() => { debounce = null; void runOnce(); }, debounceMs);
    if (typeof debounce?.unref === 'function') debounce.unref();
  }

  function start() {
    if (repeat) return;
    repeat = setRepeat(() => { void runOnce(); }, intervalMs);
    if (typeof repeat?.unref === 'function') repeat.unref();
    schedule();
  }

  return { runOnce, schedule, start };
}
