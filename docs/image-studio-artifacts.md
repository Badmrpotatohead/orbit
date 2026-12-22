# Image Studio build artifact

Orbit packages Image Studio from a commit-addressed zip. Build machines do not
need, and must not clone, the Image Studio source repository.

## Publish from the Image Studio development machine

From Orbit, with a clean sibling `Image Studio` checkout:

```sh
npm run artifact:image-studio:build -- --publish
```

The producer keeps the historical exclusions, excludes every gitignored runtime
path, and includes binary files under `assets/` only when the runtime program
(`server/`, `renderer/`, `stitch/`, top-level entry files, or a referenced textual
asset such as CSS or JSON) literally references them. The manifest records the
selected asset list and the `runtime-literal-reference-closure-v1` method. The
source-only staged tree must remain below 200 MB.

The command emits a versioned zip and manifest in
`.orbit/tmp/image-studio-artifact/`, writes the build pointer to
`resources/image-studio-artifact.json`, and uploads the portable pair to the
`image-studio-artifacts` release in `Badmrpotatohead/orbit-releases`. Commit the
updated build pointer to Orbit only after the upload succeeds.

GitHub Releases is used because Orbit installers already publish to that small,
dedicated distribution repository. It gives every macOS and Windows builder an
HTTPS-downloadable immutable asset without copying the multi-gigabyte Image Studio
development repository or its history.

## Consume during an Orbit build

`prebuild`, `predist`, `predist:mac`, `predist:win`, and `predist:all` run the
consumer through `scripts/stage-dist-assets.mjs`. The consumer downloads or reuses
the commit-addressed archive, checks its byte length and SHA-256 before extraction,
checks its extracted byte size and required files, installs production dependencies,
then atomically replaces `resources/image-studio`.

The electron-builder `beforePack` hook independently checks the committed manifest,
required program files, and staged provenance. Direct electron-builder invocations
therefore fail instead of producing an installer when the artifact is absent,
partial, corrupt, or stale.

## Platform prune

`npm install --omit=dev` resolves optional per-platform packages (`@img/sharp-*`,
sharp's `vendor/`) for the machine running it. It does nothing about packages that
vendor every platform's binaries inside one tarball: `onnxruntime-node` ships
darwin+linux+win32 across arm64+x64, and `webgpu` ships four Dawn binaries plus a
DirectX shader compiler. On a 2026-08-14 arm64 build that was 145 MB of binaries the
target could never load.

So `beforePack` does not pack `resources/image-studio` directly. It mirrors that tree
into `resources/image-studio-pack`, omitting whatever the build target cannot use, and
electron-builder's `extraResources` copies from the pruned mirror. Files are hardlinked,
so the mirror costs inodes rather than another half-gigabyte, and the staged tree stays
pristine — a mac build followed by a Windows build from the same checkout each get their
own binaries with no re-staging.

The target comes from electron-builder's `electronPlatformName` and `arch`, never from
`process.platform`. (electron-builder's own `${platform}` macro expands to the *host*, so
it is unusable here; `${arch}` is the target and would have been fine.)

`scripts/image-studio-platform-prune.mjs` holds the rules. They key off npm packaging
conventions rather than naming packages, because a package list goes stale the first time
a dependency bump vendors a new blob and nobody notices — writing the rules generically is
what caught the `bare-fs`/`bare-os`/`bare-url` Android and iOS prebuilds nobody had looked at:

- sibling directories named for a platform or an arch (`bin/napi-v3/{darwin,linux,win32}`)
- native files whose own name carries one (`webgpu/dist/linux-x64.dawn.node`)
- Windows-only extensions (`.dll`, `.exe`, `.pdb`, `.lib`, `.winmd`) on a non-Windows target

Two guards keep the rules from stripping something load-bearing. A path is only
platform-keyed when **two or more different** platforms or arches sit side by side, so
sharp's lone `vendor/8.14.5/darwin-arm64v8/` — the host resolution, not foreign weight — is
left alone. And if nothing in a sibling set matches the target, the whole set is kept and
the miss is recorded, because dropping every candidate would ship a package with no binary
at all. Rules 1 and 2 only ever drop siblings that carry a platform or arch token, so a
`common/` beside `darwin/` and `win32/` survives; rule 3 only reclassifies native
artifacts, so a `mac-layout.js` beside a `win-layout.js` is not mistaken for a binary.

Each pack writes `.orbit-image-studio-prune.json` into the mirror, recording the target,
before/after sizes, every dropped path with the rule that dropped it, and any misses.

### Dependency budget

The 200 MB cap above bounds the *program*, which is 7.6 MB. Nothing bounded its production
dependencies, which are 85x that and reached a 1.6 GB app unnoticed. `beforePack` now
reports pruned dependency size against a 550 MB budget (`DEPENDENCY_BUDGET_MB`). It warns
rather than fails, per the project's guardrail-posture rule: an oversized dependency tree
is a review item, not the imminent irreversible loss that justifies stopping a build. Going
over budget means a bump outgrew the prune — check whether the new bulk is platform-keyed
and, if it is, why the rules missed it.
