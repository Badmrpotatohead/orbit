#!/usr/bin/env bash
# Copy this to ~/.orbit-mac-notary.env and fill in real values.
# Do not commit the real env file or the .p8 private key.

export APPLE_API_KEY="$HOME/.apple-notary/ApiKey_KEYID.p8"
export APPLE_API_KEY_ID="KEYID"
# Individual App Store Connect API keys must omit APPLE_API_ISSUER.
# Team API keys require it:
# export APPLE_API_ISSUER="issuer-uuid"
unset APPLE_API_ISSUER
export APPLE_TEAM_ID="TEAMID"
export ORBIT_SWEEP_REPO="https://github.com/Badmrpotatohead/sweep.git"
