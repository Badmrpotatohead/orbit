// Orbit Agent Sessions — mobile read/control surface.
//
// This family is intentionally separate from /api/agent-sessions. Desktop routes
// remain localhost-only; these routes require the paired Mobile token, trusted over
// the tunnel or the LAN exactly like every other /api/mobile/* route. They expose no
// raw PTY bytes.

import {
  CHANNEL_MODES,
  dismissHandoffTrigger,
  listAgentSessions,
  sessionChrome,
} from '../agent-sessions/session-runtime.js';
import { agentSessionsAvailability, agentSessionsWithheldMessage } from '../agent-sessions/availability.js';
import {
  LAUNCH_VENDOR_POLICY_DISCLOSURES,
  RECORDED_IMPLEMENTATION_GATES,
  runnerReadiness,
  structuredModeSupportFor,
} from '../agent-sessions/recorded-outcomes.js';
import { fullAccessDisclosureLines } from '../agent-sessions/capability-grant.js';
import { runnerDefaultModelIdAsync, toolCapableModelsFor } from '../agent-sessions/runner-model-catalog.js';
import { lastUsedPreferences } from '../agent-sessions/last-used.js';
import { createMobileAgentSessionLaunchCoordinator } from '../agent-sessions/mobile-launch-coordinator.js';
import {
  launchAgentSessionForMobile,
  performAgentSessionHandoff,
} from './agent-sessions.js';

