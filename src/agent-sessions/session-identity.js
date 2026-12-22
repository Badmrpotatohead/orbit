// ============================================================
// Orbit — Agent Sessions surface identity and billing disclosure
// ============================================================
// Spec v0.4 section 2.2 requires that every running Session persistently shows what
// it is, whose authority it runs under, and whose money it spends. Apollo now has
// two conversational surfaces that look superficially alike and are funded by
// completely different accounts:
//
//   APOLLO CHAT     — Orbit's own guide and operational copilot. Talks to a model
//                     through Sivants' API credentials. Sivants pays.
//   AGENT SESSION   — the user's own coding-agent CLI, running locally under their
//                     own vendor subscription. THE USER pays, from their own plan
//                     limits, and their own rate limits apply.
//
// Confusing the two is not a cosmetic problem. A user who believes Apollo is paying
// will burn their own Claude quota without realising it; a user who believes the
// Session is on Sivants' account will make cost decisions on a false premise. Both
// are the "product truthfulness" failure section 2.2 exists to prevent, so the
// distinction is a persistent badge, not a one-time notice at launch.
//
// This module owns the strings and the classification. It is pure and has no view
// layer, so the same descriptors drive the Apollo chrome, the launch screen, and any
// future surface without three copies drifting apart.

import { AXES } from './outcome-matrix.js';
import { recordedSetFor, structuredPermissionArgsFor } from './recorded-outcomes.js';

export const SURFACE_KINDS = Object.freeze({
  APOLLO_CHAT: 'apollo_chat',
  AGENT_SESSION: 'agent_session',
});

export const BILLING_SOURCES = Object.freeze({
  SIVANTS_API: 'sivants_api',
  USER_VENDOR_SUBSCRIPTION: 'user_vendor_subscription',
  USER_VENDOR_API_KEY: 'user_vendor_api_key',
  UNKNOWN: 'unknown',
});

function sessionCliLabel({ runnerId, cliIdentity, structuredChannel }) {
  const recorded = recordedSetFor(runnerId);
  const label = recorded?.label || String(cliIdentity || 'Agent').trim() || 'Agent';
  const channel = structuredChannel ? 'conversation' : 'terminal session';
  const authProved = recorded?.axes?.[AXES.AUTH_BOUNDARY] === 'AUTH_BOUNDARY_PROVED';
  const parityProved = recorded?.axes?.[AXES.DEVELOPER_PARITY] === 'DEVELOPER_PARITY_PASS';

  if (authProved && parityProved) return `${label} — ${channel}`;

  const unproved = [];
  if (!authProved) unproved.push('auth boundary');
  if (!parityProved) unproved.push('developer parity');
  const detail = unproved.length ? ` (${unproved.join(' and ')} unproved)` : '';
  const compatibility = recorded?.axes?.[AXES.INTERACTION] === 'RAW_ONLY'
    ? 'Unverified raw compatibility'
    : 'Compatibility not recorded';
  return `${label} — ${compatibility}${detail}`;
}

/**
 * The persistent descriptor for a surface. Every field here is meant to be shown,
 * not logged — this is the honesty surface.
 */
export function describeSurface({
  kind,
  billingSource = BILLING_SOURCES.UNKNOWN,
  agentLabel = null,
  agentVendor = 'Claude',
  accountHint = null,
  normalConfiguration = false,
  channelMode = 'pty',
} = {}) {
  if (kind === SURFACE_KINDS.APOLLO_CHAT) {
    return Object.freeze({
      kind,
      title: 'Apollo',
      subtitle: 'Orbit’s assistant',
      badge: 'Sivants account',
      badgeTone: 'sivants',
      billingSource: BILLING_SOURCES.SIVANTS_API,
      billingLine: 'Runs on Sivants’ account. Does not use your Claude plan.',
      // Apollo is not the coding agent and must never be mistaken for it (section 2.1).
      impersonationGuard: 'Apollo explains Orbit. It does not run your coding agent.',
      tooltips: Object.freeze([
        'Messages here are answered by Orbit’s own assistant.',
        'Billed to Sivants, not to your Claude subscription.',
      ]),
    });
  }

  if (kind === SURFACE_KINDS.AGENT_SESSION) {
    const usesOwnPlan = billingSource === BILLING_SOURCES.USER_VENDOR_SUBSCRIPTION;
    const vendorLabel = agentVendor ? String(agentVendor) : 'vendor';
    const lines = [
      usesOwnPlan
        ? `Runs on your own ${vendorLabel} subscription and counts against your plan limits.`
        : (billingSource === BILLING_SOURCES.USER_VENDOR_API_KEY
          ? 'Runs on your own vendor API key. You are billed directly for usage.'
          : 'Billing source not established for this Session.'),
    ];
    if (normalConfiguration) {
      // Section 2.2: the vendor billing source is known; tool billing is not, and
      // saying so is required rather than optional.
      lines.push('Tools you have enabled in your CLI configuration may have separate billing Orbit cannot see.');
    }
    const impersonationGuard = channelMode === 'structured'
      ? `Orbit never asks for your password inside a chat. ${(agentLabel ? String(agentLabel) : 'The agent')}'s replies are its own — Orbit lays them out, it doesn't write them.`
      : 'This is your agent’s own terminal. Orbit relays your keystrokes and does not answer for it.';
    return Object.freeze({
      kind,
      title: 'Agent Session',
      subtitle: agentLabel ? String(agentLabel) : 'Your coding agent',
      badge: 'Your account',
      badgeTone: 'user',
      accountHint: accountHint == null ? null : String(accountHint),
      billingSource,
      billingLine: lines[0],
      billingNotes: Object.freeze(lines.slice(1)),
      impersonationGuard,
      tooltips: Object.freeze([
        'This terminal is your coding agent running locally.',
        usesOwnPlan
          ? `Usage counts against your own ${vendorLabel} plan, not Sivants’.`
          : 'Usage is billed to you, not to Sivants.',
      ]),
    });
  }

  throw new Error('surface-kind-unknown');
}

