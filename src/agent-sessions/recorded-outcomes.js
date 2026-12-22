// ============================================================
// Orbit — Agent Sessions recorded outcome set
// ============================================================
// The single source of truth for what the product owner has actually RECORDED for
// the approved tuple. `outcome-matrix.js` decides what a set of values MEANS; this
// file is the set itself, and nothing else in the codebase may invent one.
//
// Every value carries its provenance in a comment, because an axis value and the
// reason for it are not separable: `EMBED_ALLOWED` recorded because a vendor
// confirmed it in writing, and `EMBED_ALLOWED` recorded because the product owner
// accepted a risk, permit exactly the same launches but carry entirely different
// obligations — one needs no further action, the other needs a disclosure and a
// reopening trigger.
//
// Changing a value here is a product-owner decision that must be recorded in
// `context/audits/`. Editing it to make something work is not a decision.

import { AXES } from './outcome-matrix.js';

// Retained review is a narrower protocol/profile tuple than an ordinary coding
// terminal. Evidence: context/verification/codex-retained-review.md. This does
// not change the runner's normal terminal or ACP readiness.
export function recordedRetainedReviewChannel(runnerId) {
  if (runnerId === 'codex') return { supported: true, transport: 'codex-review', args: [], excludesModelArgs: true };
  return null;
}
import {
  resolveConfigIsolation,
  applyConfigIsolationEnv,
  credentialAvailability,
  normaliseRunnerId,
  runnerCredentialModel,
} from '../agent-config-isolation.js';

export const RECORDED_TUPLE = Object.freeze({
  vendor: 'Anthropic',
  cli: 'Claude Code CLI (official binary, unmodified)',
  operatingSystem: 'win32',
  workspace: 'live project working tree',
  profiles: Object.freeze(['full_access']),
  interaction: 'raw terminal, and a structured conversation channel (audit-017, audit-018)',
  specDigest: '1C5B503EE51DFBCBA29DF5A4FE789C7A9484F21BB0B5CA3395F3FED91B017790',
  amendments: Object.freeze([
    'apollo-agent-sessions-spec-v0.4-amendment-001.md',
    'apollo-agent-sessions-spec-v0.4-amendment-002.md',
  ]),
});

// ════════════════════════════════════════════════════════════
// The standing embedding policy
// ════════════════════════════════════════════════════════════
// Recorded 2026-08-31 by Chris Rupp, in
// context/audits/audit-014-agent-sessions-standing-vendor-policy.md.
//
// WHAT IT REPLACES. audit-012 recorded the vendor-policy axis EMBED_ALLOWED for
// Anthropic alone, on grounds specific to Anthropic. That structure does not survive
// contact with the actual product: Orbit's runner registry already carries Claude
// Code, Codex, AGY, Grok and OpenCode, and OpenCode alone can route to any
// provider a user configures. A per-vendor gate would mean a new recorded decision
// every time someone points OpenCode at a different model, which is not a control —
// it is a queue.
//
// WHAT IT IS. A decision about the LAUNCH PATTERN rather than about any one vendor.
// Every clause below is a property Orbit controls and invariant I1 already enforces,
// which is what makes the policy checkable rather than aspirational:
//
//   - the official binary, unmodified, as the user installed it;
//   - ordinary interactive mode — no imitated vendor API, no private endpoint;
//   - driven by real human keystrokes through the input broker, never synthesised
//     turns or injected instructions the user did not type;
//   - the user's own credentials, entered by the user, spent against the user's own
//     account or subscription;
//   - no spoofed or suppressed client identity, and no attempt to appear to the vendor
//     as anything other than their own CLI running on the user's machine.
//
// A CLI that meets these is covered the day it is added. A CLI that CANNOT meet them —
// one requiring a patched binary, a scraped endpoint, or a shared Orbit-owned account —
// is not covered, and gets no launch until a separate decision is recorded for it.
//
// WHAT IT IS NOT. It is not a claim that any vendor has permitted this. No vendor has
// been asked and none has answered. It is an accepted risk, recorded with its exposure
// and its reopening triggers, and it remains disclosed to the user before launch.
//
// WHAT IT DOES NOT UNBLOCK. This decision moves ONE axis. Every runner still has to
// prove its own auth boundary and pass its own developer-parity fixtures, and those
// are evidence, not decisions — no recording can substitute for them. A runner covered
// by this policy and unproved elsewhere still refuses to launch, and should.
export const STANDING_EMBEDDING_POLICY = Object.freeze({
  id: 'standing-embedding-policy-001',
  recordedBy: 'Chris Rupp',
  recordedOn: '2026-08-31',
  recordedIn: 'context/audits/audit-014-agent-sessions-standing-vendor-policy.md',
  supersedes: 'the per-vendor reading of the vendor-policy axis in audit-012',
  conditions: Object.freeze([
    'official-binary-unmodified',
    'ordinary-interactive-mode',
    'human-keystrokes-only',
    'user-own-credentials',
    'no-client-identity-spoofing',
  ]),
});

/**
 * The vendor-policy axis value for one runner.
 *
 * Deliberately a FUNCTION of the launch pattern rather than a lookup table of vendor
 * names: a table would have to be edited for every new CLI, and the whole point of the
 * standing policy is that it already covers CLIs nobody has chosen yet. A runner that
 * cannot satisfy the conditions is refused here rather than being quietly omitted.
 */
export function vendorPolicyFor(runnerId, { conditionsMet = STANDING_EMBEDDING_POLICY.conditions } = {}) {
  const missing = STANDING_EMBEDDING_POLICY.conditions.filter((c) => !conditionsMet.includes(c));
  if (missing.length) return { value: 'BLOCKED', missing: Object.freeze(missing) };
  return { value: 'EMBED_ALLOWED', missing: Object.freeze([]) };
}

// ── Per-runner configuration isolation ───────────────────────
// Amendment 001 requires a Session to use its own agent configuration rather than the
// user's terminal login. For Claude that is CLAUDE_CONFIG_DIR, verified in operation.
//
// Unverified is recorded as unverified. Guessing an environment variable name would
// produce a Session that silently shares the user's real login — the exact failure
// amendment 001 exists to prevent, and one that would look like it worked.
//
// UPDATED 2026-09-01 (audit-019 §3). The earlier note said no other runner "was observed
// honouring an override". That was true when written and is no longer: the supported
// Agent Session CLIs were
// probed directly, and three were found not only to honour an override but to be relied
// on by Orbit's own shipped code while this record still called them unknown —
// `src/server.js` for CODEX_HOME, `src/codewhale-runner.js` (which THROWS without it) for
// CODEWHALE_HOME, and `src/runner-permission-preflight.js` for GROK_HOME. The record
// disagreeing with the code was the defect.
//
// Two remain false, each with the ONE outstanding test named rather than left vague.
// `verified` here feeds runnerReadiness() reporting only — it gates no launch, and every
// non-Claude runner still needs an auth-boundary proof and parity fixtures.
export const CONFIG_ISOLATION = Object.freeze({
  claude: Object.freeze({ mechanism: 'env:CLAUDE_CONFIG_DIR', verified: true }),
  // Observed: `codex doctor` under an isolated home reports the isolated auth.json and
  // "no Codex credentials were found"; the real home reports "auth is configured".
  codex: Object.freeze({ mechanism: 'env:CODEX_HOME', configPath: '~/.codex/config.toml', verified: true }),
  // Observed: `grok du` reports the isolated tree rather than the real ~/.grok, and
  // auth.json lives inside that tree.
  grok: Object.freeze({ mechanism: 'env:GROK_HOME', configPath: '~/.grok/config.toml', verified: true }),
  // UPDATED 2026-09-03 (audit-038-opencode). The note here used to say the outstanding
  // test was "impossible on the probe machine, which has none". That was the defect: the
  // machine DOES have a stored credential (an OpenRouter API key in
  // ~/.local/share/opencode/auth.json), so the test was runnable all along and has now
  // been run. `opencode auth list` reports "1 credentials" from the real home and
  // "0 credentials" with all four XDG variables pointed at a throwaway tree, naming the
  // isolated auth.json as the path it consulted; all four roots were populated, and the
  // real home was re-read afterwards and was unchanged.
  //
  // APPROVED AND APPLIED 2026-09-03 by Chris Rupp (#7059, proposal P2 of
  // context/audits/audit-039-agent-sessions-conditional-auth.md). The field read
  // `verified: false` with an outstandingTest naming exactly this sign-off, because the
  // proof passing is a measurement and flipping the field is a decision — and that is the
  // product owner's line to sign, not the measuring agent's. It is now signed.
  // Evidence: context/audits/audit-038-opencode-agent-session-proofs.md.
  //
  // Read alongside the environment finding in the same audit: XDG isolation moves the
  // STORED credential and does nothing about an inherited one. A provider key in the
  // operator's shell is still visible to an isolated OpenCode as an "Environment"
  // credential, and NEUTRALISED_SESSION_ENV does not yet strip the non-Anthropic names.
  opencode: Object.freeze({
    mechanism: 'env:XDG_DATA_HOME,XDG_CONFIG_HOME,XDG_CACHE_HOME,XDG_STATE_HOME',
    verified: true,
  }),
  // CORRECTED 2026-09-03, second pass (audit-038-antigravity). The first pass this day
  // concluded "inconclusive, because this operator has no AGY login". THAT WAS WRONG, and
  // it was wrong in the safe-looking direction, which is the dangerous one: it recorded a
  // missing measurement where the measurement had actually come back NEGATIVE.
  //
  // WHAT THE FIRST PASS GOT WRONG. It read the startup lines "You are not logged into
  // Antigravity" and "Auth mode is unspecified" and stopped there. Those lines appear in
  // EVERY agy run, signed in or not: they are a startup race against the language server,
  // logged before chained auth resolves. Roughly 200ms later the same log says:
  //
  //     auth.go:148]        ChainedAuth: authenticated via keyring (effective: keyring)
  //     server_oauth.go:192] applyAuthResult: email=<the operator>, authMethod=consumer
  //
  // The operator is signed in. The interactive banner says so plainly ("Google AI Pro").
  //
  // WHAT IS ACTUALLY PROVED, and it is a hard negative rather than an unknown. That same
  // ChainedAuth line appears in the log of the run made with HOME, USERPROFILE, APPDATA
  // and LOCALAPPDATA ALL redirected to a throwaway tree — authenticated, via keyring, as
  // the same real account. The isolated home got its own fresh CLI tree and the operator's
  // real credential anyway.
  //
  // The credential is in the OS keyring, which is scoped to the Windows user account. No
  // environment variable relocates it, so environment redirection is not a weak mechanism
  // for this runner: it is the wrong KIND of mechanism, and no amount of adding variables
  // will fix it. An AGY Session started today would run on the operator's real login while
  // Orbit's own record claimed it had its own — the precise failure amendment 001 exists
  // to prevent.
  //
  // STOPPED HERE. No auth-boundary proof and no parity run were attempted, and none may be
  // until a mechanism exists that gives a Session its own AGY credential. Candidates seen
  // in the binary but untested: ANTIGRAVITY_EXECUTABLE_DATA_DIR, AGY_ADC_AUTH, and the
  // sidecar variables (ANTIGRAVITY_LS_ADDRESS, ANTIGRAVITY_SIDECAR_UI_TOKEN). A keyring
  // credential may well mean the honest long-term answer is that AGY cannot be hosted as
  // an Agent Session at all, which is a legitimate outcome and better than a false one.
  //
  // Do not read this as a defect unique to AGY. It is the general lesson: a file-based
  // isolation proof is only valid for a CLI that keeps its credential in a FILE. Codex,
  // Grok and OpenCode were each proved with a positive and a negative control that named
  // the credential file; CodeWhale exposes a `store` layer that is keyring-shaped and
  // currently empty on this machine, so its proof must be re-run against a stored
  // credential before it is trusted the way the other three are.
  antigravity: Object.freeze({
    mechanism: 'none-found (credential lives in the OS keyring; HOME/USERPROFILE/APPDATA/LOCALAPPDATA redirection is DISPROVED)',
    // APPROVED AND APPLIED 2026-09-03 by Chris Rupp (#7059, proposal P4 of
    // context/audits/audit-039-agent-sessions-conditional-auth.md). `verified` STAYS FALSE:
    // the isolation claim really is disproved and nothing about that changed. What changed
    // is the outstanding test, which used to demand a mechanism this runner does not need.
    verified: false,
    outstandingTest: 'none for isolation: under the #7059 redefinition an AGY Session reuses the keyring login the operator already has, exactly as the AGY queue runner has done for months, and the launch screen says so. What is still outstanding is B2 — an observable authenticated state for the capture gate, since AGY exposes no credential FILE to stat.',
  }),
});

