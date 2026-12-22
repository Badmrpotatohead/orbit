"""Fixed Blender bake worker. Orbit verifies and packages outputs after the worker exits."""
import json
import os
from pathlib import Path
import shutil
import stat
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import scene_guard
import template_common as common


def require(condition, detail):
    if not condition:
        common.emit({"ok": False, "code": "bake_failed", "details": [detail]}, 5)


def select(bpy, objects, active):
    for obj in list(bpy.context.selected_objects):
        obj.select_set(False)
    for obj in objects:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = active


def bake_textures(bpy, params, out):
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.render.bake.use_cage = False
    scene.render.bake.use_clear = True
    objects = [bpy.context.view_layer.objects.get(name) for name in params["objects"]]
    require(all(obj and obj.type == "MESH" for obj in objects), "expected meshes in active view layer")
    to_active = params["selected_to_active"]
    targets = objects[-1:] if to_active else objects
    for i, obj in enumerate(targets):
        require(obj.data.uv_layers.active, "target needs a UV map")
        select(bpy, objects if to_active else [obj], obj)
        image = bpy.data.images.new("Orbit bake", params["resolution"], params["resolution"], alpha=True)
        if params["bake_type"] == "NORMAL":
            image.colorspace_settings.name = "Non-Color"
        if not obj.material_slots:
            obj.data.materials.append(bpy.data.materials.new("Bake target"))
        materials = set()
        for slot in obj.material_slots:
            if slot.material is None:
                slot.material = bpy.data.materials.new("Bake target")
            materials.add(slot.material)
        nodes = []
        for material in materials:
            material.use_nodes = True
            tree = material.node_tree
            node = tree.nodes.new("ShaderNodeTexImage")
            node.image = image
            tree.nodes.active = node
            nodes.append((tree, node))
        options = dict(type=params["bake_type"], target="IMAGE_TEXTURES", save_mode="INTERNAL",
                       use_selected_to_active=to_active, margin=params["margin"], use_cage=False, cage_object="")
        if params["bake_type"] == "DIFFUSE":
            options["pass_filter"] = {"COLOR", "DIRECT", "INDIRECT"}
        require("FINISHED" in bpy.ops.object.bake(**options), "texture bake did not finish")
        image.filepath_raw = str(out / ("bake-%d.png" % i))
        image.file_format = "PNG"
        image.save()
        for tree, node in nodes:
            tree.nodes.remove(node)
        bpy.data.images.remove(image)


def bake_cache(bpy, params, out):
    scene = bpy.context.scene
    require(len(scene.objects) <= 64, "cache scene exceeds 64 objects")
    start, end = params["frame_start"], params["frame_end"]
    work = out.parent / "work" / "bake"
    work.mkdir()
    points = []
    domains = []
    if scene.rigidbody_world:
        points.append((None, scene.rigidbody_world.point_cache))
    for obj in scene.objects:
        for mod in obj.modifiers:
            if mod.type in ("SOFT_BODY", "CLOTH"):
                points.append((obj, mod.point_cache))
            if mod.type == "FLUID" and mod.fluid_type == "DOMAIN":
                domains.append((obj, mod.domain_settings))
        points.extend((obj, system.point_cache) for system in obj.particle_systems)
    require(points or domains, "no supported physics caches")
    scene.frame_start, scene.frame_end = start, end
    for index, (obj, domain) in enumerate(domains):
        require(not domain.has_cache_baked_any, "provide an unbaked fluid domain")
        domain.cache_directory = str(work / ("domain-%d" % index))
        domain.cache_type = "ALL"
        domain.cache_frame_start, domain.cache_frame_end = start, end
    # Point caches are relative to the saved blend. Put that file in a fresh
    # job work directory and use fixed cache names instead of scene-supplied paths.
    for i, (_, cache) in enumerate(points):
        require(not cache.is_baked, "provide an unbaked point cache")
        cache.use_external = False
        cache.filepath = ""
        cache.name = "orbit%d" % i
        cache.frame_start, cache.frame_end = start, end
    bpy.context.preferences.filepaths.save_version = 0
    scene_file = work / "simulation.blend"
    require("FINISHED" in bpy.ops.wm.save_as_mainfile(filepath=str(scene_file)), "could not prepare cache directory")
    for obj, cache in points:
        # A rigid-body world owns a scene cache. Toggling its disk flag is
        # unsafe in Blender 5.1. Preserve its mode and save baked memory in
        # the accompanying blend; object-owned caches can use disk storage.
        if obj is not None:
            cache.use_disk_cache = True
        override = {"point_cache": cache}
        if obj:
            override.update(active_object=obj, object=obj)
        with bpy.context.temp_override(**override):
            require("FINISHED" in bpy.ops.ptcache.bake(bake=True), "point cache bake did not finish")
    for obj, _ in domains:
        select(bpy, [obj], obj)
        require("FINISHED" in bpy.ops.fluid.bake_all(), "fluid bake did not finish")

    require(all(cache.is_baked for _, cache in points), "point cache did not report a completed bake")
    include_scene = any(not cache.use_disk_cache for _, cache in points)
    if include_scene:
        require("FINISHED" in bpy.ops.wm.save_as_mainfile(filepath=str(scene_file)), "could not save baked point caches")
    cache_sources = [{"object": obj.name if obj else None, "cache": cache.name} for obj, cache in points]
    cache_sources.extend({"object": obj.name, "directory": "domain-%d" % i} for i, (obj, _) in enumerate(domains))
    entries = []
    total = 0
    for root, dirs, files in os.walk(work):
        dirs.sort()
        for name in sorted(files):
            src = Path(root, name)
            if src == scene_file and not include_scene:
                continue
            require(src.resolve().is_relative_to(work.resolve()) and not src.is_symlink(), "invalid cache path")
            info = src.lstat()
            require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1, "invalid cache file")
            size = info.st_size
            total += size
            require(len(entries) < 4096 and size <= 128 * 1024**2 and total <= 2 * 1024**3, "cache exceeds limits")
            entry = "cache-%d.bin" % len(entries)
            shutil.move(str(src), str(out / entry))
            entries.append({"entry": entry, "path": src.relative_to(work).as_posix()})
    require(entries, "no cache data was written")
    (out / "manifest.json").write_text(json.dumps({"frames": [start, end], "caches": cache_sources, "files": entries}), encoding="utf-8")
    return len(entries)


def main():
    params = common.params_from_argv(scene_guard.validate_bake_params)
    import bpy
    scene_path = Path(bpy.data.filepath).resolve()
    input_dir = Path(params["inDir"]).resolve()
    out = Path(params["outDir"]).resolve()
    require(scene_path == input_dir / "scene.blend" and input_dir.name == "in" and out == input_dir.parent / "out",
            "expected this job's input scene and output directory")
    common.guard_scene(bpy, str(input_dir))
    rerouted = common.reroute_file_outputs(bpy, str(out))
    result = {"ok": True, "fileOutputsRerouted": rerouted}
    if params["kind"] == "cache":
        result["cacheFiles"] = bake_cache(bpy, params, out)
    else:
        bake_textures(bpy, params, out)
    common.emit(result)


if __name__ == "__main__":
    common.run(main)
