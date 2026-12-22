"""Pinned Cycles PNG sequence worker. The launcher supplies both directories."""
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import scene_guard
import template_common as common

MAX_TOTAL_BYTES = 512 * 1024 ** 2
MANIFEST_BYTES = 16 * 1024


def validate(params):
    allowed = {"frame_start", "frame_end", "frame_step", "resolution", "samples",
               "device", "format", "outDir", "inDir"}
    if not isinstance(params, dict) or params.keys() - allowed:
        raise scene_guard.GuardError("invalid_params", ["unexpected animation parameters"])
    start = scene_guard._int_in(params.get("frame_start"), 1, 1048574, "frame_start")
    end = scene_guard._int_in(params.get("frame_end"), start, 1048574, "frame_end")
    step = scene_guard._int_in(params.get("frame_step"), 1, 1048574, "frame_step")
    if params.get("format") != "PNG":
        raise scene_guard.GuardError("invalid_params", ["format must be PNG"])
    settings = {k: v for k, v in params.items() if not k.startswith("frame_")}
    valid = scene_guard.validate_params(dict(settings, frame=start, engine="CYCLES"))
    count = len(range(start, end + 1, step))
    width, height = valid["resolution"]
    if count > 120 or width * height * 4 * count + MANIFEST_BYTES > MAX_TOTAL_BYTES:
        raise scene_guard.GuardError("invalid_params", ["animation exceeds frame or output limit"])
    return dict(params, device=valid["device"])


def main():
    p = common.params_from_argv(validate)
    import bpy

    common.guard_scene(bpy, p["inDir"])
    scene = bpy.context.scene
    names = []
    total = 0
    rerouted = []
    for frame in range(p["frame_start"], p["frame_end"] + 1, p["frame_step"]):
        scene.frame_set(frame)
        common.guard_scene(bpy, p["inDir"])
        rerouted = common.reroute_file_outputs(bpy, p["outDir"])
        common.set_engine(scene, "CYCLES", p["samples"])
        common.configure_device(bpy, scene, p["device"])
        render = scene.render
        render.resolution_x, render.resolution_y = p["resolution"]
        render.resolution_percentage = 100
        render.use_file_extension = render.use_multiview = render.use_stamp = False
        render.image_settings.file_format = "PNG"
        render.image_settings.color_depth = "8"
        name = "frame_%04d.png" % frame
        render.filepath = os.path.join(p["outDir"], name)
        bpy.ops.render.render(write_still=True)
        total += os.path.getsize(render.filepath)
        if total + MANIFEST_BYTES > MAX_TOTAL_BYTES:
            common.emit({"ok": False, "code": "output_too_large"}, 5)
        names.append(name)
    with open(os.path.join(p["outDir"], "manifest.json"), "x", encoding="utf-8") as dest:
        json.dump({"frames": names, "resolution": p["resolution"]}, dest)
    common.emit({"ok": True, "frames": len(names), "fileOutputsRerouted": rerouted})


if __name__ == "__main__":
    common.run(main)