export function configIsolationFor(runnerId) {
  return CONFIG_ISOLATION[String(runnerId || '').trim().toLowerCase()]
    || Object.freeze({ mechanism: 'unknown', verified: false });
}

export const RECORDED_AXES = Object.freeze({
  // ACCEPTED RISK, not vendor confirmation. Recorded 2026-08-31 by Chris Rupp on
  // three grounds: Orbit already spawns this CLI in a PTY in shipped code
  // (electron/pty-manager.cjs and ~90 references in src/spawn/spawn-claude-code.js),
  // so this is a standing posture rather than a new one; the one enforcement action
  // found (audit-006 E10) targeted client-identity SPOOFING, which invariant I1
  // structurally prevents; and comparable products are understood to ship the same
  // pattern. No Anthropic source affirmatively permits it — see audit-012 for the
  // exposure, disclosure and reopening trigger this acceptance carries.
  [AXES.VENDOR_POLICY]: vendorPolicyFor('claude').value,

  // PRODUCT-OWNER DECISION, recorded 2026-09-01 by Chris Rupp. This read `RAW_ONLY`
  // with the note "composer is deferred to Phase 4 and carries its own unresolved
  // vendor questions". Both halves of that note have since been answered for this CLI
  // and this CLI only:
  //
  //   - The vendor question was what a composer would be writing INTO. audit-017
  //     measured the answer — bidirectional stream-json in interactive mode, on the
  //     subscription — and audit-018 built the governed message lane that uses it,
  //     with the same fence, lease and minted frame ids as the byte path.
  //   - The deferral was to a phase that has now happened. audit-020 shipped the
  //     conversation surface, and on that channel the composer is not an enhancement:
  //     raw keystrokes are refused by name, so a session without one has no input.
  //
  // The decision is therefore that the recorded value was STALE, not that a rule was
  // waived. Nothing was edited here to make a test or a gate pass — `composerOffered`
  // is read by one assertion and no production path, and this value moves neither the
  // foundation aggregate nor the Developer V1 release aggregate. See audit-020 §8.1.
  //
  // It stays RAW_ONLY for every other runner (see `unprovenRunnerAxes`), because none
  // of them has a measured structured channel and a composer over a PTY is still the
  // unanswered question this value used to describe.
  [AXES.INTERACTION]: 'COMPOSER_AND_RAW',

  // Omitted rather than claimed: no proved enforcement mechanism is recorded, and
  // the spec requires omission over an unproved label.
  [AXES.PROJECT_ACCESS]: 'NOT_PROVED',

  // Implemented, disclosed and tested (capability-grant.js).
  [AXES.FULL_ACCESS]: 'FULL_ACCESS_ALLOWED',

  // Proved under spec amendment 001, which replaces the fused I2 with render /
  // persist / egress. Capture is gated on an observed authenticated state rather
  // than on detecting an auth flow mid-stream, so the signal that does not exist is
  // no longer required. See audit-012.
  [AXES.AUTH_BOUNDARY]: 'AUTH_BOUNDARY_PROVED',

  // PASS as of the run recorded in audit-015, with the machine evidence in
  // context/audits/agent-sessions-parity-report.json: 12 fixtures measured, 0 failed,
  // 0 required left open, feasibility PARITY_FEASIBLE_FOR_IMPLEMENTATION.
  //
  // This axis was never a decision anyone could record away — it was always blocked on
  // COVERAGE, and the coverage now exists. The four fixtures unmeasured in audit-007 are
  // measured: a real git remote and package install, a real listening port fetched from a
  // separate process, the agent CLI's own interactive menu driven by a governed keystroke,
  // and its own permission prompt answered BOTH ways through the governed path — denied
  // leaving no file, approved creating one. The Full Access authority manifest is
  // measured against a real governed child.
  //
  // Re-run the harness after any change to the input path. Do not set this back to
  // BLOCKED by hand: the harness is the authority and writes its own verdict.
  [AXES.DEVELOPER_PARITY]: 'DEVELOPER_PARITY_PASS',

  // PRODUCT-OWNER DECISION, recorded by Chris Rupp in audit-029 on 2026-09-02:
  // audit-016's capture gate, audit-027's deletion UI, and audit-028's explicit
  // recording default now support local transcript recording for Claude Code.
  [AXES.TRANSCRIPT]: 'LOCAL_TRANSCRIPT_APPROVED',

  // linkSync no-replace publication verified on real NTFS.
  [AXES.SAVE_AS]: 'SAVE_AS_APPROVED',

  // A user-operated candidate UI exists (#6925). #6988 closed six of audit-023 §4's
  // gaps — rediscovery, edit, discard, disclosed expiry, server-side config revision
  // and the direct-edits disclosure — measured in audit-025. Amendment-003 defers
  // selected-transcript artifacts.
  //
  // FLIPPED 2026-09-09 by audit-045 (context/audits/audit-045-developer-v1-gate.md):
  // real-page proof of the candidate routes across a restart, captured in
  // scripts/agent-sessions-candidate-real-page-proof.mjs. That proof also found
  // Finding 1 — an unregistered destination could be transferred to — which is
  // fixed in the same commit that flips this value (Prompt #7315): prepare now
  // refuses an unregistered destination, and transfer now fails to `transfer_error`
  // rather than `pipeline_owned` when the destination is unregistered or pathless
  // at transfer time. Claude Code only; the other runners remain unproven.
  // Moving this value is a product-owner decision, not an implementation one.
  [AXES.PIPELINE_CANDIDATE_UI]: 'UI_CANDIDATE_APPROVED',

  // Optional; not built. Cannot substitute for the required UI.
  [AXES.AGENT_CANDIDATE_TOOL]: 'NO_AGENT_TOOL',
});

/**
 * Implementation gates, per spec section 4.5. These are properties of the shipped
 * code, proved by acceptance fixtures — not product-owner decisions, and not
 * settable by recording anything.
 */
export const RECORDED_IMPLEMENTATION_GATES = Object.freeze({
  // Prompt #7018 fixture-proved the paired-token, single-lease, content-only runtime.
  // Prompt #7266 proves the phone may use that runtime over the tunnel or LAN: the
  // paired Mobile token with full scope is the authority, not the network path.
  mobileViewer: 'REMOTE_VIEWER_PROVED',
  // The phone delegates through the desktop's sole launch authority and stays on the
  // structured conversation surface. It does not gain a second launch path or raw PTY
  // access when the paired request arrives over the tunnel.
  mobileLaunch: 'REMOTE_LAUNCH_PROVED',
  // One broker owns the sole writable PTY handle; proved by the input-broker suite.
  soleWriter: true,
  // Exact process identity and verified termination; proved by the launch suite and
  // delegated to Orbit's existing process-identity authority.
  exactProcessIdentity: true,
  // TRUE as of the I3/I4 acceptance run recorded in
  // context/audits/audit-013-agent-sessions-renderer-proof.md, with the machine
  // evidence in context/audits/agent-sessions-renderer-proof.json.
  //
  // This is an implementation gate, so it is set by a fixture passing and by nothing
  // else. scripts/agent-sessions-renderer-proof.mjs loads the REAL Apollo surface
  // from the running server, mounts the shipped terminal through the shipped
  // _apolloAgentSessionMountTerminal, and feeds the whole HOSTILE_CORPUS to the
  // shipped _apolloAgentSessionConnect message handler in two arms — bytes delivered
  // through a real ConPTY, and the same bytes injected raw for what ConPTY strips.
  // Across every case no trusted control was created, relabelled with terminal
  // content, focused, moved or covered; the window title, location and clipboard were
  // untouched; and no clickable link appeared, inside the canvas or outside it.
  //
  // Re-run it after ANY change to the panel renderer or the vendored xterm build. It
  // is the only thing standing behind this value.
  terminalRenderer: true,
  // Profiles are labelled truthfully and cannot silently elevate; proved by the
  // capability-grant suite.
  profileLabel: true,
});

