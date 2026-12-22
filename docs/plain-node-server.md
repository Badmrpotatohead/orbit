# Running Orbit's server without the desktop app (plain Node)

Use this when you only want Orbit's server, so your AI agents can connect over
MCP, and you do not want the Electron desktop app on this computer.

## 1. Install without Electron

```sh
git clone <orbit repo> && cd orbit
ORBIT_SKIP_ELECTRON=1 ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm install
```

PowerShell:

```powershell
$env:ORBIT_SKIP_ELECTRON = '1'; $env:ELECTRON_SKIP_BINARY_DOWNLOAD = '1'; npm install
```

- `ORBIT_SKIP_ELECTRON=1` makes Orbit's own postinstall step
  (`scripts/rebuild-declared-native-modules.mjs`) skip rebuilding
  better-sqlite3, node-pty and keytar against Electron. It prints one line
  saying so and exits 0. It is ignored when the step runs under Electron.
- `ELECTRON_SKIP_BINARY_DOWNLOAD=1` is Electron's own switch; it stops the
  `electron` package from downloading its ~100 MB binary.

Without these variables `npm install` behaves exactly as before and builds the
desktop app's native modules. An install made with them cannot run the
desktop app (`npm start`); reinstall without them for that.

## 2. Run setup

```sh
node src/index.js setup --dry-run   # what would happen; no download, no writes
node src/index.js setup             # do it
node src/index.js setup --json      # structured result
```

`setup` reports the runtime, places the plain-Node copy of the SQLite module
when it is missing (same as `npm run sqlite:plain-node`; this is the only
download it can make), runs the `orbit doctor` checks, and prints the command
that starts the server and the MCP URL for agents. It never signs in, never
creates config or credentials and never starts the server. Under Electron it
only reports.

Exit code 0 means this computer can start the server. Non-zero comes with a
plain reason, for example a failed download or no Orbit config yet
(`node src/index.js init` creates one).

## 3. Start and connect

```sh
node src/index.js start --foreground --port 4853
node src/index.js connect      # in another terminal, once the server is up
```

Give your agent the MCP URL `setup` printed (by default
`http://127.0.0.1:4853/mcp-v2`).
