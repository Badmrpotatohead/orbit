# Orbit on the Linux desktop

The Linux desktop build ships as an **AppImage** (any distro, auto-updates) and a
**.deb** (Ubuntu/Debian, installed with the package manager). Both are x64.
The Linux helper node (`scripts/wsl-node/`) is unchanged and separate.

## Build

```sh
npm ci                      # on a Linux machine; native modules build for the host
npm run release:linux       # release tests, then AppImage + .deb + latest-linux.yml
```

`release:linux` needs the same inputs as the other platforms (the published
Image Studio artifact and the `../Sweep` checkout). Dispatch builds it through
the `linux` entry in `orbit-release.json`; `linux` is deliberately **not** in
`publish.autoTargets` yet, so a Linux upload is an explicit choice per release.

For a quick check without the release-only inputs:

```sh
npx electron-builder --linux dir --x64 --config scripts/electron-builder-linux-smoke.cjs
node scripts/verify-linux-package.mjs dist/linux-unpacked
bash scripts/linux-desktop-smoke.sh dist/linux-unpacked
```

The manual **Linux desktop smoke** workflow (`.github/workflows/linux-desktop.yml`)
runs exactly those three steps on `ubuntu-24.04`.

## What is Linux-specific, and where

| Concern | Linux behaviour | Code |
| --- | --- | --- |
| Chromium sandbox | Ubuntu 23.10+ blocks unprivileged user namespaces through AppArmor. The .deb's postinst installs an AppArmor profile that grants them to Orbit's binary only (what Chrome and VS Code ship), falling back to the setuid `chrome-sandbox` on kernels without user namespaces. An AppImage can do neither, so the packaged executable is a small launcher that keeps the sandbox whenever the system provides one and adds `--no-sandbox` only when it cannot. `ORBIT_FORCE_SANDBOX=1` disables the fallback. | `scripts/linux-sandbox-launcher.cjs` (afterPack), `build/linux/after-install.sh` |
| Server child | Spawned from the real binary, so it inherits the launcher's sandbox decision explicitly. | `linuxSandboxChildArgs` in `src/server-manager.js` |
| IPv6-less hosts | If `[::1]` cannot be bound (IPv6 disabled), the server listens on IPv4 loopback only instead of failing startup. | `startServer` in `src/server.js` |
| Open at login | Electron's login-item API is a no-op on Linux; Orbit writes `~/.config/autostart/orbit-by-sivants.desktop` (`--autostart` marks a background launch). | `electron/login-item.js` |
| CLI discovery | A launcher/app-grid start never sourced the shell profile. Orbit reads the login shell's `PATH` (marker-delimited, so profile banners are ignored) and adds per-user dirs that exist: `~/.local/bin`, newest nvm Node, `~/.npm-global/bin`, `~/.bun/bin`, `~/.volta/bin`, `/snap/bin`, … | `electron/login-shell-path.js` |
| Secure storage | `keytar` → Secret Service (GNOME Keyring / KWallet). Without a running keyring the vault falls back to its existing memory-only recovery mode. | unchanged (`src/vault-key.js`) |
| Relaunch / restart | An AppImage relaunches through `$APPIMAGE`, never the binary in its temporary mount. | `orbitRelaunchOptions` in `electron/main.js`, `src/fresh-relaunch.js` |
| Rollback | Reads `latest-linux.yml`. AppImage: the verified older file replaces `$APPIMAGE` and Orbit relaunches. .deb: opened in the desktop package installer (needs the user's password). | `src/rollback-linux.js` |
| Stale Sweep / Image Studio ports | Port owner found through procfs (no spawn), so stale Orbit-owned children can be reclaimed as on Windows. | `src/linux-port-owner.js` |
| Tray | 32 px icon (AppIndicator scales it). Everything is in the context menu, because most Linux trays never deliver a left click. GNOME needs the AppIndicator extension to show tray icons at all. | `electron/tray.js` |
| Wake receiver | Optional `systemd --user` unit. | `src/platform/systemd-user-installer.js`, `scripts/install-wake-service.js` |
| Maintenance | `reset-orbit.sh` and `rollback-orbit.sh` ship in `resources/`. | `scripts/` |
| Package size | Linux packaging drops Windows/macOS/musl native payloads (ConPTY, clipboardy .exe, musl builds of sharp and the Agent SDK, ~265 MB). | `scripts/prune-foreign-arch.cjs` |
| sharp | `node_modules/@img/**` is unpacked from the asar: Linux cannot `dlopen` libvips from inside an archive. | `package.json` `asarUnpack` |

## Manual test checklist (real Linux desktop)

Run on Ubuntu 24.04 (GNOME, Wayland) and once on an X11 desktop (KDE or Xfce).

1. **AppImage** — Ubuntu 22.04+ needs `sudo apt install libfuse2t64`
   (`libfuse2` on 22.04) for any AppImage. `chmod +x` and double-click. Orbit
   opens (no sandbox error). `ps aux | grep orbit-by-sivants-bin` shows
   `--no-sandbox` on Ubuntu 24.04 and not on a distro that allows user
   namespaces.
2. **.deb** — `sudo apt install ./Orbit-by-Sivants-*.deb`. Launch from the app
   grid. On Ubuntu 24.04, `/etc/apparmor.d/orbit-by-sivants` exists,
   `sudo aa-status | grep orbit` lists it, and the process does **not** carry
   `--no-sandbox`. `sudo apt remove orbit-by-sivants` removes the profile.
3. Sign in with GitHub and with Google (the browser hands back to Orbit).
4. Vault: Settings → Vault works; `secret-tool search service com.sivants.orbit`
   lists Orbit's entries after first unlock.
5. Register a project; open a terminal (bash/zsh/fish all start).
6. With Claude Code installed via the native installer (`~/.local/bin/claude`)
   and Codex via `npm i -g` under nvm, both show as installed when Orbit is
   started from the app grid (not a terminal). Run one prompt with each.
7. Tray: icon visible (GNOME: AppIndicator extension), menu "Open Orbit" and
   "Quit Orbit" work. Close the window, relaunch from the app grid → the window
   comes back.
8. Tray → Auto-start on Login → log out and in: Orbit starts in the background.
9. Restart Orbit (Recovery menu) from the AppImage: it comes back.
10. Updates: publish a test release; the AppImage downloads and installs it.
11. HiDPI (200%) and a second monitor: windows open on-screen and crisp.

## Known limits

* AppImages need libfuse2 on Ubuntu 22.04+ (`libfuse2t64` on 24.04); without it
  they print "AppImages require FUSE to run". The .deb has no such requirement.

* Global shortcuts (Apollo) need X11 or a portal-capable Wayland compositor.
* Screen capture/snip on Wayland goes through the PipeWire portal prompt.
* arm64 Linux is not packaged yet (add `arm64` to the targets once tested).