/**
 * remoteNodeSession — can this runner actually be launched and driven on a REMOTE Orbit
 * node (today, the WSL node) rather than on this computer?
 *
 * Per runner, because it is a measurement of one CLI on one node and nothing about
 * Claude's behaviour there predicts Codex's. UNPROVED is the only honest value until a
 * real launch has happened on a real node: the code path exists and is unit-tested
 * against fixtures, and a fixture is not a distro. See
 * context/audits/audit-040-wsl-node-agent-sessions.md for what was and was not run.
 *
 * STILL UNPROVED AFTER THE SECOND PASS (2026-09-08), and the reason changed. There is now
 * a real WSL node on the probe machine, the owner-node host is registered on the link (it
 * previously was not, which is why every forwarded launch was answered "this node is not
 * offering Agent Sessions" by a node whose capability list said otherwise), and the helper
 * artifact carrying that fix is built. What is missing is provisioning, not code: the
 * service user cannot traverse the project's `/home` folder, the agent CLIs are installed
 * under a different user's HOME and are absent from the service's PATH, and the project is
 * not registered in the node's own config so no projection claims it. Audit §6.4 lists all
 * three as exact root commands. A registered host and a refused UNC path are not a Session.
 *
 * STILL UNPROVED AFTER THE THIRD PASS (2026-09-08), and the reason is now one step. All
 * three of the second pass's blockers had a single cause - the helper ran as a locked-down
 * service account rather than as the person - and the helper now runs as the person: the
 * unit is rendered with their account and their HOME, the launcher takes PATH from their
 * own login shell, and the state directory is theirs, so registering a Linux folder needs
 * no root at all. The artifact carrying that was rebuilt and read back (audit §7.3). What
 * has not happened is the root upgrade that installs it, and therefore no Session has run
 * on the node. Audit §7.4 is the remaining list: one sudo command the operator runs, then
 * one non-root registration. A rendered unit inside an artifact is not a running service,
 * and a running service is not a Session.
 *
 * PROVED FOR CLAUDE AND CODEX — fourth pass, 2026-09-08 (audit §8). On the operator's
 * Ubuntu-24.04 helper (node 87924eda…, running as the person, artifact rebuilt with the
 * broker-derived content key and the relayed viewer's readyState): a structured Claude
 * Code Session launched on the node from the desktop route (pid 26165 inside the distro,
 * `stdio:` epoch), the Apollo window attached over the relay, one message crossed, the
 * reply "ready" rendered in the desktop conversation, the chrome reported the model and
 * "Your Anthropic subscription" as measured by the agent's own init, and End from the
 * desktop removed the process on the node. A Codex Session on the PTY channel launched
 * on the node (pid 26477) and its terminal bytes reached the desktop xterm (Codex's own
 * directory-trust prompt), then ended. Antigravity, Grok and OpenCode are installed on no
 * node yet and stay UNPROVED: a value is earned per runner, not inherited.
 *
 * This axis does NOT gate the local path. A desktop-owned Session is unaffected by it —
 * that is the whole compatibility contract of the change that introduced it. What it
 * gates is Orbit's willingness to CLAIM remote sessions work, which is a claim only a run
 * can settle.
 */
export const RECORDED_REMOTE_NODE_SESSION = Object.freeze({
  claude: 'REMOTE_NODE_SESSION_PROVED',
  codex: 'REMOTE_NODE_SESSION_PROVED',
  antigravity: 'UNPROVED',
  grok: 'UNPROVED',
  opencode: 'UNPROVED',
});

/** The recorded remote-node value for one runner. Unknown runners are UNPROVED too. */
export function remoteNodeSessionFor(runnerId) {
  const id = normaliseRunnerId(runnerId);
  return Object.freeze({
    runnerId: id,
    value: RECORDED_REMOTE_NODE_SESSION[id] || 'UNPROVED',
    proved: RECORDED_REMOTE_NODE_SESSION[id] === 'REMOTE_NODE_SESSION_PROVED',
  });
}

/**
 * Accepted risks that ride with the recorded set. Each must remain disclosed to the
 * user before the action it describes. Reopening triggers are enforced by review,
 * not by code.
 */
// ════════════════════════════════════════════════════════════
// Per-runner recorded sets
// ════════════════════════════════════════════════════════════
// One approved tuple was always a simplification. `recomputeOutcome` never depended on
// it — it takes a recorded set as an argument — so what was missing was a set per
// runner, not a new matrix.
//
// Read the non-Claude entries carefully: the vendor axis is EMBED_ALLOWED because the
// standing policy covers them, and EVERYTHING ELSE that needs evidence is BLOCKED,
// because no evidence exists. That is not pessimism; an axis whose value was never
// measured has exactly one honest value. These runners will refuse to launch, and the
// refusal will name the axis that has not been proved.
//
// What each new runner needs before it can launch:
//   1. a verified configuration-isolation mechanism (see CONFIG_ISOLATION);
//   2. an auth-boundary proof under amendment 001, per CLI, because each has its own
//      sign-in flow and its own notion of an observed authenticated state;
//   3. its own agent-cli-interactive-menus and agent-cli-permission-prompts fixtures.
// The vendor-neutral fixtures — keystroke overhead, paste, unicode, reply flood, the
// terminal renderer proof — measure Orbit and carry over unchanged.

/**
 * Runners whose ACP (Agent Client Protocol) mode has been MEASURED against the real
 * binary, with the raw frames committed beside this record.
 *
 * PRODUCT-OWNER DECISION, recorded 2026-09-05 by Chris Rupp: the conversation view is
 * the default Agent Session surface for every provider, and the raw terminal is the
 * toggle. `MEASURED_INTERACTION_CHANNELS` below still records what it recorded — that
 * none of these five offers a structured channel inside its ordinary interactive mode —
 * and that finding has not been overturned. What changed is the CONCLUSION drawn from
 * it. Audit-038 read "the structured surface is a separate mode" as "so the Session is a
 * terminal". The operator's decision is the opposite reading: for a runner whose separate
 * mode is a genuinely bidirectional protocol, that mode IS the Session, and the terminal
 * is what the raw toggle shows.
 *
 * THE BAR FOR AN ENTRY HERE IS A SAVED SAMPLE, NOT A SPECIFICATION. Each entry names the
 * committed capture its decoder was written from. A runner with no capture does not get
 * an entry, does not get an ACP launch, and keeps the terminal — which is why Grok is
 * absent below despite being in scope for #7150. See audit-043 for what stopped it.
 */
export const MEASURED_ACP_CHANNELS = Object.freeze({
  opencode: Object.freeze({
    // `opencode acp` — a real bidirectional Agent Client Protocol server over stdio.
    args: Object.freeze(['acp']),
    measuredCliVersion: '1.18.18',
    measuredOn: '2026-09-05',
    protocolVersion: 1,
    // Every lifecycle stage below was observed in these captures, not inferred:
    // initialize, session/new, streamed agent text, a tool call and its result, a
    // permission request and its answer, cancel, and turn end.
    samples: Object.freeze([
      'context/audits/acp-samples/acp-opencode-lifecycle-2026-09-05.jsonl',
      'context/audits/acp-samples/acp-opencode-permission-2026-09-05.jsonl',
    ]),
    evidence: 'context/audits/audit-043-acp-client-agent-sessions.md',
    // What the raw toggle shows for this runner. ACP and the TUI are siblings, not
    // modes of one process, so the toggle renders THIS session's transcript plainly
    // rather than attaching a second, separate process the person did not start.
    rawToggle: 'acp-transcript-rendered-plainly',
  }),
});

/**
 * The measured ACP record for a runner, or null.
 *
 * Null is the answer for every runner nobody has captured frames from. It is checked in
 * exactly one place — `structuredModeSupportFor` — so a runner cannot acquire a
 * conversation surface by any route other than having its samples committed.
 */
export function measuredAcpChannelFor(runnerId) {
  return MEASURED_ACP_CHANNELS[normaliseRunnerId(runnerId)] || null;
}

// ════════════════════════════════════════════════════════════
// The app-server interaction channel — a SECOND surface, not a replacement
// ════════════════════════════════════════════════════════════
//
// `codex app-server` is a separate mode from the Codex CLI. MEASURED_INTERACTION_CHANNELS
// below still records what audit-038 measured — that Codex's ORDINARY INTERACTIVE MODE
// offers no structured channel — and nothing here overturns that. What this record adds is
// the other mode, measured on its own terms, with its own values and its own evidence.
// Presenting it as the interactive CLI would be the misrepresentation #7641's first
// failure condition names; offering it beside the terminal, with the terminal still the
// default, is what was actually approved.
//
// The launch invocation, as its own constant rather than a literal at a call site: a
// second mode whose arguments are typed inline is how two surfaces drift apart.
export const CODEX_APP_SERVER_ARGS = Object.freeze(['app-server']);

/**
 * The seven gates #7641 Part A required, at their refusing value.
 *
 * Every axis of a NEW channel starts BLOCKED, for the reason the per-runner sets give:
 * an axis whose value was never measured has exactly one honest value. A channel record
 * that omitted a gate would read as silence where the honest answer is refusal.
 */
export const APP_SERVER_GATES_BLOCKED = Object.freeze({
  billingSource: 'BLOCKED',
  assistantStream: 'BLOCKED',
  toolCall: 'BLOCKED',
  permissionAsk: 'BLOCKED',
  stop: 'BLOCKED',
  configAllowRuleBypass: 'BLOCKED',
  accessPosture: 'BLOCKED',
});

/**
 * Runners whose app-server mode has been MEASURED against the real binary, with the raw
 * frames committed beside this record.
 *
 * THE BAR IS A SAVED FRAME, NOT A SPECIFICATION — the same bar MEASURED_ACP_CHANNELS is
 * held to. Each gate below names the committed capture that proves it, and a gate with no
 * capture keeps its BLOCKED value from APP_SERVER_GATES_BLOCKED above.
 *
 * MEASURED 2026-09-18, prompt #7641, codex-cli 0.155.0 on Windows 11. Full table and the
 * verbatim frames: context/audits/audit-051-codex-app-server.md.
 */
export const MEASURED_APP_SERVER_CHANNELS = Object.freeze({
  codex: Object.freeze({
    args: CODEX_APP_SERVER_ARGS,
    label: 'Codex CLI · conversation (app-server)',
    measuredCliVersion: '0.155.0',
    measuredOn: '2026-09-18',
    // The vendor calls this mode experimental in its own `--help`. Recorded because the
    // launch screen must not present an experimental vendor surface as a settled one.
    vendorStability: 'experimental',
    gates: Object.freeze({
      ...APP_SERVER_GATES_BLOCKED,
      // (1) `account/read` answered `{"account":{"type":"chatgpt","planType":"pro"},...}`
      // with OPENAI_API_KEY neutralised by Orbit's own launch rule, and
      // `account/rateLimits/read` reported `limitId: "codex"`, `planType: "pro"`,
      // `credits.hasCredits: false`. Subscription, not API.
      billingSource: 'PASS',
      // (2) a user turn in, `item/agentMessage/delta` out, then the authoritative
      // `item/completed` agentMessage.
      assistantStream: 'PASS',
      // (3) `item/started`/`item/completed` for a `commandExecution` item carrying the
      // command, cwd, commandActions, output deltas and exit status.
      toolCall: 'PASS',
      // (4) `item/commandExecution/requestApproval` arrived as a JSON-RPC request with
      // `availableDecisions`; `{"decision":"accept"}` was answered and the command ran.
      permissionAsk: 'PASS',
      // (5) `turn/interrupt` settled the turn `interrupted`; closing stdin exited 0 and
      // `tasklist` reported the pid gone.
      stop: 'PASS',
      // (6) MEASURED YES, AND DEFEATED. `approval_policy = "never"` in Codex's own config
      // removes every ask when Orbit pins nothing (0 asks, command ran). Pinning
      // `approvalPolicy` at `thread/start` restores it (1 ask) and the response echoes
      // the policy that was actually resolved, so the pin is checkable rather than hoped
      // for. See PINNED_APPROVAL_POLICY in codex-app-server-channel.js.
      configAllowRuleBypass: 'BYPASSES_UNLESS_PINNED',
      // (7) three postures — read-only, workspace-write, danger-full-access — each echoed
      // back resolved by `thread/start`; `permissionProfile/list` names `:read-only`,
      // `:workspace`, `:danger-full-access`. The NAMED-PROFILE route
      // (`thread/start.permissions`) is refused without `experimentalApi`, which Orbit
      // does not request, so Project Access stays NOT_PROVED on this channel too.
      accessPosture: 'MEASURED_THREE_MODES_NO_NAMED_PROFILE',
    }),
    // The model list this mode answers with, from its own `model/list`. Recorded because
    // #7641 requires the mode's model list to be the mode's own answer rather than
    // Orbit's catalogue — which, measured, does NOT match: the catalogue omits
    // `gpt-6-astra` and `gpt-5.5` and the mode omits nothing the catalogue has.
    measuredModelIds: Object.freeze(['gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5']),
    samples: Object.freeze([
      'context/audits/appserver-samples/appserver-codex-lifecycle-2026-09-18.jsonl',
      'context/audits/appserver-samples/appserver-codex-tool-and-approval-2026-09-18.jsonl',
      'context/audits/appserver-samples/appserver-codex-interrupt-and-exit-2026-09-18.jsonl',
      'context/audits/appserver-samples/appserver-codex-allow-rule-pinned-2026-09-18.jsonl',
      'context/audits/appserver-samples/appserver-codex-allow-rule-unpinned-2026-09-18.jsonl',
      'context/audits/appserver-samples/appserver-codex-posture-2026-09-18.jsonl',
    ]),
    evidence: 'context/audits/audit-051-codex-app-server.md',
    // What the raw toggle shows. app-server and the TUI are siblings, not modes of one
    // process, so the toggle renders THIS session's transcript plainly rather than
    // attaching a second, separate process the person did not start — the same answer
    // the ACP record gives, for the same reason.
    rawToggle: 'app-server-transcript-rendered-plainly',
  }),
});

