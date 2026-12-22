# Mobile release integrity contract

Orbit treats an iOS IPA or Android AAB/APK as uploadable only after one canonical release pipeline has built, synchronized, stamped, built natively, and inspected that exact artifact. Fastlane upload lanes do not build artifacts. A preparation or verification error stops before TestFlight/App Store Connect or Play Store is called.

## Pipeline order

Every Capacitor release runs these phases in order:

1. Run the current web build (`npm run build` by default).
2. Write `.orbit/release-provenance.json` into the web output with the source commit, a unique build identity, requested version/build number, and web digest.
3. Prepare the native platform. Orbit uses an explicit preparation command when configured, otherwise `npm run cap-sync-ios` / `npm run cap-sync-android` when that script exists, otherwise `npx cap sync ios` / `npx cap sync android`.
4. Apply declared native file synchronization rules and stamp version/build settings. Stamping is deliberately after Capacitor synchronization.
5. Compare the generated platform web directory and every declared native destination with the just-built canonical source.
6. Verify Xcode Sources build-phase membership or Android source-set membership for declared native source files.
7. Build the native artifact without uploading it.
8. Inspect that completed artifact for current web assets, provenance, requested version/build number, and platform requirements.
9. Upload the already-verified artifact through an upload-only Fastlane lane.

Upload helpers require an in-memory verification gate created by this pipeline. Calling an upload lane directly fails closed.

## Project configuration

Add the contract under the project's existing `mobile.ios` or `mobile.android` configuration. Snake-case aliases are accepted for the command and path fields.

```json
{
  "mobile": {
    "ios": {
      "release_integrity": {
        "webBuildCommand": "npm run build",
        "webOutputDir": "dist",
        "generatedWebDir": "ios/App/App/public",
        "prepareCommand": "npm run prepare:native:ios",
        "stampCommand": "node scripts/stamp-ios-release.mjs",
        "xcodeProject": "ios/App/App.xcodeproj/project.pbxproj",
        "iosAppName": "App",
        "nativeFiles": [
          {
            "source": "native/ios/HealthSyncPlugin.swift",
            "destination": "ios/App/App/HealthSyncPlugin.swift",
            "sync": true,
            "compilationInput": true
          },
          {
            "source": "native/ios/HealthSyncPlugin.m",
            "destination": "ios/App/App/HealthSyncPlugin.m",
            "sync": true,
            "compilationInput": true,
            "binarySymbols": ["OBJC_CLASS_$_HealthSyncPlugin"]
          }
        ],
        "entitlements": ["com.apple.developer.healthkit"],
        "frameworks": ["HealthKit.framework"]
      }
    },
    "android": {
      "release_integrity": {
        "prepareCommand": "npm run prepare:native:android",
        "nativeFiles": [
          {
            "source": "native/android/HealthSyncPlugin.kt",
            "destination": "android/app/src/main/java/com/example/HealthSyncPlugin.kt",
            "sync": true,
            "compilationInput": true
          }
        ]
      }
    }
  }
}
```

`prepareCommand` is optional. A configured command is authoritative and any non-zero result aborts the release. It must leave the current web output synchronized into the generated platform directory. The post-preparation comparison catches commands that exit successfully while leaving stale assets.

Each `nativeFiles` entry declares one canonical project-owned file and its generated destination:

- `sync: true` copies the canonical file after the preparation command. Omit it or set it to `false` for verification-only rules that require another project preparation step to perform the copy.
- `compilationInput` defaults to `true` for Swift, Objective-C, Kotlin, and Java. iOS entries must appear in the PBXSourcesBuildPhase section. Android entries must resolve under an app Java/Kotlin source set.
- `binarySymbols` optionally declares one or more symbol substrings that must appear in the final signed iOS executable (from `nm`). Use this for custom bridges whose presence must be proven beyond Xcode project membership.
- A missing or byte-different destination is an actionable preflight failure naming both paths.

For iOS, every declared entitlement must exist in both the signed app's `codesign` entitlements and the embedded provisioning profile. Provisioning permission alone is insufficient. Declared frameworks must appear in the final executable's linked-library output. These checks run against the extracted signed IPA on macOS.

The default generated web paths are `ios/App/App/public` and `android/app/src/main/assets/public`. Override them for projects with a different Capacitor layout. Existing Capacitor projects with no custom contract continue through the package-script/default Capacitor preparation chain and still receive web/provenance/artifact verification.

## Diagnostics

A successful build log includes the source commit, web-bundle digest, and unique build identity. Failures identify the stale asset, native file, missing build-phase entry, entitlement, provisioning capability, linked framework, version/build mismatch, or provenance mismatch. Orbit retains the local artifact when an upload preflight fails, but never calls the store upload operation.
