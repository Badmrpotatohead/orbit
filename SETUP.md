# Set up Orbit

For the desktop app, use the [official installer](https://www.orbitdev.app/install). The site provides Windows and Apple Silicon downloads. The [first prompt guide](https://www.orbitdev.app/docs/start/first-prompt/) walks through connecting a coding agent.

## Work from source

The export was checked with Git and Node.js 24. In a fresh standalone clone, run `npm ci` at the repository root to install the locked dependencies. Run `npm start` to open the desktop app. Use `npm run lint` and `npm run test:default` to check the source.

On Windows, `npm run dist:win -- --publish never` builds a local installer. The build fetches the pinned cloudflared executable from Cloudflare when it is missing and verifies its SHA-256.

The production installer also bundles Image Studio, PerfWidget and Sweep. The Image Studio release requires GitHub access to its private artifact repository. Packaging verifies the Image Studio and PerfWidget artifacts against their manifests. Place a Sweep source checkout beside the Orbit checkout, or point `ORBIT_SWEEP_SOURCE` to its directory. The build stops if any required input is unavailable.

## Prepare a history-free copy

From a Git checkout, run `node scripts/open-source-export.mjs --ref HEAD <empty-directory>`. Choose a directory outside every Git worktree. Omitting the directory uses the configured staging location on the Windows D drive. Omitting `--ref HEAD` exports the Git index, including staged changes.

The command checks the exported files and writes `open-source-manifest.json` after the gate passes. Review the file list, sizes and largest files there. Run `node scripts/open-source-export.mjs --check <directory>` from the source checkout to rescan the copy. Keep generated dependencies and build products in a separate verification copy. A failed scan returns a nonzero exit code and identifies the affected file and rule. Fix the source and export again to an empty directory.

The denylist records private paths and the tests that read them. Each exception for synthetic test data names one file, the matching rule, a fingerprint of the approved matches and the reason. Path exceptions bind complete lines. PEM exceptions bind the whole file. An altered match requires fresh review. The export command performs no publication.