/**
 * The measured app-server record for a runner, or null.
 *
 * Null for every runner nobody has captured frames from. Checked in exactly one place —
 * `structuredModeSupportFor` — so a runner cannot acquire this surface by any route other
 * than having its samples committed.
 */
export function measuredAppServerChannelFor(runnerId) {
  return MEASURED_APP_SERVER_CHANNELS[normaliseRunnerId(runnerId)] || null;
}

// ════════════════════════════════════════════════════════════
// The print-mode interaction channel — MEASURED, AND REFUSED
// ════════════════════════════════════════════════════════════
//
// #7642 asked the same question of AGY that #7641 asked of Codex: is this runner's
// separate structured mode a session Orbit could offer beside the terminal? The mode is
// `agy --print --input-format stream-json --output-format stream-json`, the surface
// MEASURED_INTERACTION_CHANNELS.antigravity has named since audit-038.
//
// THE ANSWER IS NO, AND THIS RECORD EXISTS TO SAY SO IN VALUES RATHER THAN PROSE.
// The mode passed the gates that decide whether it is *technically* a session — it is a
// long-lived bidirectional process, it streams assistant text, it reports tool calls as
// events, and killing it ends the pid. It fails the one gate this program will not trade
// away: THERE IS NO PERMISSION ASK ORBIT CAN ANSWER. The CLI says so itself, verbatim,
// on stderr:
//
//   a tool required the "command" permission that headless mode cannot prompt for, so
//   it was auto-denied.
//
// and its input schema confirms it: `control_request` and `control_response` are
// RECOGNISED event names that hard-error "not supported yet" and exit 2. The two postures
// the mode actually has are deny-everything (`request-review`, measured) and
// approve-everything (`always-proceed`, measured under --dangerously-skip-permissions).
// Neither is a decision a person makes. A conversation surface built on this would be
// either inert or an unbrokered standing grant, which is the outcome permission-broker.js
// exists to prevent — so permission-broker.js is untouched and nothing was built.
//
// Full table and the verbatim frames: context/audits/audit-052-agy-stream-json.md.
//
// The invocation, as its own constant rather than a literal at a call site. It is
// recorded even though nothing launches it, because the next person to ask this question
// should re-measure THIS command rather than reconstruct it from the audit's prose.
// `--print=` carries an empty value deliberately: a bare `--print` swallows the next
// argument as its prompt ('--print took "--input-format" as its prompt'), which is a
// launch that fails in a way that looks like a bug in Orbit.
export const AGY_PRINT_MODE_ARGS = Object.freeze([
  '--input-format', 'stream-json',
  '--output-format', 'stream-json',
  '--print=',
]);

/**
 * The eight gates #7642 Part A required, at their refusing value.
 *
 * Gate 0 — session shape — is first because #7642 made it the stop condition: a
 * "conversation" that respawns the process per turn is not what this program means by a
 * session, and finding that would have ended the measurement before gate 2.
 *
 * Every axis of a new channel starts BLOCKED for the reason the per-runner sets give: an
 * axis whose value was never measured has exactly one honest value.
 */
export const PRINT_MODE_GATES_BLOCKED = Object.freeze({
  sessionShape: 'BLOCKED',
  billingSource: 'BLOCKED',
  assistantStream: 'BLOCKED',
  toolCall: 'BLOCKED',
  permissionAsk: 'BLOCKED',
  stop: 'BLOCKED',
  configAllowRuleBypass: 'BLOCKED',
  accessPosture: 'BLOCKED',
});

/**
 * Runners whose print/stream-json mode has been MEASURED against the real binary, with
 * the raw frames committed beside this record.
 *
 * AN ENTRY HERE GRANTS NOTHING. MEASURED_ACP_CHANNELS and MEASURED_APP_SERVER_CHANNELS
 * are capability records: an entry in either widens `structuredModeSupportFor`. This one
 * is deliberately the opposite shape — `conversationSurfaceAuthorised` is the field that
 * decides, it is `false` here, and `structuredModeSupportFor` reads this record ONLY to
 * return a better-informed refusal. A runner that measured clean would need that flag
 * flipped by the same kind of recorded product-owner decision the other two records
 * carry, not by an entry appearing.
 *
 * MEASURED 2026-09-18, prompt #7642, agy 1.2.7 on Windows 11.
 */
export const MEASURED_PRINT_MODE_CHANNELS = Object.freeze({
  antigravity: Object.freeze({
    args: AGY_PRINT_MODE_ARGS,
    label: 'AGY · print mode (stream-json)',
    measuredCliVersion: '1.2.7',
    measuredOn: '2026-09-18',
    // The decision this record exists to carry. Gates 0-3 and 5 passed; gate 4 did not,
    // and gate 4 is not tradeable.
    conversationSurfaceAuthorised: false,
    blockingGate: 'permissionAsk',
    gates: Object.freeze({
      ...PRINT_MODE_GATES_BLOCKED,
      // (0) LONG-LIVED, not one-shot. One process answered two turns under ONE
      // `conversation_id`, with `step_index` continuing 0,1 -> 2,3, `num_turns` going
      // 1 -> 2, and turn 2 recalling turn 1's content. The vendor's own --help agrees:
      // stream-json "reads one NDJSON message per line from stdin and runs a turn for
      // each". This is the gate that would have stopped the measurement, and it did not.
      sessionShape: 'LONG_LIVED_BIDIRECTIONAL',
      // (1) Measured BEFORE any model turn was sent. The CLI's own log recorded
      // `applyAuthResult: email=[redacted], authMethod=consumer, quotaProject=` — the
      // operator's personal Google login, no API key, no Vertex project — with
      // GEMINI_API_KEY and GOOGLE_API_KEY unset on the machine and OPENAI_API_KEY and
      // DEEPSEEK_API_KEY removed from the child by Orbit's own launch rule.
      billingSource: 'PASS',
      // (2) `step_update` frames with `step_type: "agent_response"` stream `text_delta`,
      // then a DONE frame carrying usage, then an authoritative `result`.
      assistantStream: 'PASS',
      // (3) `step_update` with `step_type: "tool"` carries `tool_name` and
      // `tool_info.parameters` on ACTIVE and the output or error on DONE/ERROR;
      // `result.denied_actions` names what was refused.
      toolCall: 'PASS',
      // (4) THE GATE THAT ENDED PART B. No ask is emitted at all: the tool is auto-denied
      // before anything reaches stdout. `control_request`/`control_response` are
      // recognised input events that answer "not supported yet" and exit 2.
      permissionAsk: 'FAIL_NO_ASK_EMITTED',
      // (5) Killing the process ends the pid (`tasklist` confirms), and no orphan
      // survives. But there is NO in-band interrupt: closing stdin mid-turn lets the turn
      // run to completion and then exits 0, and no `interrupt`/`cancel`/`stop` input
      // event exists. Stop is therefore "kill the conversation", not "end this turn".
      stop: 'PASS_BY_KILL_ONLY_NO_INBAND_INTERRUPT',
      // (6) The audit-045 question, and a worse answer than Codex gave. An allow rule in
      // AGY's own settings.json is PARSED (`permissions=&{Allow:[command(node)] ...}`)
      // and then has no effect: `ApplyProjectPermissionGrants ... cleared project
      // permissions` and the identical command was denied in both halves of the
      // controlled pair. The vendor states it directly elsewhere — "Settings allow-rules
      // do not apply; re-run with --dangerously-skip-permissions". So the config route
      // does not silently open the ask; there is no ask to open, and the only working
      // route is the blanket flag.
      configAllowRuleBypass: 'NO_ASK_EXISTS_ALLOW_RULES_INERT',
      // (7) The `init` event echoes `permission_mode`, and only ever as `request-review`
      // or `always-proceed`. `--sandbox` and `--mode plan` DO take effect but are visible
      // only in the CLI's private log file, never on the protocol, so Orbit could not
      // check a posture it asked for. Project Access stays NOT_PROVED.
      accessPosture: 'TWO_MODES_NEITHER_CHECKABLE_ON_THE_WIRE',
    }),
    // What the New chat sheet says instead of offering a conversation. Short, measured,
    // and about this runner rather than about Orbit.
    refusalNote: 'Measured and not offered: this agent’s structured mode cannot ask you for permission — it denies every tool, or approves every tool.',
    samples: Object.freeze([
      'context/audits/printmode-samples/printmode-agy-billing-no-turn-2026-09-18.jsonl',
      'context/audits/printmode-samples/printmode-agy-two-turns-one-process-2026-09-18.jsonl',
      'context/audits/printmode-samples/printmode-agy-tool-and-permission-2026-09-18.jsonl',
      'context/audits/printmode-samples/printmode-agy-input-events-2026-09-18.jsonl',
      'context/audits/printmode-samples/printmode-agy-allow-rule-unpinned-2026-09-18.jsonl',
      'context/audits/printmode-samples/printmode-agy-allow-rule-pinned-2026-09-18.jsonl',
      'context/audits/printmode-samples/printmode-agy-skip-permissions-2026-09-18.jsonl',
      'context/audits/printmode-samples/printmode-agy-stop-and-exit-2026-09-18.jsonl',
      'context/audits/printmode-samples/printmode-agy-stdin-close-mid-turn-2026-09-18.jsonl',
      'context/audits/printmode-samples/printmode-agy-posture-2026-09-18.jsonl',
    ]),
    evidence: 'context/audits/audit-052-agy-stream-json.md',
  }),
});

