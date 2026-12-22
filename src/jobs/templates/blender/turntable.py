"""Orbit bundled template script: blender.turntable@1 (prompt #8624).

Run only by the Orbit compute launcher, inside the worker boundary:

  blender --factory-startup --disable-autoexec -b <in/scene.blend> \
          --python turntable.py -- <json params>

Validates params again, refuses script-bearing scene features with
unsupported_scene_feature and unresolved files with missing_assets, mutes and
reroutes compositor File Output nodes into out/, then turns the camera one
full circle around the named object and renders. Writes only
out/turntable.mp4 (MP4) or out/frame_0001.png ... (PNG_ZIP; Orbit zips the
frames it accepts after packaging, never this script). Prints one
``ORBIT_RESULT {json}`` line.
"""
import math
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import scene_guard  # noqa: E402
import template_common as common  # noqa: E402


def bounds(obj):
    from mathutils import Vector  # noqa: E402
    corners = [obj.matrix_world @ Vector(corner) for corner in obj.bound_box]
    low = Vector((min(c.x for c in corners), min(c.y for c in corners), min(c.z for c in corners)))
    high = Vector((max(c.x for c in corners), max(c.y for c in corners), max(c.z for c in corners)))
    return (low + high) / 2, max((high - low).length, 0.001)


def rig(bpy, scene, target, frames):
    """A pivot at the object's centre turns the camera a full circle, ending one step before the start."""
    centre, size = bounds(target)
    pivot = bpy.data.objects.new("OrbitTurntablePivot", None)
    scene.collection.objects.link(pivot)
    pivot.location = centre
    camera = scene.camera
    if camera is None:
        data = bpy.data.cameras.new("OrbitTurntableCamera")
        camera = bpy.data.objects.new("OrbitTurntableCamera", data)
        scene.collection.objects.link(camera)
        distance = size * 1.8
        camera.location = (centre.x, centre.y - distance, centre.z + size * 0.35)
        direction = centre - camera.location
        camera.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
        scene.camera = camera
    world = camera.matrix_world.copy()
    camera.parent = pivot
    camera.matrix_parent_inverse = pivot.matrix_world.inverted()
    camera.matrix_world = world
    scene.frame_start = 1
    scene.frame_end = frames
    pivot.rotation_euler = (0.0, 0.0, 0.0)
    pivot.keyframe_insert("rotation_euler", index=2, frame=1)
    pivot.rotation_euler = (0.0, 0.0, 2 * math.pi * (frames - 1) / frames)
    pivot.keyframe_insert("rotation_euler", index=2, frame=frames)
    action = pivot.animation_data.action if pivot.animation_data else None
    for fcurve in getattr(action, "fcurves", []) or []:
        for point in fcurve.keyframe_points:
            point.interpolation = "LINEAR"
    return camera.name


def set_video(render, target):
    settings = render.image_settings
    if hasattr(settings, "media_type"):
        try:
            settings.media_type = "VIDEO"
        except (TypeError, AttributeError):
            pass
    settings.file_format = "FFMPEG"
    render.ffmpeg.format = "MPEG4"
    render.ffmpeg.codec = "H264"
    try:
        render.ffmpeg.constant_rate_factor = "HIGH"
    except (TypeError, AttributeError):
        pass
    render.ffmpeg.audio_codec = "NONE"
    render.filepath = target


def main():
    params = common.params_from_argv(scene_guard.validate_turntable_params)
    import bpy  # noqa: E402  (only importable inside Blender)

    out_dir = params["outDir"]
    common.guard_scene(bpy, params["inDir"])
    rerouted = common.reroute_file_outputs(bpy, out_dir)
    scene = bpy.context.scene
    target = bpy.data.objects.get(params["object"])
    if target is None or bpy.context.view_layer.objects.get(params["object"]) is None:
        common.emit({"ok": False, "code": "invalid_params", "details": ["object not found in the scene"]}, 2)
    camera = rig(bpy, scene, target, params["frames"])
    common.set_engine(scene, params["engine"], params["samples"])
    devices = common.configure_device(bpy, scene, params["device"])

    render = scene.render
    render.resolution_x, render.resolution_y = params["resolution"]
    render.resolution_percentage = 100
    render.use_stamp = False
    if params["format"] == "MP4":
        target_path = os.path.join(out_dir, "turntable.mp4")
        render.use_file_extension = False
        set_video(render, target_path)
        bpy.ops.render.render(animation=True)
        written = [target_path] if os.path.isfile(target_path) else []
        outputs = ["turntable.mp4"]
    else:
        render.use_file_extension = True
        settings = render.image_settings
        if hasattr(settings, "media_type"):
            try:
                settings.media_type = "IMAGE"
            except (TypeError, AttributeError):
                pass
        settings.file_format = "PNG"
        render.filepath = os.path.join(out_dir, "frame_####")
        bpy.ops.render.render(animation=True)
        outputs = ["frame_%04d.png" % (i + 1) for i in range(params["frames"])]
        written = [name for name in outputs if os.path.isfile(os.path.join(out_dir, name))]
    if len(written) != len(outputs):
        common.emit({"ok": False, "code": "render_failed", "details": ["%d of %d outputs were written" % (len(written), len(outputs))]}, 5)
    common.emit({"ok": True, "output": outputs[0] if len(outputs) == 1 else "frames", "frames": params["frames"], "camera": camera,
                 "engine": scene.render.engine, "device": params["device"], "devices": devices,
                 "fileOutputsRerouted": rerouted, "blenderVersion": bpy.app.version_string})


if __name__ == "__main__":
    common.run(main)
