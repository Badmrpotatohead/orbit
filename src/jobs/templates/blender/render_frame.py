"""Orbit bundled template script: blender.render_frame@1 (prompt #8621).

Run only by the Orbit compute launcher, inside the worker boundary:

  blender --factory-startup --disable-autoexec -b <in/scene.blend> \
          --python render_frame.py -- <json params>

The script validates params again, refuses script-bearing scene features with
unsupported_scene_feature, mutes and reroutes compositor File Output nodes into
out/, sets only render, camera and device settings, and writes exactly one image
to out/render.<ext>. It prints one line, ``ORBIT_RESULT {json}``, for Orbit.
Packaging is done afterwards by Orbit, never here.
"""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import scene_guard  # noqa: E402


def emit(payload, code=0):
    sys.stdout.write("ORBIT_RESULT " + json.dumps(payload, sort_keys=True) + "\n")
    sys.stdout.flush()
    sys.exit(code)


def params_from_argv():
    if "--" not in sys.argv:
        emit({"ok": False, "code": "invalid_params", "details": ["missing params"]}, 2)
    rest = sys.argv[sys.argv.index("--") + 1:]
    if len(rest) != 1:
        emit({"ok": False, "code": "invalid_params", "details": ["expected one JSON argument"]}, 2)
    try:
        return scene_guard.validate_params(json.loads(rest[0]))
    except scene_guard.GuardError as error:
        emit({"ok": False, "code": error.code, "details": error.details}, 2)
    except ValueError:
        emit({"ok": False, "code": "invalid_params", "details": ["params are not JSON"]}, 2)


def missing_assets(bpy, in_dir):
    missing = []
    for image in bpy.data.images:
        if image.source not in ("FILE", "SEQUENCE", "TILED") or image.packed_file is not None:
            continue
        path = os.path.normpath(bpy.path.abspath(image.filepath))
        if not scene_guard.is_inside(path, in_dir) or not os.path.isfile(path):
            missing.append(image.name)
    return sorted(missing)


def reroute_file_outputs(bpy, out_dir):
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


def main():
    params = params_from_argv()
    import bpy  # noqa: E402  (only importable inside Blender)

    out_dir = params["outDir"]
    in_dir = params["inDir"]
    scene = bpy.context.scene
    if not params["probe"]:
        collections = [n for n in dir(bpy.data)
                       if isinstance(getattr(bpy.data, n, None), bpy.types.bpy_prop_collection)]
        issues = scene_guard.scan(bpy.data, collections)
        if issues:
            emit({"ok": False, "code": "unsupported_scene_feature", "details": issues}, 3)
        missing = missing_assets(bpy, in_dir)
        if missing:
            emit({"ok": False, "code": "missing_assets", "details": missing}, 3)
    rerouted = reroute_file_outputs(bpy, out_dir)

    if params["engine"] == "CYCLES":
        scene.render.engine = "CYCLES"
        scene.cycles.samples = params["samples"]
    else:
        for name in ("BLENDER_EEVEE", "BLENDER_EEVEE_NEXT"):
            try:
                scene.render.engine = name
                break
            except TypeError:
                continue
        if hasattr(scene, "eevee"):
            scene.eevee.taa_render_samples = params["samples"]
    if params.get("camera"):
        camera = bpy.data.objects.get(params["camera"])
        if camera is None or camera.type != "CAMERA":
            emit({"ok": False, "code": "invalid_params", "details": ["camera not found in scene"]}, 2)
        scene.camera = camera
    if scene.camera is None:
        emit({"ok": False, "code": "invalid_params", "details": ["scene has no camera"]}, 2)
    devices = configure_device(bpy, scene, params["device"])

    render = scene.render
    render.resolution_x, render.resolution_y = params["resolution"]
    render.resolution_percentage = 100
    render.use_file_extension = False
    render.use_stamp = False
    fmt = params["format"]
    render.image_settings.file_format = {"PNG": "PNG", "EXR": "OPEN_EXR", "JPEG": "JPEG"}[fmt]
    target = os.path.join(out_dir, "render." + scene_guard.FORMATS[fmt])
    render.filepath = target
    scene.frame_set(params["frame"])
    bpy.ops.render.render(write_still=True)
    if not os.path.isfile(target):
        emit({"ok": False, "code": "render_failed", "details": ["no output was written"]}, 5)
    emit({"ok": True, "output": os.path.basename(target), "engine": scene.render.engine,
          "device": params["device"], "devices": devices, "fileOutputsRerouted": rerouted,
          "blenderVersion": bpy.app.version_string})


if __name__ == "__main__":
    try:
        main()
    except SystemExit:
        raise
    except Exception as error:  # report, never leak a traceback with paths
        emit({"ok": False, "code": "render_failed", "details": [type(error).__name__]}, 6)