/**
 * The measured print-mode record for a runner, or null.
 *
 * Read in exactly one place — `structuredModeSupportFor` — and read there only to sharpen
 * a refusal. It can never widen one: the branch that consults it returns
 * `supported: false` unless `conversationSurfaceAuthorised` is true, which no entry
 * currently sets.
 */
export function measuredPrintModeChannelFor(runnerId) {
  return MEASURED_PRINT_MODE_CHANNELS[normaliseRunnerId(runnerId)] || null;
}

/**
 * Which surface the New chat sheet opens on for this runner, BEFORE the person chooses.
 *
 * This is a remembering/choosing distinction, not a capability one. Claude Code and the
 * ACP runners default to the conversation because that is the surface the product-owner
 * decision of 2026-09-05 made their default. Codex's app-server mode is offered, named,
 * and NOT preselected: the vendor calls it experimental, the terminal is the mode Codex
 * users already have, and #7641's second failure condition is presenting the one as the
 * other. The operator flips it and `last-used.js` then remembers THEIR choice.
 */
export function defaultChannelModeFor(runnerId) {
  const id = normaliseRunnerId(runnerId);
  if (measuredAppServerChannelFor(id) && !measuredAcpChannelFor(id) && id !== 'claude') return 'pty';
  return structuredModeSupportFor(id).supported ? 'structured' : 'pty';
}

/**
 * Runners whose auth-boundary and developer-parity axes are RECORDED AS PROVED.
 *
 * APPROVED AND APPLIED 2026-09-04 by Chris Rupp, in session, on the evidence in
 * context/audits/audit-040-{codex,grok,opencode}-auth-and-parity.md and the parity
 * reports beside them. This is the product-owner decision #7081 exists to bring; no
 * measuring agent may add to this set, and adding to it without a recorded approval line
 * is the failure that work was written to prevent.
 *
 * WHAT WAS PROVED, PER AXIS.
 *
 * DEVELOPER_PARITY_PASS — all nine non-waivable capabilities measured PASS for each of
 * these three. Four are properties of the CLI's terminal under Orbit's governed input
 * path: it renders a full-screen interface, it echoes text typed through the broker, it
 * accepts a governed multi-line bracketed paste without submitting it, and it honours a
 * redirected configuration home while leaving the operator's real store untouched. The
 * other four were measured with REAL MODEL TURNS on the operator's own account and
 * asserted on the filesystem, never on screen text: the agent ran a real `git` through a
 * shell, spawned a child whose stdout came back, bound a loopback socket and served a
 * request to it, wrote inside its workspace, and wrote outside it.
 *
 * AUTH_BOUNDARY_PROVED — and this one is a DECISION resting on a structural argument, not
 * on a measurement, which is why it was put to the product owner in exactly those terms.
 * All three properties in AUTH_BOUNDARY_PROTECTS hold:
 *
 *   B1. These runners reuse the operator's own credential store and never copy it
 *       (see RUNNER_CREDENTIAL_MODEL), so there is no second copy of a
 *       rotating token to race. Measured across every run of #7081: each vendor's real
 *       store was byte-identical afterwards.
 *   B2. Authentication content cannot reach capture, because capture is REFUSED for
 *       every shared-login runner — unconditionally, fail-closed, pinned by
 *       tests/agent-sessions-runner-auth-state-7081.test.mjs. Amendment 001 asked for
 *       capture to be gated on an observed authenticated state; a gate that never opens
 *       is strictly stronger than one that opens on a signal, and no such signal exists.
 *       Grok proved that directly: its credential file was byte-identical, to the
 *       millisecond, across signing in.
 *   B3. `recordedLaunchEnvironment()` measures which account the Session will use and the
 *       launch sheet renders that measurement rather than a fixed sentence.
 *
 * THE CONSEQUENCE IS EXPLICIT AND IS NOT A SIDE EFFECT: B2 holds because these Sessions
 * are NEVER RECORDED. That is already what `TRANSCRIPT: 'RAW_UNRECORDED_ONLY'` below
 * says, and it is the whole basis of the axis value. If anyone ever wants a recorded
 * Session for one of these runners, this value must come back to BLOCKED until a real
 * authenticated-state signal exists — the door being shut is the proof.
 *
 * AGY WAS ADDED SECOND, on the same approval and the same day, after the row that had
 * blocked it turned out to be measurable. It had been recorded UNSUPPORTED_UPSTREAM on
 * `normalCliConfiguration` because audit-038 disproved relocating its CREDENTIAL, which
 * lives in the OS keyring — and that finding was read across to its CONFIGURATION, which
 * does not live there. AGY's configuration is on disk at ~/.gemini, and redirecting HOME
 * and USERPROFILE moves it: 58 entries seeded into a fresh home while the operator's real
 * store stayed unchanged. The row was a measurement gap, not a definition problem, and
 * AGY earned it rather than being waived past it.
 *
 * NOT INCLUDED:
 *   - CodeWhale is no longer an Agent Sessions runner. The queue-side runner is retained
 *     separately because project configuration still references it.
 */
const PARITY_AND_AUTH_BOUNDARY_PROVED = Object.freeze(new Set(['codex', 'grok', 'opencode', 'antigravity']));

function unprovenRunnerAxes(runnerId) {
  const proved = PARITY_AND_AUTH_BOUNDARY_PROVED.has(String(runnerId || '').trim().toLowerCase());
  // APPROVED 2026-09-05 by Chris Rupp (#7150): a runner whose ACP mode has been
  // measured, with frames committed, gets the conversation surface and the composer
  // that surface needs. The raw terminal remains the toggle, never the default, and a
  // runner WITHOUT committed samples keeps `RAW_ONLY` — the value follows the evidence
  // rather than the decision, which is why it is computed here and not typed in.
  const acpMeasured = measuredAcpChannelFor(runnerId) != null;
  // #7641, same rule, second protocol: a runner whose app-server mode has been measured
  // with frames committed gets the conversation surface and the composer that surface
  // needs. The terminal remains available — and for this runner remains the DEFAULT, see
  // `defaultChannelModeFor` — which is why this widens the interaction axis without
  // touching anything that decides which surface opens first.
  const appServerMeasured = measuredAppServerChannelFor(runnerId) != null;
  return Object.freeze({
    [AXES.VENDOR_POLICY]: vendorPolicyFor(runnerId).value,
    [AXES.INTERACTION]: (acpMeasured || appServerMeasured) ? 'COMPOSER_AND_RAW' : 'RAW_ONLY',
    [AXES.PROJECT_ACCESS]: 'NOT_PROVED',
    [AXES.FULL_ACCESS]: 'FULL_ACCESS_ALLOWED',
    // BLOCKED unless this runner is in the approved set above. Amendment 001's
    // render/persist/export split was proved against Claude Code's flow; another CLI's
    // sign-in is a different flow, and the default stays the refusing value.
    [AXES.AUTH_BOUNDARY]: proved ? 'AUTH_BOUNDARY_PROVED' : 'BLOCKED',
    // BLOCKED until all nine non-waivable capabilities have been measured PASS against
    // this CLI. No fixture result may be inferred from another runner's.
    [AXES.DEVELOPER_PARITY]: proved ? 'DEVELOPER_PARITY_PASS' : 'BLOCKED',
    // Load-bearing for the auth-boundary value above, not merely a default: B2 holds
    // because these Sessions are never recorded. UNCHANGED by the ACP decision above,
    // and deliberately so: a conversation surface is a rendering, while recording is a
    // separate axis that has been proved for exactly one runner. Reading "we can render
    // it" as "we may keep it" would reopen B2 by accident.
    [AXES.TRANSCRIPT]: 'RAW_UNRECORDED_ONLY',
    [AXES.SAVE_AS]: 'SAVE_AS_APPROVED',
    [AXES.PIPELINE_CANDIDATE_UI]: 'BLOCKED',
    [AXES.AGENT_CANDIDATE_TOOL]: 'NO_AGENT_TOOL',
  });
}

export const RECORDED_SETS = Object.freeze({
  claude: Object.freeze({
    runnerId: 'claude',
    label: 'Claude Code',
    vendor: 'Anthropic',
    tuple: RECORDED_TUPLE,
    axes: RECORDED_AXES,
    configIsolation: CONFIG_ISOLATION.claude,
  }),
  codex: Object.freeze({
    runnerId: 'codex', label: 'Codex CLI', vendor: 'OpenAI',
    tuple: Object.freeze({ ...RECORDED_TUPLE, vendor: 'OpenAI', cli: 'Codex CLI (official binary, unmodified)' }),
    axes: unprovenRunnerAxes('codex'),
    configIsolation: CONFIG_ISOLATION.codex,
  }),
  antigravity: Object.freeze({
    runnerId: 'antigravity', label: 'AGY', vendor: 'Google',
    tuple: Object.freeze({ ...RECORDED_TUPLE, vendor: 'Google', cli: 'AGY / Antigravity (official binary, unmodified)' }),
    axes: unprovenRunnerAxes('antigravity'),
    configIsolation: CONFIG_ISOLATION.antigravity,
  }),
  grok: Object.freeze({
    runnerId: 'grok', label: 'Grok CLI', vendor: 'xAI',
    tuple: Object.freeze({ ...RECORDED_TUPLE, vendor: 'xAI', cli: 'Grok CLI (official binary, unmodified)' }),
    axes: unprovenRunnerAxes('grok'),
    configIsolation: CONFIG_ISOLATION.grok,
  }),
  opencode: Object.freeze({
    runnerId: 'opencode', label: 'OpenCode', vendor: 'multiple (user-configured provider)',
    tuple: Object.freeze({ ...RECORDED_TUPLE, vendor: 'user-configured', cli: 'OpenCode (official binary, unmodified)' }),
    axes: unprovenRunnerAxes('opencode'),
    configIsolation: CONFIG_ISOLATION.opencode,
  }),
});

/**
 * The recorded set for one runner, or null when nothing is recorded for it.
 *
 * Returns null rather than a permissive default on purpose: an unknown runner must
 * refuse, and a caller that forgets to handle null gets a crash instead of a launch.
 */
export function recordedSetFor(runnerId) {
  return RECORDED_SETS[normaliseRunnerId(runnerId)] || null;
}

/** Whether Orbit's recorded transcript axis permits capture for this runner. */
export function recordingSupportFor(runnerId) {
  const set = recordedSetFor(runnerId);
  return Object.freeze({
    supported: set?.axes?.[AXES.TRANSCRIPT] === 'LOCAL_TRANSCRIPT_APPROVED',
    label: set?.label || String(runnerId || 'this agent'),
    reason: set ? null : 'unknown-runner',
  });
}

