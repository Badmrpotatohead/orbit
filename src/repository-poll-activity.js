// Shared activity gate for low-priority repository pollers. A poller may run
// after a queue/session/watch observation, but an untouched repository stays
// quiet until a new observation arrives.

function keyOf(value) {
  return String(value || '').trim().toLowerCase();
}

export function createRepositoryPollActivityGate({ now = () => Date.now() } = {}) {
  const activityByRepository = new Map();
  const lastPollByRepository = new Map();

  function mark(repository, kind = 'activity') {
    const key = keyOf(repository);
    if (!key) return false;
    activityByRepository.set(key, { atMs: now(), kind: String(kind || 'activity') });
    return true;
  }

  function shouldPoll(repository, poller, { active = false, activityStamp = null } = {}) {
    const key = keyOf(repository);
    const pollerKey = keyOf(poller);
    if (!key || !pollerKey) return false;
    if (active) mark(key, 'running-session');
    if (activityStamp != null) {
      const previous = activityByRepository.get(key);
      const stamp = String(activityStamp);
      if (previous?.stamp !== stamp) {
        activityByRepository.set(key, { atMs: now(), kind: 'queue-activity', stamp });
      }
    }
    const observation = activityByRepository.get(key);
    const pollKey = `${key}\0${pollerKey}`;
    const lastPollAtMs = lastPollByRepository.get(pollKey) || 0;
    if (!observation || observation.atMs <= lastPollAtMs) return false;
    lastPollByRepository.set(pollKey, now());
    return true;
  }

  function diagnostics() {
    const repositories = {};
    for (const [repository, value] of activityByRepository) {
      repositories[repository] = {
        lastActivityAtMs: value.atMs,
        lastActivityKind: value.kind,
      };
    }
    return { repositories, pollersTracked: lastPollByRepository.size };
  }

  return { mark, shouldPoll, diagnostics };
}
