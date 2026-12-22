"""Render display-transformed RGB tiles in one Blender session, then encode one PNG."""
import json
import math
import os
import struct
import sys
import tempfile
import zlib

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import scene_guard
import template_common as common


def invalid(message):
    raise scene_guard.GuardError("invalid_params", [message])


def validate(p):
    if not isinstance(p, dict) or p.get("source") not in ("frames", "cameras"):
        invalid("source must be cameras or frames")
    source = p["source"]
    if p.keys() - {"source", source, "resolution", "samples", "device", "inDir", "outDir"}:
        invalid("unexpected contact sheet parameters")
    items = p.get(source)
    if not isinstance(items, list) or not 1 <= len(items) <= 16:
        invalid("expected 1 to 16 tiles")
    for item in items:
        if source == "frames":
            scene_guard._int_in(item, -1048574, 1048574, "frame")
        elif not isinstance(item, str) or not item.isascii():
            invalid("invalid camera name")
        else:
            scene_guard._object_name(item, "camera")
    resolution = p.get("resolution")
    if not isinstance(resolution, list) or len(resolution) != 2:
        invalid("expected width and height")
    for size in resolution:
        scene_guard._int_in(size, 4, 1024, "tile size")
    scene_guard._int_in(p.get("samples"), 1, 64, "samples")
    device = p.get("device", "CPU")
    if not isinstance(device, str) or device not in scene_guard.DEVICES:
        invalid("unsupported device")
    return scene_guard._dirs(p, dict(p, device=device))


def copy_tile(path, sheet, stride, x, y, width, height):
    # Blender's raw RGB Targa stores BGR pixels, normally bottom row first.
    with open(path, "rb") as tile:
        header = tile.read(18)
        if (len(header) != 18 or header[1:3] != bytes((0, 2)) or
                struct.unpack_from("<HHB", header, 12) != (width, height, 24) or header[17] & 0x10):
            raise ValueError("unexpected rendered tile")
        tile.seek(header[0], 1)
        for row in range(height):
            bgr = tile.read(width * 3)
            if len(bgr) != width * 3:
                raise ValueError("incomplete rendered tile")
            dest_y = y + (row if header[17] & 0x20 else height - 1 - row)
            start = dest_y * stride + 1 + x * 3
            for channel in range(3):
                sheet[start + channel:start + width * 3:3] = bgr[2-channel::3]


def write_png(path, sheet, width, height):
    def chunk(dest, kind, data):
        dest.write(struct.pack(">I", len(data)))
        dest.write(kind)
        dest.write(data)
        dest.write(struct.pack(">I", zlib.crc32(data, zlib.crc32(kind))))
    with open(path, "xb") as dest:
        dest.write(bytes.fromhex("89504e470d0a1a0a"))
        chunk(dest, b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0))
        chunk(dest, b"IDAT", zlib.compress(sheet))
        chunk(dest, b"IEND", b"")


def main():
    p = common.params_from_argv(validate)
    import bpy

    common.guard_scene(bpy, p["inDir"])
    scene = bpy.context.scene
    items = p[p["source"]]
    width, height = p["resolution"]
    cols = math.ceil(math.sqrt(len(items)))
    rows = math.ceil(len(items) / cols)
    stride = 1 + 3 * cols * width  # PNG filter byte before every scanline.
    sheet = bytearray(rows * height * stride)
    tiles = []
    with tempfile.TemporaryDirectory(dir=p["outDir"]) as scratch:
        for i, item in enumerate(items):
            if p["source"] == "frames":
                scene.frame_set(item)
            else:
                camera = scene.objects.get(item)
                if camera is None or camera.type != "CAMERA":
                    common.emit({"ok": False, "code": "invalid_params", "details": ["camera not found: " + item]}, 2)
                scene.camera = camera
            common.guard_scene(bpy, p["inDir"])
            rerouted = common.reroute_file_outputs(bpy, p["outDir"])
            common.set_engine(scene, "CYCLES", p["samples"])
            scene.cycles.use_layer_samples = "IGNORE"
            common.configure_device(bpy, scene, p["device"])
            render = scene.render
            render.resolution_x, render.resolution_y = width, height
            render.resolution_percentage = 100
            render.use_stamp = render.use_border = render.use_multiview = render.use_file_extension = False
            render.use_sequencer = render.use_compositing = False
            render.image_settings.file_format = "TARGA_RAW"
            render.image_settings.color_mode = "RGB"
            render.filepath = os.path.join(scratch, "tile.tga")
            bpy.ops.render.render(write_still=True)
            x, y = (i % cols) * width, (i // cols) * height
            copy_tile(render.filepath, sheet, stride, x, y, width, height)
            tiles.append({"camera" if p["source"] == "cameras" else "frame": item, "x": x, "y": y})
    write_png(os.path.join(p["outDir"], "sheet.png"), sheet, cols * width, rows * height)
    with open(os.path.join(p["outDir"], "manifest.json"), "x", encoding="utf-8") as dest:
        json.dump({"source": p["source"], "tileResolution": p["resolution"], "columns": cols,
                   "rows": rows, "origin": "top-left", "tiles": tiles}, dest)
    common.emit({"ok": True, "fileOutputsRerouted": rerouted})


if __name__ == "__main__":
    common.run(main)