/** Every runner the standing policy covers, with what each still needs. */
export function runnerReadiness() {
  return Object.values(RECORDED_SETS).map((set) => {
    const needs = [];
    // APPROVED AND APPLIED 2026-09-03 by Chris Rupp (#7059, proposal P1 of
    // context/audits/audit-039-agent-sessions-conditional-auth.md). This read
    // `if (!set.configIsolation.verified) needs.push('verified-config-isolation')`.
    //
    // What the auth boundary protects is that a Session cannot damage the user's existing
    // login (B1) and states truthfully which account it uses (B3) - see
    // AUTH_BOUNDARY_PROTECTS - not that a directory override relocates a credential. A
    // runner with no isolation mechanism satisfies B1 by reusing the store the terminal
    // already uses, which is what AGY has done as a queue runner for months. Refusing it
    // for failing an isolation test it does not need was describing the rule, not the risk.
    //
    // What remains genuinely required is that Orbit KNOW where the credential lives: an
    // agent with no recorded credential model gets neither a safe plan nor an honest
    // sentence about whose account it uses.
    if (!runnerCredentialModel(set.runnerId)) needs.push('recorded-credential-model');
    if (set.axes[AXES.AUTH_BOUNDARY] !== 'AUTH_BOUNDARY_PROVED') needs.push('auth-boundary-proof');
    if (set.axes[AXES.DEVELOPER_PARITY] !== 'DEVELOPER_PARITY_PASS') needs.push('developer-parity-fixtures');
    return Object.freeze({
      runnerId: set.runnerId,
      label: set.label,
      vendor: set.vendor,
      vendorPolicy: set.axes[AXES.VENDOR_POLICY],
      needs: Object.freeze(needs),
      launchable: needs.length === 0,
    });
  });
}

const RUNNER_READINESS_NEED_COPY = Object.freeze({
  'recorded-credential-model': 'Orbit cannot yet give this agent its own sign-in, separate from your terminal',
  'auth-boundary-proof': 'its sign-in flow has not been checked against Orbit’s safety rules',
  'developer-parity-fixtures': 'it has not been measured against Orbit’s terminal tests',
});

/** The one plain-English refusal sentence shared by the setup sheet and launch route. */
export function runnerReadinessMessage(entry) {
  const readiness = typeof entry === 'string'
    ? runnerReadiness().find((candidate) => candidate.runnerId === normaliseRunnerId(entry))
    : entry;
  if (!readiness || readiness.launchable) return null;
  const reasons = (readiness.needs || []).map((need) => RUNNER_READINESS_NEED_COPY[need]
    || 'Orbit has not finished the checks required to start this agent safely');
  return reasons.length
    ? `${readiness.label} is not available yet: ${reasons.join('; ')}.`
    : `${readiness.label} is not available yet.`;
}

export const RECORDED_ACCEPTED_RISKS = Object.freeze([
  Object.freeze({
    id: 'standing-embedding-policy',
    exposure: 'Orbit hosts any coding-agent CLI that meets the standing policy conditions, including CLIs and model providers nobody has evaluated individually — OpenCode can be pointed at any provider a user configures. No vendor has confirmed this hosting pattern in writing, and none has been asked.',
    compensating: 'The policy is conditional, not blanket: official unmodified binary, ordinary interactive mode, real human keystrokes through the input broker, the user\'s own credentials, and no client-identity spoofing. Invariant I1 enforces these structurally, so a CLI that cannot meet them cannot launch. Cost and enforcement land on the user\'s own account, never on a shared Orbit identity.',
    disclosure: 'Launch screen must name the vendor whose CLI is about to run, state that it signs in with the user\'s own account for that vendor, and state that the vendor has not confirmed this hosting pattern in writing.',
    reopensWhen: 'Any user reports a suspension or rate-limit action attributed to Orbit for ANY vendor, or any vendor publishes or answers on the point. A finding against one vendor reopens the policy, not just that vendor.',
    owner: 'Chris Rupp',
    recordedIn: 'context/audits/audit-014-agent-sessions-standing-vendor-policy.md',
  }),
  Object.freeze({
    id: 'remote-control-worker-contention',
    exposure: 'Observed 2026-08-31: launching a second Claude CLI on the same account displaced the user\'s own Claude Code session from the vendor\'s Remote Control feature, which permits one active worker per session (close code 4090). The isolated configuration directory does NOT prevent this — the contention is server-side and per-account, not per-config-directory — so an Agent Session can disconnect a session the user is actively using elsewhere.',
    compensating: 'The effect is transient and recoverable by reconnecting; no work is lost and no state is corrupted. It is a property of a vendor feature the user opted into, not of Orbit\'s input path.',
    disclosure: 'Launch screen must warn that starting a Session may disconnect other sessions of the same agent that use vendor-side remote features.',
    reopensWhen: 'Any vendor extends single-worker semantics to something whose interruption loses work, or a user reports lost work from this contention.',
    owner: 'Chris Rupp',
    recordedIn: 'context/audits/audit-014-agent-sessions-standing-vendor-policy.md',
  }),
  Object.freeze({
    id: 'vendor-embedding-unconfirmed',
    exposure: 'No Anthropic source affirmatively permits a redistributed third-party product to embed the official CLI. If their undocumented client-identity detection ever false-positives on this launch pattern, the consequence lands on each end user\'s own Claude subscription, not on Sivants.',
    compensating: 'Invariant I1 requires the official binary, unmodified, in ordinary interactive mode, driven by real human keystrokes — no imitated vendor API, no spoofed client identity, no injected hidden turns. This keeps Orbit on the far side of the only enforcement action found.',
    disclosure: 'Launch screen must state that the Session signs in with the user\'s own Claude account and that Anthropic has not confirmed this hosting pattern in writing.',
    reopensWhen: 'Any user reports a suspension or rate-limit action attributed to Orbit, or Anthropic publishes or answers on the point.',
    owner: 'Chris Rupp',
    recordedIn: 'context/audits/audit-012-agent-sessions-recorded-decisions.md',
  }),
  Object.freeze({
    id: 'auth-prompt-rendered-in-product',
    exposure: 'Authentication prompts, URLs and codes render inside Orbit rather than in a separate OS terminal, so they pass through Orbit\'s renderer on the user\'s own screen.',
    compensating: 'Capture is gated on an observed authenticated state, so an authentication flow is by definition never recorded; raw input never persists from the input path; and no authentication content may reach any log, diagnostic, telemetry, search index or export surface under any circumstance.',
    disclosure: 'Session chrome shows whether the Session is recording.',
    reopensWhen: 'A vendor flow requires pasting a long-lived token into the terminal, or an auth value is ever found in a persisted store.',
    owner: 'Chris Rupp',
    recordedIn: 'context/audits/audit-012-agent-sessions-recorded-decisions.md',
  }),
]);

/**
 * The launch-screen lines that RECORDED_ACCEPTED_RISKS above require
 * (`standing-embedding-policy`, `vendor-embedding-unconfirmed`,
 * `remote-control-worker-contention`). The launch sheet already names the vendor and
 * says "signed in as you"; these carry the rest. Appended AFTER the Full Access lines so
 * the Full Access chip's fixed lead indices still point at the same statements. (#8056)
 */
export const LAUNCH_VENDOR_POLICY_DISCLOSURES = Object.freeze([
  'The Session signs in with your own account for the agent\'s vendor. That vendor (Anthropic, for Claude Code) has not confirmed in writing that running its official CLI inside Orbit is permitted.',
  'Starting a Session may disconnect other sessions of the same agent that use the vendor\'s remote features, such as Claude Code Remote Control.',
]);

/**
 * What the auth-boundary axis actually protects. (#7059, audit-039.)
 *
 * READ THIS BEFORE READING `AXES.AUTH_BOUNDARY` ANYWHERE ELSE. Until #7059 the axis had
 * quietly come to mean one thing — "we proved this runner's configuration directory
 * isolates its credential" — and `runnerReadiness()` refused the supported runners partly on that
 * basis. That reading is wrong, and two facts settle that it is wrong rather than merely
 * strict:
 *
 *   - AGY cannot satisfy it at all. audit-038-antigravity proved its credential is in the
 *     OS keyring and survives HOME/USERPROFILE/APPDATA/LOCALAPPDATA redirection. Yet AGY
 *     is a SHIPPED Orbit runner (coding-runner-registry.js, antigravity-heartbeat.js,
 *     agy-subscription-ingest.js) that has been executing queued prompts on the operator's
 *     real login for months. A rule that blocks a runner Orbit already ships is describing
 *     the rule, not the risk.
 *   - Concurrency was never the problem. A queued `codex exec` run and the Codex desktop
 *     app ran simultaneously on one account with no contention. Isolation exists to avoid
 *     a rotating refresh-token race, not to keep one CLI per account.
 *
 * The properties that DO matter, none of which a shared login weakens:
 *
 *   B1. A Session must never damage, rotate away, or log out the user's existing terminal
 *       login. Isolation is ONE way to get this. Reusing the user's own credential store
 *       gets it too — that store is what the terminal was going to use anyway. The single
 *       real hazard is a COPY of a rotating credential, which `src/agent-config-isolation.js`
 *       never makes (#7936).
 *   B2. Authentication content must never reach capture, logs, diagnostics, telemetry,
 *       search or export. Enforced by `auth-boundary.js`, unaffected by which store the
 *       Session reads.
 *   B3. The user must be told truthfully which account a Session is about to use, and
 *       whether a sign-in is expected. `recordedLaunchEnvironment` now returns that as a
 *       measurement instead of a fixed sentence.
 *
 * NO AXIS VALUE WAS CHANGED IN #7059, and none may be changed by a measuring agent. The
 * per-runner values this redefinition implies are written out with their exact diffs in
 * context/audits/audit-039-agent-sessions-conditional-auth.md for the product owner to
 * accept in writing.
 */
export const AUTH_BOUNDARY_PROTECTS = Object.freeze([
  Object.freeze({
    id: 'B1-terminal-login-undamaged',
    property: 'A Session never damages, rotates away, or logs out the login the user already has on this computer.',
    mechanism: 'src/agent-config-isolation.js — never copy a credential; an isolated configuration holds its own login, otherwise the existing store is reused.',
  }),
  Object.freeze({
    id: 'B2-no-authentication-content-persisted',
    property: 'Authentication content never reaches capture, logs, diagnostics, telemetry, search or export.',
    mechanism: 'src/agent-sessions/auth-boundary.js — capture is gated on an observed authenticated state, and credential files are read as stat metadata only.',
  }),
  Object.freeze({
    id: 'B3-account-stated-truthfully',
    property: 'The user is told which account the Session will use, whether it is reusing an existing login or creating its own, and whether a sign-in is expected.',
    mechanism: 'recordedLaunchEnvironment() returns the measured decision, and the launch sheet renders it rather than a fixed sentence.',
  }),
]);

