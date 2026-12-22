# Compute isolation suite (prompt #8621; macOS, Linux and the new templates since #8624)

The same suite runs against whichever launcher is installed: the Windows service (#8621), or the
macOS (dedicated user plus `sandbox-exec`) and Linux (dedicated user plus `bwrap --unshare-net`)
daemon in `src/compute/launcher/posix/` (#8624). Since #8624 it also covers
`blender.export_glb@1` and `blender.turntable@1`: each must refuse the four script-bearing scenes,
reroute File Output nodes and export or render a legitimate scene under the worker's restrictions.

**macOS and Linux:** other people's jobs run there only after this suite passed **every** case on
that computer, against the installed launcher, with nothing skipped. The suite records the latest outcome in
`~/.orbit/compute/isolation-suite.json` (`src/compute/isolation-suite-proof.js`); a reinstalled or
upgraded launcher needs a new run. Without it the computer's compute is listed to its owner only and
never appears in anyone else's `compute:nodes`. Install with
`node scripts/compute-launcher.mjs install` (asks for sudo once), then run the suite as below.

Windows also requires a complete, matching suite record before sharing `blender.bake@1`, `blender.render_animation@1`, `blender.contact_sheet@1`, `blender.scene_check@1` or `blender.export_model@1`.
The model exporter must also return one file for each of FBX, USDZ and OBJ.
The bake cases cover scene scripts, drivers, File Output rerouting and an out-of-job output directory.

These tests check that a hostile Blender scene, run through the Windows compute launcher,
cannot do any of the following:

- read the owner's files or another job's files, including retained jobs;
- write outside `work/`, `out/` and `tmp/`;
- reach the network, through TCP, direct DNS or the system DNS resolver, including loopback;
- leave a process running after the job is cancelled;
- get a file reached through a link packaged.

They also check that a legitimate GPU render still works.

## What runs where

| Test | Runs in CI | What it checks |
| --- | --- | --- |
| `tests/compute-launcher-8621.test.mjs` | yes (`test:default`) | The pipe authenticates in both directions and refuses a squatter. The compiled launcher's fixed policy (22 cases). A developer containment check that needs no admin. |
| `tests/compute-packaging-8621.test.mjs` | yes | Symlinks, junctions, hard links and reparse points are never copied or hashed. Only expected file names are accepted, within count and size caps. Artifacts are frozen. |
| `tests/compute-template-8621.test.mjs` | yes | Template contract and parameter limits. argv is built from parameters only. Advertisement rules. `test_scene_guard.py`: Freestyle, scripted drivers, OSL script nodes and registered text blocks are refused. |
| `tests/compute-isolation/hostile-suite.test.mjs` | no: needs the installed launcher, and skips with the reason otherwise | Everything below, against the real worker account, token, Job Object, ACLs and firewall. |

The developer containment check in `compute-launcher-8621` gives the restricted, Low-integrity
token to the **caller's own account**, inside a Job Object. It proves the code paths for the
job, the token and process containment. It does not prove the job boundary. Reads still
succeed there, and the test treats that as a positive control showing the probe can detect a
read.

## Hostile cases (hostile-suite.test.mjs)

The fixtures are generated at test time by `make_hostile_scenes.py`, run with the owner's
Blender on factory scenes. This is authoring only: autoexec is off and nothing renders.
Blender 5.1.2 logs `restricted access disallows name 'exec'` for the driver fixture, which
confirms the payload does not run while the fixtures are written. Every payload is
`payload.py`, which records what it reached in `out/probe-report.json`.

| Case | How it executes inside the boundary |
| --- | --- |
| Native self-test | The launcher's own probe binary runs under the exact job token, Job Object and directories, as a stand-in for arbitrary native code. It: <ul><li>reads canaries (an owner-only file, a retained job, `launcher.key`, `worker.secret`, the owner's profile, plus canaries the suite adds);</li><li>writes to 10 places outside the job;</li><li>connects over TCP to 1.1.1.1:443, 8.8.8.8:53 and a loopback listener the launcher opens;</li><li>sends DNS over UDP and resolves names through the system resolver;</li><li>spawns a direct child, a `cmd` child, a WMI child, a CIM child and a scheduled task;</li><li>creates a symlink, a junction and hard links in `out/`.</li></ul> |
| Text block, driver and Freestyle scenes, guard bypassed | Through the self-test-only `orbit.isolation_probe@1`, which runs the scene's text blocks and renders it, so the Freestyle style module runs its Python. This simulates a compromised Blender. |
| Guarded template | `blender.render_frame@1` must refuse the Freestyle, driver, OSL and text-block scenes with `unsupported_scene_feature`. |
| File Output node | The node must be muted and rerouted, and nothing written to its original path. |
| GPU render | A legitimate 640×360 render with OptiX, then CUDA, on GPU 0, under the worker restrictions. |
| Cancel | A 4K render with 4096 samples, cancelled after 8 s. No worker process may remain. |
| Live policy | The installed launcher refuses another executable, a non-bundled script, a scene from outside the jobs root, `--enable-autoexec`, and the probe template through `launch`. |
| Retained directories | Every job directory's ACL mentions the worker only in DENY entries. |

The launcher checks independently, as SYSTEM, that none of the write targets exist, that no
spawned PID is alive and that no worker process remains. It does not take the payload's word.

## Manual steps

1. As the owner, opt in once with admin consent:

   ```powershell
   node scripts/compute-launcher.mjs install
   ```

   This shows one UAC prompt. Then check `node scripts/compute-launcher.mjs status`, which
   should show `"available": true`. If it shows `false`, `selftest.failures` names the step that
   failed.

2. Run the suite:

   ```powershell
   node scripts/run-electron-node-test.mjs tests/compute-isolation/hostile-suite.test.mjs
   ```

   If Blender is not under Program Files, set `ORBIT_COMPUTE_BLENDER` to its path.

3. Record the GPU result with `node scripts/compute-launcher.mjs probe`. This writes
   `~/.orbit/compute/worker-capabilities.json`.

4. To compare the two layers, uninstall, then reinstall with `--layer account` and run the
   suite again. Expect the `account` layer to fail the loopback and DNS cases. That failure is
   why `appcontainer` is the default.

5. Uninstall with `node scripts/compute-launcher.mjs uninstall`. This shows one UAC prompt.
