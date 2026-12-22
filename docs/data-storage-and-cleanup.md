# Orbit local data and cleanup

Orbit's primary local data directory is `~/.orbit`. Electron profile data and updater downloads also live in the platform-specific application-data locations included in the Reset Orbit target plan.

## Wipe-on-update transaction files

Wipe-on-update uses three small control files in the user's home directory, deliberately outside `~/.orbit` and every Reset Orbit target:

- `~/.orbit-wipe-update-request.json` — the unclaimed one-time request.
- `~/.orbit-wipe-update-transaction.json` — the durable journal after a specific downloaded version is claimed for installation.
- `~/.orbit-wipe-update-owner.lock` — the cross-process startup ownership record. A dead owner's lock is reclaimed on the next eligible startup.

The request and journal contain transaction metadata only: schema version, random transaction ID, timestamps, source and target Orbit versions, install source, attempt count, and a local failure description when recovery is required. They do not contain prompts, source code, project contents, credentials, vault contents, or account data.

Orbit removes the transaction journal only after Reset Orbit reports a fully verified structured result and the new clean config (including the matching consumed-transaction record) has been atomically written and flushed. If installation does not complete, Orbit restores the request without wiping. If cleanup fails, the journal remains for a later-launch retry or explicit recovery.

## Manual cleanup

After Orbit is fully stopped, a user who wants to discard a pending wipe request or remove Orbit completely may delete the three files above in addition to the normal Orbit data locations. Deleting a claimed transaction journal cancels its recovery record, so it should only be done when the user intentionally does not want Orbit to retry or verify that wipe.