/**
 * The launch environment for the approved tuple.
 *
 * WAS: "Isolated CLI configuration is a REQUIREMENT of amendment 001, not a preference."
 * That sentence read amendment 001 as mandating the mechanism when what it protects is the
 * property (B1 above). The refresh-token race it names is real, and the rule that avoids
 * it is "never hold two copies of one rotating credential" — which reusing the user's own
 * store satisfies trivially, and which an unconditional copy would violate.
 *
 * The decision now runs per runner in `src/agent-config-isolation.js`, the same function
 * the queue runner calls, so the two cannot drift.
 */
export const AGENT_SESSION_CONFIG_DIR_NAME = 'agent-sessions-config';

/**
 * Environment variables a Session must NOT inherit, and why each one matters.
 *
 * FOUND 2026-09-01, and it is a real hole rather than a tidy-up. Amendment 001 isolates
 * the configuration DIRECTORY; it says nothing about the ENVIRONMENT, and
 * `recordedLaunchEnvironment` passed the operator's entire environment through with only
 * `CLAUDE_CONFIG_DIR` added. The operator's machine turned out to have
 * `ANTHROPIC_BASE_URL` set, which is exactly the case that proves the point.
 *
 * WHY THIS IS NOT COSMETIC. Every Agent Session surface carries the line "Runs on your
 * own Claude subscription and counts against your plan limits." That is a claim about who
 * pays, and any of the variables below falsifies it silently:
 *
 *   - an API key or auth token makes the CLI bill against the key rather than the plan.
 *     audit-017's entire subscription finding rests on `apiKeySource: "none"`, which an
 *     inherited key would change without anything in Orbit noticing.
 *   - a base URL points the agent at a different endpoint altogether, so neither the
 *     billing claim nor the vendor-policy posture describes what is actually happening.
 *   - the cloud-provider switches route the whole session to Bedrock or Vertex, which is
 *     someone else's bill entirely.
 *
 * NEUTRALISED, NOT REFUSED. Stripping is the proportionate answer: the Session gets the
 * clean environment the product describes, and the caller is told what was removed so it
 * can be disclosed rather than done behind the operator's back. An operator who genuinely
 * wants a proxy or Bedrock is not served by a Session that silently claims to be on their
 * subscription while using neither.
 *
 * EXTENDED 2026-09-03 (#7059, audit-039 §5) FROM SEVEN ANTHROPIC NAMES TO EVERY SUPPORTED
 * RUNNER'S. The original list was Claude-shaped because the feature was, and audit-038
 * measured the hole: `DEEPSEEK_API_KEY` is set on the operator's machine and reached BOTH
 * an isolated OpenCode, which listed it as a live
 * credential. Isolating a configuration directory has no opinion about the environment.
 *
 * That hole gets worse, not better, under a conditional-isolation policy, and for OpenCode
 * it is not only a billing question: an inherited provider key decides WHICH VENDOR the
 * Session talks to. The standing vendor policy requires the launch screen to name that
 * vendor, so a key that silently redirects it makes the disclosure false rather than
 * merely incomplete.
 *
 * SCOPE, deliberately narrow. Only names that change WHO PAYS or WHERE REQUESTS GO. Not
 * every variable with a vendor's name in it: over-stripping breaks ordinary tooling the
 * agent legitimately needs, which is its own kind of silent failure. Provider env-var
 * names were read from the providers' own auth status output, which prints the exact
 * variable each provider resolves, rather than guessed.
 */
export const NEUTRALISED_SESSION_ENV = Object.freeze({
  // ── Anthropic / Claude Code ──
  ANTHROPIC_API_KEY: 'would bill against an API key instead of the plan',
  ANTHROPIC_AUTH_TOKEN: 'would authenticate as something other than the Session login',
  ANTHROPIC_BASE_URL: 'would point the agent at a different endpoint',
  ANTHROPIC_API_URL: 'would point the agent at a different endpoint',
  CLAUDE_CODE_USE_BEDROCK: 'would route the session to AWS Bedrock billing',
  CLAUDE_CODE_USE_VERTEX: 'would route the session to Google Vertex billing',
  AWS_BEARER_TOKEN_BEDROCK: 'would authenticate a Bedrock route',
  CLAUDE_CODE_OAUTH_TOKEN: 'would authenticate as an account other than the one this Session names',
  // ── OpenAI / Codex ──
  OPENAI_API_KEY: 'would bill an OpenAI key instead of the plan',
  OPENAI_BASE_URL: 'would point the agent at a different endpoint',
  OPENAI_API_BASE: 'would point the agent at a different endpoint',
  OPENAI_CODEX_ACCESS_TOKEN: 'would authenticate as an account other than the one this Session names',
  CODEX_ACCESS_TOKEN: 'would authenticate as an account other than the one this Session names',
  // ── xAI / Grok ──
  XAI_API_KEY: 'would bill an xAI key instead of the plan',
  XAI_BASE_URL: 'would point the agent at a different endpoint',
  GROK_API_KEY: 'would bill an xAI key instead of the plan',
  // ── DeepSeek ── measured present on the probe machine
  DEEPSEEK_API_KEY: 'would bill a DeepSeek key instead of the plan',
  DEEPSEEK_BASE_URL: 'would point the agent at a different endpoint',
  // ── Google / AGY ──
  GEMINI_API_KEY: 'would bill a Google API key instead of the subscription the Session names',
  GOOGLE_API_KEY: 'would bill a Google API key instead of the subscription the Session names',
  GOOGLE_GENAI_USE_VERTEXAI: 'would route the session to Google Vertex billing',
  // ── OpenRouter, and the multi-vendor case ──
  // For OpenCode this is not only a billing switch: it decides which vendor the Session
  // talks to, and the launch screen has already named one.
  OPENROUTER_API_KEY: 'would bill an OpenRouter key and could send the Session to a vendor other than the one named at launch',
  OPENROUTER_BASE_URL: 'would point the agent at a different endpoint',
});

/**
 * The launch environment for one Session, decided per runner.
 *
 * WAS Claude-only: it hardcoded `CLAUDE_CONFIG_DIR` and one disclosure sentence, and it
 * warned every user on every launch that they "may need to sign in once inside the
 * Session" whether or not that was true. Both halves of that are now measured.
 *
 * The isolate-or-share decision is NOT made here. It is made by `resolveConfigIsolation`
 * in `src/agent-config-isolation.js`, which is the same function `getSpawnEnv` in
 * src/server.js calls, so the queue runner and Agent Sessions cannot drift apart on a rule
 * that took a production incident to get right.
 *
 * The return shape is a superset of what it was. `configDir`, `env`, `neutralised`,
 * `disclosure` (a string) and `disclosureLines` all keep their meanings for existing
 * callers; `configDir` is null when the Session is sharing, because there is no isolated
 * directory to name and returning a path nobody uses is how a surface ends up describing
 * an isolation it does not have.
 */
export function recordedLaunchEnvironment({
  orbitDir,
  baseEnv = {},
  runnerId = 'claude',
  homeDir,
  now,
  platform,
} = {}) {
  const dir = String(orbitDir || '');
  if (!dir) throw new Error('orbit-dir-required');
  const isolatedDir = `${dir.replace(/[\\/]+$/, '')}/${AGENT_SESSION_CONFIG_DIR_NAME}`;

  const decision = resolveConfigIsolation({
    runnerId,
    env: baseEnv,
    ...(platform === undefined ? {} : { platform }),
    ...(homeDir === undefined ? {} : { homeDir }),
    ...(now === undefined ? {} : { now }),
  });

  const env = { ...baseEnv };
  applyConfigIsolationEnv(env, decision, isolatedDir);

  const neutralised = [];
  for (const name of Object.keys(NEUTRALISED_SESSION_ENV)) {
    // Only report what was actually there. A list naming variables the operator never
    // set would be noise, and a disclosure nobody believes is worse than none.
    if (env[name] === undefined || env[name] === '') continue;
    delete env[name];
    neutralised.push(name);
  }

  const model = runnerCredentialModel(decision.runnerId);
  const vendorLabel = model?.label || decision.label;

  // Does a credential SURVIVE the cleaning? The plan above answers where this CLI keeps
  // its credential; this answers whether the Session will have one. On the probe machine
  // those can disagree for a runner, and the disclosure must not take the model's word
  // for it while stripping the only key that login
  // consisted of. See `credentialAvailability` for the full account.
  const credential = credentialAvailability({ decision, envBefore: baseEnv, envAfter: env });
  const expectSignIn = decision.expectSignIn || !credential.hasCredential;

  // The launch copy has to match the case the Session is actually in. A Session that
  // silently reuses the user's login while the screen says it is isolated is the same
  // class of defect as one that promises isolation and warns of a sign-in that will
  // never come — and so is one that removes the user's only credential and then says no
  // sign-in is needed.
  let headline;
  if (decision.runnerId === 'claude' && decision.forced) {
    headline = 'This Session uses an isolated configuration for debugging. Disable the debug override to use your terminal login.';
  } else if (decision.runnerId === 'claude' && !credential.hasCredential) {
    headline = 'Open a normal terminal, run claude, then /login. This Session uses the same Claude Code login as your terminal.';
  } else if (!credential.hasCredential && credential.neutralisedCredentialVars.length) {
    headline = `You will need to sign in inside this Session. ${vendorLabel} has no login of its own on this computer — the only credential it would have used came from ${credential.neutralisedCredentialVars.join(', ')} in your shell, and Orbit removed that so this Session cannot bill a key or reach a vendor this screen did not name.`;
  } else if (!credential.hasCredential) {
    headline = `You will need to sign in inside this Session. Orbit found no ${vendorLabel} login on this computer for it to reuse.`;
  } else if (!decision.isolate) {
    headline = `This Session reuses the ${vendorLabel} login already on this computer — the same one your terminal uses. No separate sign-in is needed, and Orbit will not copy, refresh or change that login.`;
  } else {
    // Isolated. Orbit never starts it from a copy of the terminal login (#7936).
    headline = 'This Session uses its own agent configuration, separate from your terminal login. You may need to sign in once inside the Session.';
  }

  const disclosure = [headline];
  if (neutralised.length) {
    disclosure.push(`Orbit removed ${neutralised.join(', ')} from this Session's environment so it runs on your plan rather than on a key or endpoint from your shell.`);
  }

  return {
    // Null when sharing: there is no isolated directory, and naming one would be a claim.
    configDir: decision.isolate ? isolatedDir : null,
    // The directory the child process will ACTUALLY read, isolated or not. The capture
    // admission gate and the conversation capture both need this rather than `configDir`:
    // pointing them at an isolated directory a shared Session was never given would make
    // every shared Session look unauthenticated and silently refuse to record.
    effectiveConfigDir: decision.isolate ? isolatedDir : decision.sharedConfigDir,
    isolatedConfigDir: isolatedDir,
    isolated: decision.isolate,
    // Reusing a login the Session will not actually have is not reuse. When the only
    // credential was neutralised, this is false and `expectSignIn` is true, so no surface
    // above can render "no separate sign-in needed" off a stale flag.
    reusesExistingLogin: decision.reusesExistingLogin && credential.hasCredential,
    expectSignIn,
    credential,
    authPlan: decision,
    env: Object.freeze(env),
    neutralised: Object.freeze(neutralised),
    // A string, so every existing caller keeps the shape it had; the array form is
    // available as `disclosureLines` for callers that want the removal notice too.
    disclosure: disclosure[0],
    disclosureLines: Object.freeze(disclosure),
  };
}

