# Orbit Fresh-Install Procedure

Use this procedure for a genuinely clean alpha pass. It follows the current
installer, Electron first-launch controller, and Apollo milestone source.

## 1. Choose update or clean install

The Windows installer is interactive and asks whether to perform a clean
install.

- Choose **No** for a normal update. Orbit preserves the existing account,
  configuration, projects, and app data.
- Choose **Yes** for a clean application install. The installer removes Orbit
  configuration, app data, updater cache, legacy Orbit app-data directories,
  and the stored vault master-password credential before installing.
- The installer clean path does **not** delete the user's general
  `~/Projects` directory. Do not remove that directory manually.

For a repeat first-run test that must also remove the scaffolded Qubic project,
run **Reset Orbit (Factory)** from the Start menu before reinstalling. Confirm
with `RESET`. The helper resolves the configured projects root, removes only
its `Qubic` child, then clears Orbit's application state. Other project folders
are preserved.

On macOS the equivalent is `reset-orbit.command`, which sits in the DMG
window next to the app icon rather than inside the installed app. Open the
downloaded DMG again and double-click it (if macOS blocks it, right-click and
choose Open). It removes `~/.orbit`, the app's Application Support and cache
folders, and the `Qubic` scaffold, and leaves Orbit itself in Applications, so
the next launch runs first-run onboarding.

> **[UNVERIFIED]** Distribution-channel availability, code-signing reputation,
> and download instructions are release-service concerns and are not
> represented in this repository. Obtain the installer from the current alpha
> channel instructions.

## 2. Install and launch

1. Run the current Orbit installer.
2. Select the install location if needed.
3. Answer the clean-install prompt according to the test being performed.
4. Finish installation and launch **Orbit by Sivants**.
5. Confirm that the first-run overlay appears. A missing or unreadable Orbit
   config, or the absence of the first-launch completion marker, is what makes
   the Electron client treat the run as fresh.

## 3. Complete the first-launch overlay

The current order is:

1. **Welcome** — choose **First time here** or **I've used Orbit before**.
2. **Terms** — accept the Terms of Service and Privacy Policy. Crash reporting
   is a separate optional choice.
3. **Access and sign-in** — a first-time path may request an invite/alpha code
   when the gate is enabled, then offers GitHub or Google sign-in. A returning
   path reuses the available account/session flow.
4. **Liftoff** — review the account/trial state.
5. **Agent detection** — Orbit checks for installed coding agents.
6. **Destructive-command guard** — installation is optional and selected by
   default when it is offered.
7. **Start building** — enter the dashboard and Apollo onboarding.

Do not expect the former email/password verification sequence, a permanent
alpha-code screen, or a Basic/Advanced choice. Those are not the current
first-launch contract.

> **[UNVERIFIED]** Invite validation, OAuth account creation, and the timestamp
> that starts a trial are owned by remote account services. The client code
> verifies the screens and consumes the returned account/trial state, but
> cannot prove those remote behaviors.

## 4. Verify guided Apollo onboarding

The guided path is intentionally stateful. A clean test should observe this
order:

1. Opening and path choice.
2. Create Qubic only after the user confirms readiness.
3. Play the plain Arcade version before customization questions.
4. Answer the world-vibe question.
5. Choose one moving object.
6. Review the app-owned build-prompt card.
7. Approve the queued build in **Pipeline**.
8. Play the themed Qubic build.
9. Create game pieces in **Sivants Studio**.
10. Create an app icon in Studio Image Mode.
11. Optionally add extra worlds.
12. Confirm agent setup.
13. Complete MCP setup.
14. Import or create the first real project.
15. Read the Orbit-basics explanation and finish onboarding.

The visible progress rail uses the current labels **Qubic created**, **First
play**, **Q1 vibe**, **Q2 moving object**, **Build prompt queued**, **Qubic
built / play**, **Game pieces (Sivants Studio)**, **App icon (Sivants
Studio)**, **Extra worlds**, **Agent setup**, **MCP setup**, **First real
project**, and **Orbit basics**.

## 5. Verify MCP and tunnel information

Orbit displays the node's exact MCP URL in the Sivants account settings under
**Your MCP URL**, with a copy action. The same value is used by the onboarding
provider instructions. Use the displayed URL; do not invent a subdomain. The
MCP endpoint ends in `/mcp-v2`.

Cloud clients require an internet-reachable tunnel. The client distinguishes
an active managed tunnel/trial from the free local-only state:

- active trial/subscription: managed tunnel and relay features may be present;
- expired/free state: the UI describes one node with no managed relay or
  tunnel, while local Orbit remains usable;
- bring-your-own tunnel remains a supported post-trial route.

> **[UNVERIFIED]** The remote service's hostname-allocation, retention, and
> renewal policies are not implemented in this repository. Treat the exact URL
> shown by the running app as authoritative.

## 6. Fresh-install smoke checklist

- [ ] Installer update mode preserves existing Orbit state.
- [ ] Installer clean mode removes Orbit app/config state without deleting
      unrelated projects.
- [ ] Factory Reset removes only the configured Qubic scaffold plus Orbit
      application state.
- [ ] Welcome, terms, sign-in, liftoff, agent detection, guard, and dashboard
      entry appear in the order above.
- [ ] Guided onboarding plays plain Qubic before asking vibe/object questions.
- [ ] The prompt card and Pipeline approval precede themed play.
- [ ] Studio, agent, MCP, import, and Orbit-basics milestones complete.
- [ ] Settings exposes a copyable exact MCP URL ending in `/mcp-v2`.
- [ ] Restarting after completion does not replay first launch.

When a step differs, record the screen, selected path, and the first mismatched
milestone. Do not update this procedure from recollection; reconcile it against
the installer and onboarding source first.
