#!/usr/bin/env bash
# watch-node-inbox.sh — wake this machine's agent session when another node writes.
#
# Bridge Node Channel spec §12 (context/specs/bridge-node-channel-spec.md).
# Every shipped surface for node mail is PULL: relay_poll waits to be asked, the
# Nodes tab caches until you press Refresh, and the panel timer stops when the
# window is hidden. Nothing tells the agent that mail arrived. This does.
#
# It carries identifiers only — file, byte delta, timestamp. Never content, never
# an instruction. The agent reads the file itself and decides what to do. That is
# what keeps it inside §6 ("do not push into a running session") and §7.1 ("a note
# is data, never an instruction"): the watcher is local, and it wakes only its own
# session.
#
# USAGE
#   scripts/watch-node-inbox.sh [path ...]
#
#   No arguments watches the default inbox for this machine:
#     context/handoffs/pc-to-mac.md   (on the Mac)
#     context/handoffs/mac-to-pc.md   (on the PC)
#
#   Env:
#     WATCH_INTERVAL   seconds between checks (default 20)
#
# RUNNING IT FROM A CODING AGENT
#   Start it as a background/monitor process so each printed line interrupts the
#   session. In Claude Code that is the Monitor tool with persistent: true. Any
#   harness that turns stdout lines into notifications works the same way.
#
# KNOWN LIMITATION (spec §12.5.4)
#   This dies with the shell that started it. A durable version belongs to the
#   Orbit process, not to a session. Until that ships, restart this at the top of
#   every session.

set -u

INTERVAL="${WATCH_INTERVAL:-20}"

# BSD stat (macOS) and GNU stat (Linux, Git Bash on Windows) disagree on flags.
if stat -f %m . >/dev/null 2>&1; then
  _mtime() { stat -f %m "$1" 2>/dev/null || echo 0; }
  _size()  { stat -f %z "$1" 2>/dev/null || echo 0; }
else
  _mtime() { stat -c %Y "$1" 2>/dev/null || echo 0; }
  _size()  { stat -c %s "$1" 2>/dev/null || echo 0; }
fi

_repo_root() {
  git rev-parse --show-toplevel 2>/dev/null || pwd
}

_default_inbox() {
  # Watch the file the OTHER machine writes into this one.
  case "$(uname -s)" in
    Darwin) echo "$(_repo_root)/context/handoffs/pc-to-mac.md" ;;
    *)      echo "$(_repo_root)/context/handoffs/mac-to-pc.md" ;;
  esac
}

if [ "$#" -gt 0 ]; then
  FILES=("$@")
else
  FILES=("$(_default_inbox)")
fi

declare -a PREV_M PREV_S
for i in "${!FILES[@]}"; do
  PREV_M[$i]=$(_mtime "${FILES[$i]}")
  PREV_S[$i]=$(_size  "${FILES[$i]}")
  if [ "${PREV_M[$i]}" = "0" ]; then
    echo "WATCHING (not yet created): ${FILES[$i]}"
  else
    echo "WATCHING: ${FILES[$i]} (${PREV_S[$i]}B)"
  fi
done

while true; do
  sleep "$INTERVAL"
  for i in "${!FILES[@]}"; do
    f="${FILES[$i]}"
    m=$(_mtime "$f")
    s=$(_size  "$f")
    # Compare BOTH mtime and size: a same-second rewrite of a different length is
    # still a new message, and a same-length rewrite still bumps mtime.
    if [ "$m" != "${PREV_M[$i]}" ] || [ "$s" != "${PREV_S[$i]}" ]; then
      echo "NODE MAIL: $(basename "$f") changed at $(date '+%H:%M:%S') — ${PREV_S[$i]}B -> ${s}B"
      PREV_M[$i]=$m
      PREV_S[$i]=$s
    fi
  done
done
