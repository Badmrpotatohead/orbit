# Orbit CLI

Phase 1 command-line client for Orbit.

## Install

```powershell
npm install
node bin/orbit.js --help
```

Publishing as `@sivants/orbit-cli` is intentionally skipped until the `@sivants` npm organization is registered.

## Authentication

Generate a CLI token from Orbit Settings, then store it locally:

```powershell
node bin/orbit.js login --token <token> --server <url>
```

The CLI tries the OS keychain through optional `keytar`. If native keychain support is unavailable, it falls back to `~/.orbit/credentials.json`.
