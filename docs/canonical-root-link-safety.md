# Canonical-root link safety

Orbit refuses a registered canonical project root when an entry points into
`.worktrees/` or `dependency-pool`. The guard recognizes POSIX symlinks,
Windows directory reparse points (including junctions), and directory
hardlinks. It runs during registration, before an isolated run claim, and
before dependency-pool provisioning, so a link created after registration is
still refused before Orbit starts work.

Orbit does not need a shorter alias into an agent's slot. The agent's absolute
active worktree is already exposed in the generated `ACTIVE PROJECT/PATH`
context and as `ORBIT_PROJECT_ROOT`. Agents should use that path directly.

The sweep is report-only by default:

```text
npm run sweep:canonical-root-links
npm run sweep:canonical-root-links -- --project orbit
```

An operator may explicitly remove detected link entries with `--remove`:

```text
npm run sweep:canonical-root-links -- --remove
```

Sweep removal is link-entry-only. It re-checks the path with `lstat`, then uses
only non-recursive `unlink` or `rmdir` and verifies that the link path is gone.
It never uses a recursive delete and never enumerates the target through the
link, so the target worktree's contents remain untouched. A race or failed
removal is reported and left in place for an operator rather than followed.
