"""Fixed, single-file FBX, USDZ and OBJ export inside the compute launcher."""
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import export_glb
import scene_guard
import template_common as common


def validate(params):
    if not isinstance(params, dict) or params.get("format") not in ("fbx", "usd", "obj"):
        raise scene_guard.GuardError("invalid_params", ["format must be fbx, usd or obj"])
    options = params.copy()
    fmt = options.pop("format")
    if "draco" in options or any(options[k] is None for k in options):
        raise scene_guard.GuardError("invalid_params", ["invalid model export option"])
    out = scene_guard.validate_export_glb_params(options)
    del out["draco"]
    if out["objects"]:
        names = out["objects"]
        if len(set(names)) != len(names) or not all(name.isascii() for name in names):
            raise scene_guard.GuardError("invalid_params", ["expected unique ASCII object names"])
        out["objects"] = sorted(names)
    out["format"] = fmt
    return out


def main():
    p = common.params_from_argv(validate)
    import bpy

    common.guard_scene(bpy, p["inDir"])
    rerouted = common.reroute_file_outputs(bpy, p["outDir"])
    selected = export_glb.select_objects(bpy, p["objects"])
    scaled = export_glb.limit_textures(bpy, p["texture_max"])
    # The FBX exporter reads backing bytes for embedded images.
    for name in scaled:
        bpy.data.images[name].pack()

    fmt = p["format"]
    name = "model." + ("usdz" if fmt == "usd" else fmt)
    path = os.path.join(p["outDir"], name)
    if fmt == "fbx":
        result = bpy.ops.export_scene.fbx(filepath=path, use_selection=bool(selected),
                                          use_mesh_modifiers=p["apply_modifiers"], bake_anim=False,
                                          path_mode="COPY", embed_textures=True)
    elif fmt == "obj":
        result = bpy.ops.wm.obj_export(filepath=path, export_selected_objects=bool(selected),
                                       apply_modifiers=p["apply_modifiers"], export_materials=False)
    else:
        # USD evaluates modifiers without an apply_modifiers switch. Only this
        # transient scene is edited; the input blend is never saved.
        if not p["apply_modifiers"]:
            for obj in bpy.context.scene.objects:
                for modifier in obj.modifiers:
                    modifier.show_render = False
        result = bpy.ops.wm.usd_export(filepath=path, selected_objects_only=bool(selected),
                                       evaluation_mode="RENDER")
    if "FINISHED" not in result or not os.path.isfile(path) or os.listdir(p["outDir"]) != [name]:
        common.emit({"ok": False, "code": "export_failed", "details": ["expected only " + name]}, 5)
    common.emit({"ok": True, "output": name, "objects": selected or "scene", "texturesScaled": scaled,
                 "fileOutputsRerouted": rerouted, "blenderVersion": bpy.app.version_string})


if __name__ == "__main__":
    common.run(main)
