#!/bin/bash
# Double-click this file to build 12 themed Qubics onto your Desktop and open the folder.
# (Your Orbit sandbox must already be running — start it with your fresh-start command first.)

# Run from the repo this file lives in, wherever that is.
cd "$(dirname "$0")" || { echo "Couldn't find the Orbit repo folder."; read -n 1 -s; exit 1; }

PORT="${ORBIT_PORT:-4853}"
URL="${ORBIT_URL:-http://localhost:$PORT}"

echo "──────────────────────────────────────────────"
echo "  Qubic Theme Eval — building 12 themed games"
echo "  Orbit sandbox: $URL"
echo "──────────────────────────────────────────────"
echo ""

if ! curl -s --max-time 3 "$URL" > /dev/null 2>&1; then
  echo "⚠  Nothing is answering at $URL."
  echo "   Start your Orbit sandbox first (your fresh-start command), then double-click this again."
  echo ""
fi

ORBIT_URL="$URL" node tools/qubic-theme-eval.mjs
STATUS=$?

echo ""
if [ $STATUS -ne 0 ]; then
  echo "Something went wrong (exit $STATUS). If it says 403, the sandbox is on old code —"
  echo "rebuild it on the onboarding-intent-seam-phase0 branch, then try again."
fi
echo ""
read -n 1 -s -r -p "Press any key to close this window…"
echo ""
