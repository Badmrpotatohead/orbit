#!/bin/bash
# Follow ONLY the onboarding-relevant lines from the Orbit log.
#
# orbit.log is a firehose -- boot-readiness, io-governor, memory samples, quota
# pollers and setup-checklist ticks bury the handful of lines that actually say
# what onboarding just did. Finding the entry you want by scrolling is hopeless.
# This shows recent matching history, then follows new matches live.
#
#   scripts/onboarding-log.sh          # last 60 matches, then follow
#   scripts/onboarding-log.sh 300      # last 300 matches, then follow
#   scripts/onboarding-log.sh 0        # follow only, no history
#   ORBIT_LOG=~/.orbit/orbit.log scripts/onboarding-log.sh    # non-sandbox install
set -u
LOG="${ORBIT_LOG:-$HOME/.orbit-sandbox/orbit.log}"
LINES="${1:-60}"
PATTERN='apollo:onboarding|\[onboarding\]|drove event|guided intent|Milestone |\[relay\]|\[qubic-build\]|hero-image|Sivants proxy failure|dcg install|No API key|\[main-crash\]|unhandledRejection|ERR \[IS\]|→ (4|5)[0-9][0-9]'

[ -f "$LOG" ] || { echo "no log at $LOG" >&2; exit 1; }
echo "▸ $LOG"
echo "▸ filtered to onboarding events, failures and non-2xx requests. Ctrl-C to stop."
echo

if [ "$LINES" != "0" ]; then
  /usr/bin/grep -E "$PATTERN" "$LOG" | tail -n "$LINES"
  echo "── live ──"
fi
tail -n 0 -f "$LOG" | /usr/bin/grep --line-buffered -E "$PATTERN"
