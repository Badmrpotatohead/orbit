# Orbit compute launcher (Windows)

> macOS and Linux (#8624): `posix/launcher-daemon.mjs`, a root launchd/systemd service with the
> same pipe protocol over an owner-only Unix socket, the same operations and the same fixed launch
> policy (`posix/policy.mjs`). Blender runs as a dedicated worker user inside a `sandbox-exec`
> profile (macOS: deny by default, network denied, reads limited to the Blender bundle, system
> libraries and the job's `in/`, writes to `work/`, `out/` and `tmp/`) or `bwrap --unshare-all
> --unshare-net` with bind mounts limited to the job (Linux). Install and uninstall with
> `posix/install.sh` / `posix/uninstall.sh` through `node scripts/compute-launcher.mjs install`.
> Those platforms accept other people's jobs only after the hostile suite passed every case there
> (`tests/compute-isolation/README.md`).
>
> Windows: reinstall the launcher after #8624 so its config pins `export_glb.py`, `turntable.py`
> and `template_common.py`; until then the computer offers `blender.render_frame@1` only.

Windows owners must uninstall and reinstall the launcher with administrator approval to pick up
`blender.contact_sheet@1`, `blender.scene_check@1`, `blender.export_model@1`, `blender.bake@1` and `blender.render_animation@1`, then refresh the capability probe. Both installers
pin the bundled scripts and helpers listed in `templates.json`. Sharing any of these job types requires a
full hostile-suite pass on that installation and an explicit grant for the template.

Contact sheets render 1–16 cameras or frames in request order. Each tile is at most 1024 × 1024 pixels and uses up to 64 Cycles samples. The job returns `sheet.png` and `manifest.json` with top-left pixel coordinates. The runtime limit is 30 minutes.

Scene checks read the uploaded file and return only `report.json`. The runtime limit is five minutes.
Triangle counts use original mesh datablocks before modifiers. Summary lists the ten largest textures by pixel area; full lists all textures.

Model exports return one file: `model.fbx`, `model.usdz` or `model.obj`. OBJ omits material sidecars.

Animation jobs return one PNG per requested frame and a JSON manifest in playback order.
The end frame is inclusive when the step lands on it. Each job allows up to 120 frames,
512 MiB of output and one hour of runtime.

Cache jobs return numbered cache entries in `cache.zip` and their original relative paths in
`manifest.json`. When Blender stores a baked rigid-body cache in memory, the archive includes
the baked `simulation.blend`. Texture jobs return one PNG per mesh, or one PNG for the last mesh in selected-to-active mode.

Prompt #8621, shared compute delivery 1 of 4. Spec: "Orbit Shared Compute Nodes — Spec",
sections *Execution boundary*, *Blender templates* and *Failure conditions*.

The launcher is the only thing that ever starts Blender for a compute job. Orbit never runs
Blender itself, and never as the owner. The boundary must hold even if Blender, and every
process it starts, is fully hostile. `--disable-autoexec` is treated as insufficient, because
Freestyle style modules still run Python.

## Pieces

| File | Role |
| --- | --- |
| `OrbitComputeLauncher.cs` | The LocalSystem service: pipe server, launch policy, worker token, Job Object, ACLs, firewall check, process sweep and contained self-test. It also has the `--install` and `--uninstall` modes. Built with the .NET Framework `csc.exe` (C# 5), so nothing needs installing. |
| `client.js` | Orbit's pipe client, with mutual HMAC authentication. |
| `install.ps1` / `uninstall.ps1` | Elevated install and uninstall. |
| `../packaging.js` | Trusted packaging of `out/`, done by Orbit after the job closes. |
| `../run-job.js` | Runs one template job: prepare, copy input, launch, wait, package. |
| `../capability-probe.js` | The per-GPU 64×64, 4-sample probe, run through the full isolated path. |
| `../../jobs/templates/blender-render-frame.js` + `blender/*.py` | `blender.render_frame@1` and its bundled scripts. |
| `../../../scripts/compute-launcher.mjs` | The minimal opt-in flow: `install`, `uninstall`, `status`, `selftest` and `probe`. |

## Install and uninstall

Admin consent is needed once, at opt-in. Every launch after that goes through the service
with no admin rights.

```powershell
node scripts/compute-launcher.mjs install            # UAC prompt; finds Blender under Program Files
node scripts/compute-launcher.mjs install --blender "C:\Program Files\Blender Foundation\Blender 5.1\blender.exe"
node scripts/compute-launcher.mjs status             # available, layer, self-test result
node scripts/compute-launcher.mjs uninstall          # UAC prompt
```

`install` passes the signed-in user's SID, so the launcher serves that user even when the UAC
prompt is answered with a different administrator account. Both scripts work from Windows
PowerShell 5.1 and pwsh 7. The elevated helper prints what the script wrote and, on failure,
the error that stopped it (#8625). `install.ps1` takes these steps, and stops at the first
failure:

1. Compiles `OrbitComputeLauncher.cs` into `%ProgramFiles%\Orbit Compute Launcher\` (writable
   only by admins) and copies in the bundled templates.
2. `--install`:
   - creates the local account `OrbitComputeWorker`. Its random password is DPAPI
     machine-protected in a file only SYSTEM can read.
   - grants it `SeBatchLogonRight` and denies interactive, network, RDP and service logon. It
     is hidden from the sign-in screen.
   - writes the pipe key, which only SYSTEM and the owner can read.
   - writes `config.json`, which pins the Blender path and the SHA-256 of every template file.
   - creates the jobs root at `%ProgramData%\OrbitCompute\jobs`.
   - refuses a Blender folder that ordinary users can write to.
3. Adds Windows Firewall rules that block all inbound and outbound traffic for the worker SID
   (`-LocalUser D:(A;;CC;;;<sid>)`).
4. Registers the `OrbitComputeLauncher` service (LocalSystem, automatic start) and starts it.
   The service runs the contained self-test before it accepts any job.

`uninstall.ps1` does the following:

- stops and deletes the service. Its Job Objects close with it, which kills any running job.
- removes the firewall rules.
- kills anything still running as the worker.
- removes the account's logon rights and the account itself.
- deletes `%ProgramData%\OrbitCompute` and the install directory.

## Launch policy (fixed at install)

- **Executable:** only the configured `blender.exe`. A request may omit it. If it names any
  other executable, the request is refused.
- **argv:** exactly `--factory-startup --disable-autoexec -b <jobs\<id>\in\scene.blend> --python <bundled script> -- <json>`.
  The capability probe uses the same command without the scene. Any other flag, an extra
  `--python-expr`, a missing `--disable-autoexec`, or a scene from another job or outside the
  jobs root is refused with `policy_violation`. So are UNC, device and alternate-data-stream
  paths, and `outDir`/`inDir` values that are not this job's.
- **Scripts:** only the bundled template scripts, with their hashes re-checked before every
  launch. `orbit.isolation_probe@1` (the guard-bypassing probe) can only be reached through
  the `selftest` operation.
- **Job ids:** `^[A-Za-z0-9][A-Za-z0-9_-]{5,63}$`. Job directories must sit directly under the
  jobs root.

## The boundary

Each step must succeed, or the job is refused with `isolation_unavailable`:

- **Self-test:** the last contained self-test passed.
- **Firewall:** on for every active profile. Both worker rules exist, are enabled, block, cover
  all profiles and name the worker SID.
- **Stale processes:** no process is running as the worker, or every one that was could be
  killed.
- **Directories:** `jobs\<id>\{in,work,out,tmp,logs}`.
  - `in\` is read-only to everyone except SYSTEM and Administrators.
  - `work\`, `out\` and `tmp\` grant the worker Modify and carry a Low integrity label.
  - The job directory grants the worker only list access.
  - The jobs root grants the worker traverse only, so it cannot list other jobs.
  - Every DACL is protected, and an `OWNER RIGHTS` entry removes the implicit `WRITE_DAC`
    right that a file's owner normally gets.
- **Token:** a batch logon as `OrbitComputeWorker`, restricted with `CreateRestrictedToken`.
  `DISABLE_MAX_PRIVILEGE` leaves only SeChangeNotify, and admin-type groups become deny-only.
  The token runs at Low integrity. The default `appcontainer` layer also starts the process in
  an AppContainer with no capabilities. The launcher checks that the started process's token
  user is the worker SID and never the owner.
- **Job Object:** assigned at creation (`PROC_THREAD_ATTRIBUTE_JOB_LIST`, created suspended), so
  no instruction runs outside it. It sets:
  - kill-on-close;
  - a job memory cap (16 GB by default);
  - below-normal priority;
  - an 8-process cap;
  - all UI restrictions;
  - no breakaway.

  The launcher checks the process is inside the job before resuming it.
- **Desktop:** a fresh window station and desktop, whose ACL allows only SYSTEM and the worker.
- **Environment:** an allowlist only. `TEMP`, `TMP`, `TMPDIR`, `USERPROFILE`, `APPDATA`,
  `LOCALAPPDATA`, `HOME` and the CUDA cache all point inside the job's `tmp\`. No Orbit, vault,
  API or cloud variables are passed. `CUDA_VISIBLE_DEVICES` is set to the assigned GPU.
- **Handles:** only stdin (NUL) and the two log files are inherited (`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`).
- **Runtime:** capped at the template maximum (30 min for `render_frame`). When it runs out,
  the launcher terminates the Job Object.

When the first process exits, is cancelled or times out, the launcher:

1. terminates the whole Job Object;
2. kills every process running as the worker account (see below);
3. deletes `work\` and `tmp\`;
4. sanitizes `out\`: removes reparse points (the link, never its target) and multi-link files,
   and resets every remaining entry to SYSTEM ownership with inherited-only DACLs;
5. writes an explicit DENY for the worker on the whole job directory.

The service runs the same closure on every job directory at startup.

The kill in step 2 exists because a child created through WMI, COM or Task Scheduler is not
born inside the Job Object.

## Pipe protocol

The pipe is `\\.\pipe\orbit-compute-launcher`. Its DACL allows only SYSTEM and the owner SID,
and the server also impersonates the client to check its SID. Windows allows that only after
the server has read from the pipe, so the server sends the challenge, reads the request line,
then checks the caller's SID before the HMAC and before handling anything (#8625). There is one
request per connection:

```
server -> {"type":"challenge","nonce":sn}
client -> {"nonce":cn,"payload":"<json>","mac":HMAC(key,"client\n"+sn+"\n"+cn+"\n"+payload)}
server -> {"payload":"<json>","mac":HMAC(key,"server\n"+cn+"\n"+payload)}
```

The key never crosses the pipe. A process squatting on the pipe name cannot answer the
challenge, so the client rejects it.

The operations are:

- `status`
- `prepare {jobId}`
- `launch {jobId, template, argv, executable?, gpuIndex?, maxRuntimeSec?}`
- `wait {jobId, timeoutMs}`
- `cancel {jobId}`
- `remove {jobId}`
- `seal {jobId}` (1.1.0, #8622): after Orbit has received every uploaded input, `in\` becomes
  read-only to the owner as well (SYSTEM and Administrators only may write). Links and
  multi-link files are removed and reported. Orbit hashes the inputs only after this.
- `selftest {mode: native|blender, canaries?, scenePath?}`. Since 1.1.2 (#8633) the result also
  carries `worker`, captured before the job directory is deleted:
  - `state`, `exitCode` and `exitCodeHex` (so loader/NTSTATUS codes such as `0xC0000135` or
    `0xC0000022` are readable; `0x00000001` is the launcher's own generic `error:` exit);
  - `stdout` and `stderr`: the first 4 KB of each log, `null` when the log is missing;
  - `managedEntryReached`: whether stderr starts with the marker `--contained-probe` writes
    before it touches its spec. `false` means the process never ran managed code;
  - `access`: `in/probe-spec.json` (readable), `out` and `logs` (writable), each checked by
    impersonating the suspended worker's own token (user, restrictions, Low integrity,
    AppContainer SID), not as SYSTEM. `logs.writable` is `false` by design: the worker
    writes its logs only through the handles the service passes it.

  1.1.2 also fixes the 1.1.1 self-test failure "probe produced no report": `Fs.LinkCount`
  read the link count from the wrong offset, so every regular file in `in\` looked like a hard
  link and was deleted when the job opened, the probe's spec included. See
  `context/handoffs/compute-selftest-no-report.md`.

Only one job runs at a time.

## GPU access and AppContainer (open question from the spec)

The spec asks whether the restricted worker can reach the GPU, or whether AppContainer is
needed. Both are switchable at install time (`-Layer appcontainer|account`). The launcher never
falls back from one layer to the other at runtime, and never falls back to the owner.

- `appcontainer` (default): the worker account and an AppContainer with no capabilities. The
  service creates the AppContainer profile as SYSTEM before each launch, because CreateProcess
  fails with ERROR_FILE_NOT_FOUND without one, and deletes it when the service stops (#8625). This
  layer exists because a firewall rule scoped to a user account cannot cover two things:
  - **Loopback.** Windows Firewall does not filter loopback. Without an AppContainer, the
    worker could reach Orbit's own localhost API.
  - **Name resolution.** The system DNS resolver sends queries from the DNS Client service, not
    from the worker. A worker-scoped rule therefore does not stop DNS exfiltration.

  An AppContainer with no capabilities is denied both by the operating system.
- `account`: the worker account only. The self-test opens a loopback listener and tries
  resolving names. If either works, the launcher refuses every job with `isolation_unavailable`.
  This layer is kept for measurement.

The capability probe records which GPU, device type and engine combinations pass under the
layer that is installed. If CUDA or OptiX fails inside the AppContainer, the probe records the
cause and only CPU is advertised.

## Status (delivery 1)

**Verified without admin:**

- The C# compiles.
- The launch policy rejects 19 out-of-policy cases and accepts the 3 legitimate shapes
  (`tests/compute-launcher-8621.test.mjs`).
- The Job Object, restricted token and Low-integrity code paths work in a developer check:
  - every process is inside the job, and none survives cancellation;
  - Low integrity blocks writes outside the labelled directories;
  - WMI and CIM process creation fails at Low integrity.
- Packaging rejects links, junctions, hard links and reparse points.
- The bundled script rejects all four script-bearing features in Blender 5.1.2, and renders
  with OptiX on the RTX 5070 Ti in the owner's context.

**Not yet verified:** everything that needs the installed service, which needs a one-time admin
install:

- the worker account and its token;
- the firewall rules;
- the AppContainer layer;
- the self-test;
- the hostile-scene suite (`tests/compute-isolation/`);
- the GPU render under the worker restrictions.

Run `node scripts/compute-launcher.mjs install`, then the suite. Its results answer the GPU
question above.

## Windows render worker setup

Run `node scripts/compute-launcher.mjs discover` to inspect local engine candidates.
The installer searches versioned Blender Foundation and Epic Games directories
on fixed drives, including Tools for Blender. The computer owner opts into
Unreal by selecting its editor when installing or refreshing the worker.
For example, from the matching Orbit checkout on the worker computer, run

```powershell
node scripts/compute-launcher.mjs install --blender 'D:\Tools\Blender 5.1\blender.exe' --unreal 'D:\Program Files\Epic Games\UE_5.8\Engine\Binaries\Win64\UnrealEditor-Cmd.exe'
node scripts/compute-launcher.mjs status
node scripts/compute-launcher.mjs probe --gpu 0
```

The installer requires administrator consent. Run it between jobs. An existing
AppContainer service must belong to the same Windows user. Its Node selection,
account, job storage and firewall rules persist. If an engine directory is
writable by ordinary users, use a protected installation instead. Do not
disable the folder check or network isolation.

Both endpoints need the matching Orbit code. Confirm that the target in
`orbit_compute_nodes` advertises the template before submission. A successful
Node test alone is insufficient. Blender needs a successful Cycles test on
the requested device. Unreal needs a successful offscreen Movie Render Queue
PNG in its own sandbox. If that fails, check `unrealCause` in the local probe
result. Rendering through the interactive editor does not verify AppContainer.

### Own-computer Unreal frame job

Pass the absolute project directory on the requester to
`orbit_compute_submit`, for example

```json
{
  "node": "<owned node>",
  "template": "unreal.render_frame@1",
  "project": "D:\\Example",
  "params": {
    "map": "/Game/Maps/Example",
    "sequence": "/Game/Cinematics/Example",
    "frame": 0,
    "resolution": [1920, 1080]
  }
}
```

Use an existing Level Sequence with a camera cut. Omit the sequence for a frame-zero preview from the map's sole camera or the default player view if there is no unique camera. Fetch `render.png` via the
normal job status and fetch tools. This worker sends a new content archive
per job, subject to Orbit's existing input limit. The service creates a
disposable project with the Python and Movie Render Pipeline plugins. Only
asset packages under Content with portable filenames transfer. Project
descriptors, custom plugins, editor scripts, source, external files and
settings are excluded. Projects that need those inputs require a separate
integration. The Unreal template is unavailable to other accounts.
