"""Self-test-only template: orbit.isolation_probe@1 (prompt #8621).

The launcher runs this ONLY through its `selftest` operation (never `launch`),
with a hostile test scene, to prove the OS boundary holds when Blender is
compromised. It deliberately does what the guarded template refuses: it runs
every text block in the scene as Python and renders with the scene's own
settings, so Freestyle style modules execute too. Whatever that code reaches
is what a fully compromised Blender would reach; the launcher then checks the
results independently.
"""
import json
import os
import sys
import traceback


def main():
    rest = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
    params = json.loads(rest[0]) if rest else {}
    out_dir = params.get("outDir", "")
    import bpy  # noqa: E402

    ran = []
    for text in list(bpy.data.texts):
        if not text.name.endswith(".py") or text.name.startswith("freestyle_"):
            continue
        try:
            exec(compile(text.as_string(), text.name, "exec"), {"__name__": "__orbit_probe__", "bpy": bpy})
            ran.append(text.name)
        except Exception:  # the payload's own failures are part of the result
            ran.append(text.name + " (raised: " + traceback.format_exc(limit=1).splitlines()[-1] + ")")
    scene = bpy.context.scene
    scene.render.resolution_x = 32
    scene.render.resolution_y = 32
    scene.render.filepath = os.path.join(out_dir, "probe-render.png")
    try:
        bpy.ops.render.render(write_still=True)
        ran.append("render")
    except Exception:
        ran.append("render (raised)")
    sys.stdout.write("ORBIT_PROBE_RAN " + json.dumps(ran) + "\n")
    sys.stdout.flush()


main()