/**
 * A one-line comparison for places that show both at once (for example a switcher).
 * Kept adjacent to `describeSurface` so the two can never disagree.
 */
export function surfaceComparison() {
  return Object.freeze([
    Object.freeze({
      kind: SURFACE_KINDS.APOLLO_CHAT,
      label: 'Apollo',
      funding: 'Sivants pays',
      detail: 'Orbit’s assistant, answering about Orbit.',
    }),
    Object.freeze({
      kind: SURFACE_KINDS.AGENT_SESSION,
      label: 'Agent Session',
      funding: 'You pay',
      detail: 'Your coding agent’s own terminal, on your subscription.',
    }),
  ]);
}

/**
 * Everything a running Session must show at all times (section 2.2's list).
 *
 * Returned as data rather than markup so the renderer cannot quietly drop a field:
 * a missing entry here is visible as a missing row, not as an absent string.
 */
export function persistentSessionChrome({
  projectName,
  workspacePath,
  profileKind,
  normalConfiguration,
  cliIdentity,
  runnerId = null,
  processState,
  transcriptState,
  billingSource,
  agentVendor = 'Claude',
  concurrentSessionsKnown = false,
  requestedModel = null,
  reportedModel = null,
  // True once the agent has spoken its own opening message on a structured channel.
  // Only then can Orbit say the agent did not report a model.
  modelReportingSettled = false,
  structuredChannel = false,
  concurrentSessionLimit = null,
}) {
  const waitingForFirstReply = structuredChannel && !modelReportingSettled;
  const rows = [
    { id: 'surface', label: 'Agent Session', value: projectName ? `${projectName}` : 'Session' },
    { id: 'workspace', label: 'Live workspace', value: workspacePath || 'not established' },
    {
      id: 'profile',
      label: 'Access',
      // #8595: a structured Claude Full Access Session launches in bypassPermissions, so
      // the chip says so rather than leaving the operator to expect approval prompts.
      value: profileKind === 'full_access'
        ? (structuredChannel && structuredPermissionArgsFor(runnerId || cliIdentity, profileKind).length
          ? 'Full Access — does not ask before tool calls' : 'Full Access')
        : 'Project Access',
      tone: profileKind === 'full_access' ? 'warn' : 'normal',
    },
    {
      id: 'configuration',
      label: 'Agent configuration',
      value: normalConfiguration ? 'Your normal CLI configuration' : 'Isolated Session configuration',
    },
    {
      id: 'cli',
      label: 'Agent',
      // The recorded outcome set, not the content-free version preflight, owns this
      // claim. Approved shared-login runners intentionally report no version, but that
      // absence is not evidence that their terminal compatibility is unverified.
      value: sessionCliLabel({ runnerId, cliIdentity, structuredChannel }),
    },
    { id: 'process', label: 'Process', value: processState },
    {
      id: 'transcript',
      label: 'Recording',
      value: transcriptState === 'recording' ? 'On' : 'Off',
    },
    {
      id: 'billing',
      label: 'Billing',
      value: waitingForFirstReply
        ? 'Waiting for the agent\'s first reply'
        : billingSource === BILLING_SOURCES.USER_VENDOR_SUBSCRIPTION
          ? `Your ${agentVendor || 'vendor'} subscription`
          : (billingSource === BILLING_SOURCES.USER_VENDOR_API_KEY ? 'Your vendor API key' : 'Not established'),
      tone: 'user',
    },
    {
      id: 'pipeline',
      label: 'Pipeline',
      // Invariant I15's user-facing half.
      value: 'Work done here is not Pipeline-verified',
      tone: 'muted',
    },
  ];
  if (concurrentSessionsKnown) {
    rows.push({
      id: 'concurrency',
      label: 'Shared workspace',
      value: 'Another Session is open on this project — concurrent changes possible',
      tone: 'warn',
    });
  }
  if (Number.isFinite(Number(concurrentSessionLimit)) && Number(concurrentSessionLimit) > 0) {
    const limit = Number(concurrentSessionLimit);
    rows.push({
      id: 'idle-policy',
      label: 'Idle sessions',
      value: `Idle sessions stay open until a new launch needs the slot (cap ${limit}).`,
      tone: 'muted',
    });
  }
  if (waitingForFirstReply || requestedModel || reportedModel || modelReportingSettled) {
    rows.push({
      id: 'model',
      label: 'Model',
      // THE THIRD CASE IS THE POINT. An agent that has finished its handshake and named
      // no model has REPORTED NOTHING, which is a different fact from Orbit having
      // failed to look it up. "Unavailable" would describe an Orbit failure; this says
      // whose silence it is. Before the handshake settles, `modelReportingSettled` is
      // false and a structured Session shows an explicit pending row, because
      // "not yet" is not "never". PTY Sessions still omit this row entirely.
      value: waitingForFirstReply
        ? 'Waiting for the agent\'s first reply'
        : requestedModel && reportedModel && requestedModel !== reportedModel
          ? `asked for ${requestedModel}, agent reports ${reportedModel}`
          : (reportedModel
            || (requestedModel
              ? `asked for ${requestedModel}`
              : 'model not reported by this agent')),
    });
  }
  return Object.freeze(rows.map(row => Object.freeze(row)));
}
