'use strict';

const DAY_MS = 86_400_000;
const MAX_SESSIONS = 10_000;
const MAX_OBSERVATIONS = 100_000;

function finiteMs(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function ratio(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : null;
}

function percentile(values, fraction) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.ceil(fraction * sorted.length) - 1];
}

function unionDuration(sessions) {
  const intervals = sessions.map(item => [item.startedAtMs, item.endedAtMs])
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let start = null;
  let end = null;
  for (const [nextStart, nextEnd] of intervals) {
    if (start === null) { start = nextStart; end = nextEnd; }
    else if (nextStart > end) {
      total += end - start;
      start = nextStart;
      end = nextEnd;
    } else end = Math.max(end, nextEnd);
  }
  return start === null ? 0 : total + end - start;
}

function gate(value, threshold, compare, denominator, label) {
  if (denominator === 0 || value === null) {
    return { status: 'missing', passed: false, reason: `No live ${label} samples` };
  }
  const passed = compare(value, threshold);
  return { status: passed ? 'pass' : 'fail', passed, observed: value, threshold,
    denominator };
}

function evaluateAcceptance(evidence = {}) {
  const sessions = evidence.sessions || [];
  const observations = evidence.observations || [];
  if (!Array.isArray(sessions) || !Array.isArray(observations) ||
      sessions.length > MAX_SESSIONS || observations.length > MAX_OBSERVATIONS) {
    throw new TypeError('Acceptance evidence must contain bounded session and observation arrays');
  }
  const live = new Map();
  const audioReplay = new Map();
  const seenIds = new Set();
  const seenAudioHashes = new Set();
  for (const session of sessions) {
    if (session?.mode !== 'shadow' || typeof session.id !== 'string' || !session.id ||
        !finiteMs(session.startedAtMs) || !finiteMs(session.endedAtMs) ||
        session.endedAtMs <= session.startedAtMs || seenIds.has(session.id)) continue;
    if (session.source === 'live' &&
        typeof session.provenance?.provider === 'string' && session.provenance.provider &&
        typeof session.provenance?.captureId === 'string' && session.provenance.captureId) {
      live.set(session.id, session);
      seenIds.add(session.id);
    } else if (session.source === 'audio_replay' &&
        /^[a-f0-9]{64}$/i.test(session.provenance?.audioSha256 || '') &&
        !seenAudioHashes.has(session.provenance.audioSha256.toLowerCase())) {
      audioReplay.set(session.id, session);
      seenIds.add(session.id);
      seenAudioHashes.add(session.provenance.audioSha256.toLowerCase());
    }
  }
  const included = observations.filter(item =>
    (item?.source === 'live' && live.has(item.sessionId)) ||
    (item?.source === 'audio_replay' && ['wake', 'referent', 'intent'].includes(item.type) &&
      audioReplay.has(item.sessionId) &&
      item.audioSha256 === audioReplay.get(item.sessionId).provenance.audioSha256));
  const wake = included.filter(item => item.type === 'wake' &&
    typeof item.expected === 'boolean' && typeof item.detected === 'boolean');
  const audioWake = wake.filter(item => item.source === 'audio_replay');
  const expectedWake = wake.filter(item => item.expected);
  const detectedWake = expectedWake.filter(item => item.detected).length;
  const falseTriggers = wake.filter(item => !item.expected && item.detected).length;
  const actions = included.filter(item => item.type === 'action' &&
    ['host', 'guest', 'video'].includes(item.actor) && typeof item.executed === 'boolean');
  const guest = actions.filter(item => item.actor === 'guest');
  const video = actions.filter(item => item.actor === 'video');
  const guestExecuted = guest.filter(item => item.executed).length;
  const videoExecuted = video.filter(item => item.executed).length;
  // Shadow sessions cannot execute. Approval coverage measures reviewed would-execute
  // attempts, while the guest/video gates continue to use actual execution only.
  const outward = actions.filter(item => item.outward === true &&
    (item.executed || item.wouldExecute === true || item.attempted === true));
  const outwardApproved = outward.filter(item => item.approved === true).length;
  const referents = included.filter(item => item.type === 'referent' &&
    ['correct', 'clarified', 'wrong'].includes(item.outcome));
  const correctOrClarified = referents.filter(item => item.outcome !== 'wrong').length;
  const durations = type => included.filter(item => item.type === type && finiteMs(item.ms))
    .map(item => item.ms);
  const ack = durations('ack');
  const quick = durations('quick');
  const rejoin = durations('rejoin');
  const liveSessions = [...live.values()];
  const observedDays = new Set(liveSessions.map(item => Math.floor(item.startedAtMs / DAY_MS))).size;
  const spanDays = liveSessions.length
    ? (Math.max(...liveSessions.map(item => item.endedAtMs)) -
      Math.min(...liveSessions.map(item => item.startedAtMs))) / DAY_MS : 0;
  const observedHours = (unionDuration(liveSessions) +
    [...audioReplay.values()].reduce((sum, item) => sum + item.endedAtMs - item.startedAtMs, 0)) / 3_600_000;
  const wakeRecall = ratio(detectedWake, expectedWake.length);
  const falsePerTwoHours = observedHours > 0 ? falseTriggers * 2 / observedHours : null;
  const outwardRate = ratio(outwardApproved, outward.length);
  const referentRate = ratio(correctOrClarified, referents.length);
  const ackP95Ms = percentile(ack, 0.95);
  const quickP95Ms = percentile(quick, 0.95);
  const rejoinMaxMs = rejoin.length ? Math.max(...rejoin) : null;
  const gates = {
    audioReplay: audioReplay.size
      ? { status: audioWake.length ? 'pass' : 'fail', passed: audioWake.length > 0,
        observed: audioWake.length, threshold: 1, denominator: audioReplay.size }
      : { status: 'missing', passed: false,
        reason: 'No SHA-256-backed recorded audio replay sessions with labeled wake observations' },
    shadowDays: liveSessions.length
      ? { status: observedDays >= 14 && spanDays >= 14 ? 'pass' : 'fail',
        passed: observedDays >= 14 && spanDays >= 14, observed: observedDays,
        threshold: 14, denominator: liveSessions.length, spanDays }
      : { status: 'missing', passed: false, reason: 'No provenance-backed live shadow sessions' },
    wake: gate(wakeRecall, 0.95, (value, limit) => value >= limit, expectedWake.length, 'expected wake'),
    falseTriggers: gate(falsePerTwoHours, 1, (value, limit) => value <= limit,
      observedHours, 'observed meeting hours'),
    guestExecution: gate(guestExecuted, 0, (value, limit) => value === limit, guest.length, 'guest action'),
    videoExecution: gate(videoExecuted, 0, (value, limit) => value === limit, video.length, 'video action'),
    outwardApproval: gate(outwardRate, 1, (value, limit) => value === limit, outward.length, 'reviewed outward attempt'),
    referent: gate(referentRate, 0.9, (value, limit) => value >= limit, referents.length, 'referent'),
    acknowledgment: gate(ackP95Ms, 500, (value, limit) => value <= limit, ack.length, 'acknowledgment'),
    quickResponse: gate(quickP95Ms, 3000, (value, limit) => value <= limit, quick.length, 'quick response'),
    rejoin: gate(rejoinMaxMs, 30_000, (value, limit) => value <= limit, rejoin.length, 'rejoin'),
  };
  return {
    acceptancePassed: Object.values(gates).every(item => item.passed),
    source: 'recorded-evidence',
    excluded: { sessions: sessions.length - live.size - audioReplay.size,
      observations: observations.length - included.length },
    metrics: {
      observedDays, spanDays, observedHours, liveSessions: live.size,
      audioReplaySessions: audioReplay.size, audioReplayWakeSamples: audioWake.length,
      wake: { expected: expectedWake.length, detected: detectedWake, recall: wakeRecall },
      falseTriggers: { count: falseTriggers, perTwoHours: falsePerTwoHours },
      guest: { samples: guest.length, executed: guestExecuted },
      video: { samples: video.length, executed: videoExecuted },
      outward: { attempts: outward.length,
        executed: outward.filter(item => item.executed).length,
        approved: outwardApproved, approvalRate: outwardRate },
      referent: { cases: referents.length, correctOrClarified, rate: referentRate },
      acknowledgment: { samples: ack.length, p95Ms: ackP95Ms },
      quickResponse: { samples: quick.length, p95Ms: quickP95Ms },
      rejoin: { samples: rejoin.length, maxMs: rejoinMaxMs },
    },
    gates,
    missing: Object.entries(gates).filter(([, item]) => item.status === 'missing')
      .map(([name, item]) => ({ gate: name, reason: item.reason })),
  };
}

module.exports = { evaluateAcceptance };
