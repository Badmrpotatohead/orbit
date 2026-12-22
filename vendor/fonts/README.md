# Orbit UI fonts

`fonts.css` and the WOFF2 files are checked in and served at `/vendor/fonts/`.
The existing `vendor/**/*` electron-builder inclusion places them inside
`resources/app.asar/vendor/fonts/`; Express resolves that path relative to
`src/server.js` in both development and Electron's packaged filesystem.

These are the original Google Fonts CSS API responses with only their asset
URLs replaced. `sources.json` records download URLs, byte lengths and SHA-256
hashes. All language ranges returned by the API are retained. Jakarta includes
normal and italic weights 300–800; Geist and Inter include 400–700; Geist Mono
includes 400–500; JetBrains Mono includes 300–600. Material Symbols Outlined
retains variable weight/fill; Rounded retains optical size/weight/fill/grade.
Both include the complete icon font, use `font-display: block`, and retain
Google's ligature class rules. Licenses are in `licenses/`.

Maintenance: `node scripts/vendor-ui-fonts.mjs` downloads upstream assets;
review the generated diff and remove any superseded hash-named files before
committing. No download runs during startup, installation, or normal builds.
See the [upstream Material Symbols self-hosting guide](https://developers.google.com/fonts/docs/material_symbols).

## Inventory and scope

- Dashboard and its secondary windows (including Apollo): one local stylesheet.
- Planetarium: the same local stylesheet; CSP allows local fonts only.
- Electron's loading screen already uses local `electron/fonts/` assets;
  setup/crash/overlay pages use system fonts. No remote font imports remain.
- `src/qubic-theme.js` validates and emits user-selected font imports into
  generated Qubic projects, not Orbit chrome. `src/routes/qa.js` exercises that
  user-page transformation and returns JSON checks, not an Orbit font request.
  These intentional remote-font exceptions remain, as does the generated game
  template `defaults/qubic-skeleton.html` and the root `index.html` game.
- `landing/` is the separately deployed public website/docs; `assets/design/`
  contains design references. Their Google Fonts URLs are outside the desktop
  UI and are not loaded by it.

## Verification

Run `node scripts/run-electron-node-test.mjs tests/local-ui-fonts-7813.test.mjs`.
To include packaged verification, first build with electron-builder `--dir`,
then set `ORBIT_FONTS_ASAR` to that build's `resources/app.asar` and run the same
test. It checks the archive listing, compares assets and licenses with source,
and serves every font using the production Express mount and Electron's real
ASAR filesystem, without opening any UI. Python with `fonttools` and `brotli`
can run `scripts/verify-ui-font-coverage.py` to inspect the variable axes and
GSUB ligatures and check literal UI icon coverage.

The project setting `skipLiveVisualVerification` prohibits opening the dashboard
for this task. No live visual or `document.fonts.check()` result is claimed.
Operator proof after restart: with external requests blocked, load dashboard,
Apollo and planetarium; explicitly `await document.fonts.load(...)` for each of
the seven families, then check every family with `document.fonts.check(...)`.
Inspect icon rendering (including filled/rounded variants) and the Network
panel: stylesheet/font requests must stay on the local origin and succeed.
