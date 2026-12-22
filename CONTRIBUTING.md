# Contributing to Orbit

Thank you for your interest in contributing to Orbit. This document covers how to report bugs, suggest features, submit pull requests, and what to expect from the contribution process.

---

## Reporting Bugs

Open an issue on [GitHub Issues](https://github.com/Badmrpotatohead/code-orbit/issues). Please include:

- What you expected to happen
- What actually happened
- Steps to reproduce
- Your OS and Orbit version (visible in the title bar or About panel)
- Any relevant logs (Orbit writes logs you can find in the app's data directory)

---

## Suggesting Features

Open an issue with the `feature` label on [GitHub Issues](https://github.com/Badmrpotatohead/code-orbit/issues), or start a thread in [GitHub Discussions](https://github.com/Badmrpotatohead/code-orbit/discussions). Describe the problem you're trying to solve, not just the solution you have in mind.

**Changes that require a discussion first (open an issue before writing code):**
- Scope changes or significant alterations to existing behavior
- Breaking changes to the MCP API, database schema, or IPC protocol
- New top-level features (new tabs, new major subsystems)
- Changes to the build or packaging pipeline

For these, wait for a maintainer acknowledgment before investing time in implementation.

---

## Submitting a Pull Request

1. **Fork** the repository and create a branch from `master`
2. Make your changes on that branch
3. Open a Pull Request against `master`
4. **Sign the CLA** — the CLA Assistant bot will comment on your PR with a signing link (see below)
5. A maintainer will review your PR once the CLA is signed

**What's welcome without prior discussion:**
- Bug fixes
- Plugin integrations and MCP extensions
- Documentation improvements
- Additional test coverage

---

## Code Style

Orbit does not currently define a lint or format script in `package.json`. Follow the conventions you observe in the surrounding code:

- Use the same indentation style (spaces vs. tabs) as the file you're editing
- Match the existing naming conventions for variables, functions, and files
- Keep changes focused — don't reformat unrelated code in the same PR
- JavaScript/Node.js on the backend, vanilla HTML/CSS/JS in the renderer — keep it consistent with what's already there

If you're unsure, look at how similar functionality is implemented elsewhere in the codebase and follow that pattern.

---

## Security tests

The Security suite (`npm run test:security`) needs a pinned Semgrep. Nothing in the suite skips when it is missing: the run fails with an actionable install command.

From a clean checkout:

```
npm run setup:security-tests
npm run test:security
```

`setup:security-tests` finds a Python 3.10–3.13 interpreter (`python.exe` or `py.exe` on Windows, never `.cmd`/`.bat`), creates `.orbit/tmp/semgrep-venv` from `security-tools/semgrep.lock.txt` with `pip install --require-hashes --no-deps`, and prints `Semgrep <version> installed using Python <version>`. Regenerating that lock is documented in `security-tools/README.md`.

---

## Repository Guards (pre-push)

Install the shared git hooks once per clone:

```
node scripts/install-git-hooks.mjs
```

The pre-push hook runs the same required checks CI runs — the scope guard, four inventory/parity snapshots, the performance hot-path gate, the duplicate-function gate, and the prompt-number ledger gate — before anything leaves your machine.

It judges **the tip tree of what you are pushing, once**, measured against the remote sha it replaces. Commits in the middle of the range are not checked separately, because they are not what lands. Two consequences worth knowing:

- If a check trips, a **new commit on top that fixes it is enough**. There is no need to rebase, use `git commit --fixup`, or rewrite unpushed history.
- The hook is budgeted to finish in **under three minutes** with warm `node_modules`, and prints a wall time per step. Per-commit judging was removed on 2026-09-05 after a 15-commit push spent about 45 minutes in the hook (#7184) — long enough that `master` moved three times underneath it and the push was rejected non-fast-forward, making each retry slower than the last.

Emergency bypass is `git push --no-verify`, for genuine emergencies only.

---

## CLA Requirement

**All Pull Requests require a signed Contributor License Agreement before they will be reviewed or merged — no exceptions.**

The CLA Assistant bot will comment on your PR asking you to sign the CLA. Sign via the bot's link. PRs will not be merged until the CLA is signed.

The full CLA text is in [CLA.md](CLA.md) at the repo root. In short: you keep copyright on your contribution; you grant SIVANTS LLC a broad license to use, modify, and relicense it (including under commercial terms). This is what allows Orbit to remain open source while still being sustainable long-term.

---

## Questions

Open an issue if you have questions about the contribution process. We'll answer in the issue thread so others can benefit from the discussion.