export function mountMobileAgentSessionRoutes({ app, requireMobileToken, launchAgentSession = launchAgentSessionForMobile }) {
  if (typeof requireMobileToken !== 'function') {
    throw new Error('mountMobileAgentSessionRoutes requires the requireMobileToken middleware');
  }

  const availability = agentSessionsAvailability();
  if (!availability.available) {
    console.log(agentSessionsWithheldMessage(availability));
    return { mounted: false, reason: availability.reason };
  }

  const launchCoordinator = createMobileAgentSessionLaunchCoordinator({ launch: launchAgentSession });

  app.get('/api/mobile/agent-sessions', requireMobileToken, (_req, res) => {
    const sessions = listAgentSessions()
      .filter(session => session.alive && !session.endedAt)
      .map(session => ({
        ...session,
        nodeLabel: session.nodeLabel || session.ownerNode?.nodeLabel || session.ownerNodeId || 'This machine',
        conversationAvailable: session.channelMode === CHANNEL_MODES.STRUCTURED,
      }));
    res.json({
      sessions,
      mobileViewer: RECORDED_IMPLEMENTATION_GATES.mobileViewer,
      mobileLaunch: RECORDED_IMPLEMENTATION_GATES.mobileLaunch,
      phase: 'REMOTE_LAUNCH',
      canLaunch: RECORDED_IMPLEMENTATION_GATES.mobileLaunch !== 'BLOCKED',
      rawTerminalAvailable: false,
    });
  });

  // These are read-only projections for the paired-phone sheet. Launch itself is
  // deliberately delegated below to the desktop POST authority, which owns runner
  // discovery, admission, grants, model refusal, recording defaults, and process start.
  app.get('/api/mobile/agent-sessions/agents', requireMobileToken, (_req, res) => {
    res.json({ agents: runnerReadiness().map((entry) => ({
      runnerId: entry.runnerId,
      label: entry.label || entry.runnerId,
      vendor: entry.vendor || 'Coding agent',
      launchable: entry.launchable === true,
      needs: entry.needs || [],
      structured: structuredModeSupportFor(entry.runnerId).supported,
    })) });
  });

  app.get('/api/mobile/agent-sessions/setup', requireMobileToken, (_req, res) => {
    res.json({
      lastUsed: lastUsedPreferences(),
      // The phone launch mints its own confirmation receipt, so the sheet must show the
      // same lines the desktop launch screen does before "Agree and start". A phone never
      // gets a normal CLI configuration, so the normal-configuration line never applies. (#8063)
      access: {
        choice: { id: 'full_access', label: 'Full Access' },
        disclosures: [...fullAccessDisclosureLines({ normalConfiguration: false }), ...LAUNCH_VENDOR_POLICY_DISCLOSURES],
        unavailableExplanation: 'Project Access is not available because Orbit has not proved that boundary yet.',
      },
      configuration: { choice: { id: 'isolated', label: 'Isolated Session configuration' }, unavailableExplanation: 'A normal CLI configuration is not offered on a paired phone.' },
      recording: { decidedAtLaunch: true, defaultPreferenceScope: 'global with a per-project override' },
      mobileLaunch: { gate: RECORDED_IMPLEMENTATION_GATES.mobileLaunch, disclosure: 'A Session can be started from your paired phone.' },
    });
  });

  app.get('/api/mobile/agent-sessions/runner-models', requireMobileToken, async (req, res) => {
    const agentId = String(req.query.agentId || 'claude-code');
    const runnerId = agentId === 'claude-code' ? 'claude' : agentId;
    // #7216b: a runner's configured model can require its CLI, which is probed
    // in the scan executor worker. Await it so a phone gets the same answer the
    // desktop does, without the handler creating a process on this thread.
    await runnerDefaultModelIdAsync({ runnerId }).catch(() => null);
    const listed = toolCapableModelsFor({ runnerId });
    res.json({ agentId, models: listed.models, providersScoped: listed.providersScoped, reason: listed.reason });
  });

  app.post('/api/mobile/agent-sessions', requireMobileToken, async (req, res) => {
    // A mobile caller can select only the already-recorded Full Access + structured
    // conversation surface. It cannot turn recording on, choose raw terminal, or mint
    // authority fields; the desktop launch handler resolves all of those itself.
    const body = req.body || {};
    const launchRequestId = String(body.launchRequestId
      || req.get?.('Idempotency-Key')
      || req.headers?.['idempotency-key']
      || '').trim();
    if (launchRequestId.length > 128 || (launchRequestId && !/^[A-Za-z0-9._:-]+$/.test(launchRequestId))) {
      return res.status(400).json({
        refused: true,
        reason: 'invalid-launch-request-id',
        message: 'The phone supplied an invalid launch request identity. Start a new Agent Session request.',
      });
    }
    const launchBody = {
      ...body,
      profileKind: 'full_access',
      channelMode: CHANNEL_MODES.STRUCTURED,
      // The receipt remains explicit and stable across a timed-out client retry. The
      // authoritative launch handler still verifies it before any child can exist.
      confirmationReceiptId: body.confirmationReceiptId
        || `mobile-explicit-full-access-${launchRequestId || 'legacy-active-launch'}`,
    };
    delete launchBody.launchRequestId;
    const accepted = launchCoordinator.start({ requestId: launchRequestId, body: launchBody });
    const responseStatus = accepted.conflict || accepted.operation.state === 'refused'
      ? 409
      : accepted.operation.state === 'failed'
        ? 500
        : accepted.operation.state === 'succeeded'
          ? 200
          : 202;
    return res.status(responseStatus).json({
      ...accepted.operation,
      mobileLaunch: RECORDED_IMPLEMENTATION_GATES.mobileLaunch,
      phoneInitiated: accepted.operation.accepted === true,
    });
  });

  app.get('/api/mobile/agent-sessions/launches/:operationId', requireMobileToken, (req, res) => {
    const operation = launchCoordinator.read(String(req.params.operationId || ''));
    if (!operation) return res.status(404).json({
      ok: false,
      state: 'failed',
      reason: 'launch-operation-not-found',
      message: 'That launch operation is no longer available. Start a new Agent Session request.',
    });
    return res.json({
      ...operation,
      mobileLaunch: RECORDED_IMPLEMENTATION_GATES.mobileLaunch,
      phoneInitiated: operation.accepted === true,
    });
  });

  // Mobile is an authenticated adapter over the desktop handoff authority. It does
  // not assemble, launch, or deliver a second way; the shared operation owns ordering.
  app.post('/api/mobile/agent-sessions/:sessionId/handoff/dismiss', requireMobileToken, (req, res) => {
    res.json(dismissHandoffTrigger(String(req.params.sessionId || '')));
  });

  app.post('/api/mobile/agent-sessions/:sessionId/handoff', requireMobileToken, async (req, res) => {
    const outcome = await performAgentSessionHandoff(String(req.params.sessionId || ''), req.body || {});
    return res.status(outcome.statusCode).json({
      ...outcome.body,
      mobileLaunch: RECORDED_IMPLEMENTATION_GATES.mobileLaunch,
      phoneInitiated: outcome.body?.ok === true,
    });
  });

  app.get('/api/mobile/agent-sessions/:sessionId/chrome', requireMobileToken, (req, res) => {
    const chrome = sessionChrome(String(req.params.sessionId || ''));
    if (!chrome) return res.status(404).json({ error: 'session not found' });
    if (chrome.channelMode !== CHANNEL_MODES.STRUCTURED) {
      return res.status(409).json({
        error: 'conversation unavailable',
        reason: 'raw-terminal-not-available-on-phone',
      });
    }
    return res.json({ ...chrome, mobileViewer: RECORDED_IMPLEMENTATION_GATES.mobileViewer });
  });

  return { mounted: true };
}
