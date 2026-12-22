"""Shared helpers for Orbit's bundled Blender templates (prompt #8624).

Used by export_glb.py and turntable.py (render_frame.py keeps its own copies
from #8621). Every helper runs inside the compute launcher's worker boundary;
none of them is the boundary.
"""
import json
import os
import sys

import scene_guard


def emit(payload, code=0):
    sys.stdout.write("ORBIT_RESULT " + json.dumps(payload, sort_keys=True) + "\n")
    sys.stdout.flush()
    sys.exit(code)


def params_from_argv(validate):
    if "--" not in sys.argv:
        emit({"ok": False, "code": "invalid_params", "details": ["missing params"]}, 2)
    rest = sys.argv[sys.argv.index("--") + 1:]
    if len(rest) != 1:
        emit({"ok": False, "code": "invalid_params", "details": ["expected one JSON argument"]}, 2)
    try:
        return validate(json.loads(rest[0]))
    except scene_guard.GuardError as error:
        emit({"ok": False, "code": error.code, "details": error.details}, 2)
    except ValueError:
        emit({"ok": False, "code": "invalid_params", "details": ["params are not JSON"]}, 2)


def guard_scene(bpy, in_dir):
    """Refuse script-bearing features and unresolved files before anything else runs."""
    collections = [n for n in dir(bpy.data)
                   if isinstance(getattr(bpy.data, n, None), bpy.types.bpy_prop_collection)]
    issues = scene_guard.scan(bpy.data, collections)
    if issues:
        emit({"ok": False, "code": "unsupported_scene_feature", "details": issues}, 3)
    missing = []
    for image in bpy.data.images:
        if image.source not in ("FILE", "SEQUENCE", "TILED") or image.packed_file is not None:
            continue
        path = os.path.normpath(bpy.path.abspath(image.filepath))
        if not scene_guard.is_inside(path, in_dir) or not os.path.isfile(path):
            missing.append(image.name)
    if missing:
        emit({"ok": False, "code": "missing_assets", "details": sorted(missing)}, 3)


def reroute_file_outputs(bpy, out_dir):
    """Compositor File Output nodes write outside the render path: mute them and point them into out/."""
    changed = []
    for label, node in scene_guard.file_output_nodes(bpy.data):
        node.mute = True
        target = os.path.join(out_dir, "compositor") + os.sep
        for attr in ("base_path", "directory"):
            if hasattr(node, attr):
                try:
                    setattr(node, attr, target)
                except (AttributeError, TypeError):
                    pass
        changed.append(label)
    return changed


def set_engine(scene, engine, samples):
    if engine == "CYCLES":
        scene.render.engine = "CYCLES"
        scene.cycles.samples = samples
        return
    for name in ("BLENDER_EEVEE", "BLENDER_EEVEE_NEXT"):
        try:
            scene.render.engine = name
            break
        except TypeError:
            continue
    if hasattr(scene, "eevee"):
        scene.eevee.taa_render_samples = samples


def configure_device(bpy, scene, device):
    if scene.render.engine != "CYCLES":
        return []
    if device == "CPU":
        scene.cycles.device = "CPU"
        return ["CPU"]
    prefs = bpy.context.preferences.addons["cycles"].preferences
    prefs.compute_device_type = device
    prefs.get_devices()
    enabled = []
    for dev in prefs.devices:
        dev.use = dev.type == device
        if dev.use:
            enabled.append(dev.name)
    if not enabled:
        emit({"ok": False, "code": "device_unavailable", "details": ["no %s device is visible to the worker" % device]}, 4)
    scene.cycles.device = "GPU"
    return enabled


def run(main):
    try:
        main()
    except SystemExit:
        raise
    except Exception as error:  # report, never leak a traceback with paths
        emit({"ok": False, "code": "render_failed", "details": [type(error).__name__]}, 6)
