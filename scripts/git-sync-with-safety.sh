#!/usr/bin/env bash
# Sync this checkout to a remote ref, preserving unpushed work first.
#
# Why this exists (2026-07-27): the Desktop launcher scripts each ran
#   git fetch <remote> <branch> && git reset --hard <remote>/<branch>
# unconditionally on every app launch. That is deliberate — these are
# run-latest dev/build nodes, not editing checkouts — but it silently
# destroyed an unpushed local commit.
#
# Orbit protects UNCOMMITTED work well (pre-pull autostash, stranded-work
# salvage patches, the QUEUE_CHURN_FILES shelve, the index janitor). Nothing
# protected an unpushed COMMIT. Committing was the safest place to put work
# and the only place with zero protection.
#
# So: park anything ahead of the target ref on a real branch before moving.
# A named branch survives `git gc`; a reflog entry may not.
#
# #6066 (after 2026-08-06 23:07 reset moved master back over two committed
# prompts): the branch salvage above worked, but nothing TOLD anyone — the
# operator found it by reading the reflog. The commit-side decision now lives in
# src/startup-git-sync.js so it is testable, prefers moving forward (fast-forward
# or rebase) over resetting, bounds every git call, and writes a durable notice
# the server surfaces on the dashboard at boot.
#
# Usage:  scripts/git-sync-with-safety.sh [origin/master]
#
# Deliberately NOT `set -e`: a failure in the safety net must never stop the
# app from launching. Each step degrades loudly instead of aborting.
set -uo pipefail

REF="${1:-origin/master}"
REMOTE="${REF%%/*}"
BRANCH="${REF#*/}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ -z "$REMOTE" ] || [ -z "$BRANCH" ] || [ "$REMOTE" = "$REF" ]; then
  echo "git-sync-with-safety: expected a <remote>/<branch> ref, got '$REF'" >&2
  exit 2
fi

if ! git rev-parse --git-dir >/dev/null 2>&1; then
  echo "git-sync-with-safety: not a git repository: $PWD" >&2
  exit 2
fi

# Preserve UNCOMMITTED work first, before anything can move the branch. The
# commit salvage below only covers commits, and the common case here is a prompt
# that did its work and could not commit it — that work lives in the working tree
# and `reset --hard` destroys it silently.
# Cost 2026-07-28 twice: prompts #5877/#5878/#5879, then #5882/#5883.
#
# `git stash create` builds a stash commit WITHOUT touching the working tree or
# the stash ref, so it cannot interfere with a later reset or leave a stash entry
# for Orbit's stale-stash scan to trip over. Untracked files are not captured
# (reset --hard leaves those alone anyway), and a plain patch is written
# alongside so recovery needs no git plumbing knowledge.
ORBIT_STARTUP_SALVAGE_PATCH=""
if [ -n "$(git status --porcelain --untracked-files=no 2>/dev/null)" ]; then
  SALVAGE_DIR="${HOME}/.orbit/salvage"
  STAMP="$(date +%Y%m%d-%H%M%S)"
  mkdir -p "$SALVAGE_DIR" 2>/dev/null || true
  STASH_SHA="$(git stash create 2>/dev/null || true)"
  if [ -n "$STASH_SHA" ]; then
    # A real object: survives gc for the usual reflog window and can be applied
    # directly with `git stash apply <sha>`.
    git tag "orbit-launcher-uncommitted/$STAMP" "$STASH_SHA" 2>/dev/null || true
    git stash show -p "$STASH_SHA" > "$SALVAGE_DIR/uncommitted-$STAMP.patch" 2>/dev/null || true
  else
    git diff > "$SALVAGE_DIR/uncommitted-$STAMP.patch" 2>/dev/null || true
  fi
  [ -f "$SALVAGE_DIR/uncommitted-$STAMP.patch" ] && ORBIT_STARTUP_SALVAGE_PATCH="$SALVAGE_DIR/uncommitted-$STAMP.patch"
  echo "▸ WARNING: uncommitted changes preserved before sync:"
  git status --short --untracked-files=no || true
  echo "▸          patch: $SALVAGE_DIR/uncommitted-$STAMP.patch"
  [ -n "$STASH_SHA" ] && echo "▸          restore: git stash apply orbit-launcher-uncommitted/$STAMP"
fi
export ORBIT_STARTUP_SALVAGE_PATCH

# Preferred path: the Node decision module (salvage branch + forward-move +
# bounded git + dashboard notice).
if command -v node >/dev/null 2>&1 && [ -f "$SCRIPT_DIR/startup-git-sync.mjs" ]; then
  node "$SCRIPT_DIR/startup-git-sync.mjs" "$REF"
  echo "▸ Now at: $(git log --oneline -1)"
  exit 0
fi

# Fallback: no node on PATH. Preserve commits and report the explicit sync
# action, but never move the checkout or write its index during startup.
echo "▸ startup-git-sync.mjs unavailable — using the shell fallback"
echo "▸ Fetching $REMOTE $BRANCH..."
if ! git fetch "$REMOTE" "$BRANCH"; then
  echo "▸ ERROR: fetch failed — refusing to reset (would discard work with nothing to reset to)." >&2
  exit 1
fi

# Count commits reachable from HEAD but not from the target ref.
AHEAD=$(git rev-list --count "$REF..HEAD" 2>/dev/null || echo 0)
if [ "$AHEAD" -gt 0 ]; then
  SAFETY="salvage/startup-reset-$(date -u +%Y-%m-%dT%H-%M-%S)Z"
  if git branch "$SAFETY" HEAD; then
    echo "[startup-git] preserved $AHEAD unpushed commit(s) on $SAFETY"
  else
    # FAILURE CONDITION: never reset past commits we could not park on a ref.
    echo "[startup-git] SALVAGE FAILED for $AHEAD unpushed commit(s) — skipping sync entirely" >&2
    git log --oneline "$REF..HEAD" || true
    exit 1
  fi
  git log --oneline "$REF..HEAD" || true
  echo "▸          (list them later with: git branch --list 'salvage/startup-reset-*')"
fi

echo "[startup-git] automated startup left HEAD, index, and worktree untouched"
echo "[startup-git] operator action: review git status, then explicitly merge/rebase $REF"
echo "▸ Still at: $(git log --oneline -1)"
