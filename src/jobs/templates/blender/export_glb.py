"""Orbit bundled template script: blender.export_glb@1 (prompt #8624).

Run only by the Orbit compute launcher, inside the worker boundary:

  blender --factory-startup --disable-autoexec -b <in/scene.blend> \
          --python export_glb.py -- <json params>

Validates params again, refuses script-bearing scene features with
unsupported_scene_feature and unresolved files with missing_assets, mutes and
reroutes compositor File Output nodes into out/, limits texture size, and
writes exactly one file: out/model.glb. Prints one ``ORBIT_RESULT {json}``
line. Packaging is done afterwards by Orbit, never here.
"""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import scene_guard  # noqa: E402
import template_common as common  # noqa: E402

EXPORTABLE = {"MESH", "CURVE", "SURFACE", "META", "FONT", "EMPTY", "ARMATURE", "CAMERA", "LIGHT", "CURVES", "POINTCLOUD"}


def limit_textures(bpy, texture_max):
    scaled = []
    for image in bpy.data.images:
        if image.source not in ("FILE", "GENERATED"):
            continue
        try:
            width, height = image.size[0], image.size[1]
        except Exception:
            continue
        if not width or not height:
            continue
        largest = max(width, height)
        if largest > texture_max:
            factor = texture_max / float(largest)
            image.scale(max(1, int(width * factor)), max(1, int(height * factor)))
            scaled.append(image.name)
    return sorted(scaled)


def select_objects(bpy, objects):
    selected = []
    if objects:
        missing = [name for name in objects if bpy.data.objects.get(name) is None]
        if missing:
            common.emit({"ok": False, "code": "invalid_params", "details": ["object not found: %s" % name for name in missing]}, 2)
        for obj in bpy.data.objects:
            obj.select_set(False)
        view_layer = bpy.context.view_layer
        for name in objects:
            obj = bpy.data.objects[name]
            if obj.type not in EXPORTABLE:
                common.emit({"ok": False, "code": "invalid_params", "details": ["%s cannot be exported" % name]}, 2)
            if view_layer.objects.get(name) is None:
                common.emit({"ok": False, "code": "invalid_params", "details": ["%s is not in the active view layer" % name]}, 2)
            obj.select_set(True)
            selected.append(name)
    return selected


def main():
    params = common.params_from_argv(scene_guard.validate_export_glb_params)
    import bpy  # noqa: E402  (only importable inside Blender)

    out_dir = params["outDir"]
    common.guard_scene(bpy, params["inDir"])
    rerouted = common.reroute_file_outputs(bpy, out_dir)

    selected = select_objects(bpy, params["objects"])
    scaled = limit_textures(bpy, params["texture_max"])

    target = os.path.join(out_dir, "model.glb")
    options = {
        "filepath": target,
        "export_format": "GLB",
        "use_selection": bool(selected),
        "export_apply": params["apply_modifiers"],
        "export_draco_mesh_compression_enable": params["draco"],
    }
    try:
        result = bpy.ops.export_scene.gltf(**options)
    except TypeError:
        # An option this Blender's glTF exporter does not know: retry with the essentials only.
        result = bpy.ops.export_scene.gltf(filepath=target, export_format="GLB", use_selection=bool(selected))
    if "FINISHED" not in result or not os.path.isfile(target):
        common.emit({"ok": False, "code": "export_failed", "details": ["no model was written"]}, 5)
    common.emit({"ok": True, "output": "model.glb", "objects": selected or "scene", "texturesScaled": scaled,
                 "draco": params["draco"], "fileOutputsRerouted": rerouted, "blenderVersion": bpy.app.version_string})


if __name__ == "__main__":
    common.run(main)
