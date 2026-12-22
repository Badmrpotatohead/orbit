#!/bin/bash
# Double-click to resume Orbit onboarding at a chosen step, then launch Orbit.
# Opens a Terminal window with the step menu.
cd "$(dirname "$0")" || exit 1
node scripts/dev-resume-onboarding.mjs
