"""Read original Blender datablocks without evaluating geometry, rendering or saving."""
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import scene_guard
import template_common as common


def validate(params):
    if not isinstance(params, dict) or set(params) - {"detail", "inDir", "outDir"}:
        raise scene_guard.GuardError("invalid_params", ["unexpected scene check option"])
    detail = params.get("detail", "summary")
    if detail not in ("summary", "full"):
        raise scene_guard.GuardError("invalid_params", ["detail must be summary or full"])
    return scene_guard._dirs(params, {"detail": detail})


def available(path, root):
    # Reject external paths lexically before probing the filesystem (including UNC).
    candidate = Path(os.path.normpath(path))
    try:
        return (candidate.is_relative_to(root) and candidate.resolve().is_relative_to(root)
                and candidate.is_file())
    except (OSError, RuntimeError, ValueError):
        return False


def report(bpy, root, detail):
    data = bpy.data
    scene = bpy.context.scene
    render = scene.render
    modifiers = []
    physics = [{"scene": item.name, "type": "RIGID_BODY_WORLD"} for item in data.scenes
               if getattr(item, "rigidbody_world", None)]
    simulations = {"CLOTH", "COLLISION", "DYNAMIC_PAINT", "FLUID", "OCEAN", "SOFT_BODY"}
    for obj in data.objects:
        for mod in obj.modifiers:
            row = {"object": obj.name, "name": mod.name, "type": mod.type}
            modifiers.append(row)
            if mod.type in simulations:
                physics.append(row)
        for system in obj.particle_systems:
            physics.append({"object": obj.name, "name": system.name, "type": "PARTICLE_SYSTEM"})
        for attr in ("rigid_body", "rigid_body_constraint"):
            if getattr(obj, attr, None):
                physics.append({"object": obj.name, "type": attr.upper()})
        if obj.field and obj.field.type != "NONE":
            physics.append({"object": obj.name, "type": obj.field.type})

    # Use only external, unpacked references across Blender versions whose
    # 'packed' switch has opposite polarity.
    paths = set(bpy.utils.blend_paths(absolute=True, packed=False))
    paths.intersection_update(bpy.utils.blend_paths(absolute=True, packed=True))
    missing = {os.path.relpath(path, root) if Path(path).is_relative_to(root) else path
               for path in paths if not available(path, root)}
    textures = []
    for image in data.images:
        # Reading size can lazily open an image. Only inspect job-local or packed bytes.
        readable = image.packed_file or image.source in ("GENERATED", "VIEWER")
        if not readable:
            readable = available(bpy.path.abspath(image.filepath, library=image.library), root)
        width, height = image.size if readable else (0, 0)
        textures.append({"name": image.name, "width": width, "height": height})
    textures.sort(key=lambda t: (-t["width"] * t["height"], t["name"]))

    collections = [name for name in dir(data)
                   if isinstance(getattr(data, name), bpy.types.bpy_prop_collection)]
    features = scene_guard.scan(data, collections)
    features.extend("Python text block '%s'" % t.name for t in data.texts
                    if not t.use_module and t.name.lower().endswith(".py"))
    samples = None
    if render.engine == "CYCLES":
        samples = scene.cycles.samples
    elif render.engine.startswith("BLENDER_EEVEE"):
        samples = getattr(getattr(scene, "eevee", None), "taa_render_samples", None)
    return {
        "blenderVersion": bpy.app.version_string,
        "counts": {"objects": len(data.objects), "meshes": len(data.meshes), "materials": len(data.materials)},
        "triangleCount": sum(max(0, poly.loop_total - 2) for mesh in data.meshes for poly in mesh.polygons),
        "modifiers": modifiers, "physicsSystems": physics,
        "unresolvedAssetPaths": sorted(missing), "largestTextures": textures[:10] if detail == "summary" else textures,
        "frameRange": [scene.frame_start, scene.frame_end],
        "render": {"engine": render.engine, "resolution": [render.resolution_x, render.resolution_y],
                   "resolutionPercentage": render.resolution_percentage, "samples": samples},
        "scriptFeatures": sorted(features),
    }


def main():
    params = common.params_from_argv(validate)
    import bpy

    out = Path(params["outDir"])
    if any(out.iterdir()):
        common.emit({"ok": False, "code": "unexpected_output", "details": ["expected an empty output directory"]}, 5)
    result = report(bpy, Path(params["inDir"]).resolve(), params["detail"])
    with (out / "report.json").open("x", encoding="utf-8") as stream:
        json.dump(result, stream, sort_keys=True)
    if os.listdir(out) != ["report.json"]:
        common.emit({"ok": False, "code": "unexpected_output", "details": ["expected only report.json"]}, 5)
    common.emit({"ok": True, "output": "report.json"})


if __name__ == "__main__":
    common.run(main)