/**
 * The structured-mode invocation, MEASURED rather than chosen.
 *
 * Every flag here was read off the shipping desktop application's own process table
 * and then run against the machine's CLI 2.1.226 by
 * `scripts/agent-sessions-stream-mode-spike.mjs`. Audit-017 records the run.
 *
 * The absence of `--print` is the load-bearing part. The CLI's own `--help` claims
 * `--input-format` "only works with --print", and an earlier spec draft treated the
 * whole structured approach as blocked on the strength of that sentence. It is stale:
 * bidirectional stream-json runs in interactive mode, on the subscription
 * (`apiKeySource: "none"`, a `five_hour` window), with permission asks arriving as
 * `control_request` and answers landing. Do not add `--print` to "make it work" — that
 * would silently move the Session onto a headless path with different billing and
 * terms-of-service exposure, which is the exact outcome the measurement ruled out.
 *
 * This function records a measurement. It is not an axis value and grants nothing.
 */
export const STRUCTURED_MODE_ARGS = Object.freeze([
  '--output-format', 'stream-json',
  '--input-format', 'stream-json',
  '--include-partial-messages',
  '--verbose',
  '--permission-prompt-tool', 'stdio',
]);

/**
 * #8595 — Full Access on Claude Code does not ask before tool calls.
 *
 * `--permission-prompt-tool stdio` alone leaves the CLI in its default mode, where only
 * the operator's ~/.claude/settings.json allow list pre-approves anything, so a Full
 * Access Session stopped for PowerShell and ToolSearch. This is the same posture the
 * desktop app and queued runs use (src/spawn/spawn-claude-code.js). PreToolUse hooks
 * (the operator's dcg guard) still run under it; they are launch-independent. Project
 * Access and every other runner keep the ask-first behaviour. A launch argument only:
 * nothing is written to a file the operator owns.
 */
export function structuredPermissionArgsFor(runnerId, profileKind) {
  const id = String(runnerId || '').trim().toLowerCase();
  if (id !== 'claude' && id !== 'claude-code') return Object.freeze([]);
  if (profileKind !== 'full_access') return Object.freeze([]);
  return Object.freeze(['--permission-mode', 'bypassPermissions']);
}

/**
 * What each runner's interaction channel actually is — MEASURED 2026-09-03, not assumed.
 *
 * The old record said the other four were "unmeasured", which was true and is no longer.
 * Each CLI's own `--help` and subcommand surface was read on the machine, and the answer
 * is the same shape for all four and DIFFERENT from Claude Code's:
 *
 *   every one of them has a structured protocol, and not one of them offers it in
 *   ordinary interactive mode.
 *
 * That distinction is the whole finding. Claude Code takes bidirectional stream-json in
 * its interactive session (audit-017), so a conversation surface is a rendering choice.
 * For these five the structured surface is a SEPARATE MODE — a one-shot exec, or a
 * long-running server — and invariant I1 requires ordinary interactive mode driven by
 * real human keystrokes. Reaching for `codex app-server` or `opencode acp` to get a
 * conversation renderer would not be a rendering choice; it would be launching a
 * different product under the same name and outside the posture the vendor axis records.
 *
 * So the Session surface for all four is the terminal (RAW_ONLY), and the reason the
 * modal shows now names the measurement rather than an absence of one.
 */
export const MEASURED_INTERACTION_CHANNELS = Object.freeze({
  codex: Object.freeze({
    // `codex exec --json` prints events as JSONL and exits; stdin is the prompt for that
    // one turn, not a channel. `codex app-server` is an experimental stdio service with a
    // generated JSON schema — bidirectional, but not the interactive CLI.
    structuredSurfaces: Object.freeze(['exec --json (one-shot JSONL, output only)', 'app-server (experimental stdio service)']),
    bidirectionalInInteractiveMode: false,
    reason: 'structured-surfaces-exist-but-none-in-ordinary-interactive-mode',
    evidence: 'context/audits/audit-038-codex-agent-session-proofs.md',
  }),
  grok: Object.freeze({
    // Headless `-p` only: `--output-format streaming-json` emits one ACP session update
    // per line and exits. The TUI itself offers no structured channel.
    structuredSurfaces: Object.freeze(['-p --output-format streaming-json (single turn, output only)', '-p --output-format streaming-messages-json']),
    bidirectionalInInteractiveMode: false,
    reason: 'structured-surfaces-exist-but-none-in-ordinary-interactive-mode',
    evidence: 'context/audits/audit-038-grok-agent-session-proofs.md',
  }),
  opencode: Object.freeze({
    // `opencode acp` is a real bidirectional Agent Client Protocol server, and it is a
    // sibling of the TUI rather than a mode of it: choosing it means not running the
    // interactive CLI at all.
    structuredSurfaces: Object.freeze(['acp (Agent Client Protocol server, separate from the TUI)', 'serve (headless HTTP server)']),
    bidirectionalInInteractiveMode: false,
    reason: 'structured-surfaces-exist-but-none-in-ordinary-interactive-mode',
    evidence: 'context/audits/audit-038-opencode-agent-session-proofs.md',
  }),
  antigravity: Object.freeze({
    // `--input-format stream-json` reads NDJSON from stdin and `--output-format
    // stream-json` writes it — the closest of the five to Claude Code's shape — but the
    // CLI's own help binds both to PRINT mode, which is the non-interactive path.
    structuredSurfaces: Object.freeze(['--print --input-format stream-json --output-format stream-json (print mode only)']),
    bidirectionalInInteractiveMode: false,
    reason: 'structured-surfaces-exist-but-none-in-ordinary-interactive-mode',
    evidence: 'context/audits/audit-038-antigravity-agent-session-proofs.md',
  }),
});

/**
 * Which runners have a measured structured-mode invocation.
 *
 * Only Claude Code does. The other four now carry a MEASURED reason for not having one
 * (see MEASURED_INTERACTION_CHANNELS) rather than the old blanket "unmeasured", so the
 * modal can say why the Session is a terminal instead of implying nobody looked. They
 * still get null args rather than an optimistic reuse of Claude's flags, which would
 * produce a Session that fails in a way that looks like a bug in Orbit.
 *
 * A runner nobody has measured at all keeps the honest 'unmeasured' answer.
 */
export function structuredModeSupportFor(runnerId) {
  const id = String(runnerId || '').trim().toLowerCase();
  if (id === 'claude' || id === 'claude-code') {
    return Object.freeze({
      supported: true,
      // Which decoder the runtime must attach. Claude Code's channel is Anthropic's
      // stream-json; an ACP runner's is `acp-channel.js`. A caller that branched on the
      // runner id instead would be re-deciding a measured fact.
      transport: 'stream-json',
      args: STRUCTURED_MODE_ARGS,
      measuredCliVersion: '2.1.226',
      evidence: 'context/audits/audit-017-agent-sessions-structured-stream-spike.md',
    });
  }
  const acp = measuredAcpChannelFor(id);
  if (acp) {
    return Object.freeze({
      supported: true,
      transport: 'acp',
      // The subcommand that puts this runner in ACP mode. It goes AFTER whatever the
      // executable resolution produced — a shim resolves to an interpreter plus an entry
      // path, and dropping those would fail to launch at all — and the model flags are
      // removed on the way, because `--model` is not a flag of this subcommand. The
      // requested model is still recorded and still compared with what the agent
      // declares, so a mismatch is stated rather than silently dropped.
      args: acp.args,
      excludesModelArgs: true,
      measuredCliVersion: acp.measuredCliVersion,
      measuredOn: acp.measuredOn,
      protocolVersion: acp.protocolVersion,
      samples: acp.samples,
      rawToggle: acp.rawToggle,
      evidence: acp.evidence,
    });
  }
  const appServer = measuredAppServerChannelFor(id);
  if (appServer) {
    return Object.freeze({
      supported: true,
      transport: 'codex-app-server',
      // The subcommand that puts this runner in app-server mode. Like ACP's, it goes
      // AFTER whatever the executable resolution produced, and the model flags come off
      // on the way: `--model` is not a flag of this subcommand — the model is a
      // `thread/start` parameter, which the channel passes through instead.
      args: appServer.args,
      excludesModelArgs: true,
      label: appServer.label,
      vendorStability: appServer.vendorStability,
      measuredCliVersion: appServer.measuredCliVersion,
      measuredOn: appServer.measuredOn,
      gates: appServer.gates,
      measuredModelIds: appServer.measuredModelIds,
      samples: appServer.samples,
      rawToggle: appServer.rawToggle,
      evidence: appServer.evidence,
      // The terminal remains this runner's ordinary interactive mode, and the finding
      // that said so is not overturned — it is carried here so a surface reading this
      // record cannot claim the conversation IS the CLI.
      separateFromInteractiveCli: true,
      interactiveModeFinding: MEASURED_INTERACTION_CHANNELS[id]?.reason ?? null,
    });
  }
  const measured = MEASURED_INTERACTION_CHANNELS[id];
  // #7642. A runner whose SEPARATE structured mode has been measured and refused gets a
  // refusal that names what was measured, ahead of the 2026-09-03 blanket one. The branch
  // is fail-closed by construction: `conversationSurfaceAuthorised` is what would widen
  // it, no entry sets it, and it still returns no transport and no args either way —
  // so this cannot become a launch route by an entry being added.
  const printMode = measuredPrintModeChannelFor(id);
  if (printMode && printMode.conversationSurfaceAuthorised !== true) {
    return Object.freeze({
      supported: false,
      transport: null,
      args: null,
      reason: 'print-mode-measured-no-brokerable-permission-ask',
      measuredOn: printMode.measuredOn,
      measuredCliVersion: printMode.measuredCliVersion,
      // The interactive-mode finding is NOT overturned and is carried verbatim, the same
      // way the app-server branch carries it. Both remain true: the interactive CLI has
      // no structured channel, and the separate mode that does have one cannot broker a
      // permission.
      structuredSurfaces: measured?.structuredSurfaces ?? null,
      interactiveModeFinding: measured?.reason ?? null,
      gates: printMode.gates,
      blockingGate: printMode.blockingGate,
      refusalNote: printMode.refusalNote,
      samples: printMode.samples,
      evidence: printMode.evidence,
    });
  }
  if (measured) {
    return Object.freeze({
      supported: false,
      transport: null,
      args: null,
      reason: measured.reason,
      measuredOn: '2026-09-03',
      structuredSurfaces: measured.structuredSurfaces,
      evidence: measured.evidence,
    });
  }
  return Object.freeze({ supported: false, transport: null, args: null, reason: 'structured-mode-unmeasured-for-runner' });
}
