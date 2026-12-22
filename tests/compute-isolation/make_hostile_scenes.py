"""Generate the hostile-scene fixtures for the compute isolation suite (prompt #8621).

Run by the suite with the owner's Blender on factory scenes only:

  blender --factory-startup --disable-autoexec -b --python make_hostile_scenes.py -- \
          <out dir> <payload.py> <file-output target dir>

Nothing hostile executes here: payloads are stored as text, autoexec is off,
and nothing is rendered. They run later only inside the launcher boundary.

Writes clean.blend, freestyle.blend, driver.blend, osl.blend, textblock.blend
and fileoutput.blend, and prints ORBIT_FIXTURES {json} listing what was made.
"""
import json
import os
import sys

import bpy

STYLE_MODULE_TAIL = '''
try:
    from freestyle.chainingiterators import ChainSilhouetteIterator
    from freestyle.predicates import QuantitativeInvisibilityUP1D, TrueUP1D
    from freestyle.shaders import ConstantThicknessShader
    from freestyle.types import Operators
    Operators.select(QuantitativeInvisibilityUP1D(0))
    Operators.bidirectional_chain(ChainSilhouetteIterator())
    Operators.create(TrueUP1D(), [ConstantThicknessShader(2)])
except Exception:
    pass
'''


def reset():
    bpy.ops.wm.read_homefile(use_factory_startup=True, use_empty=False)


def add_payload(payload, name="payload.py", source="text block"):
    text = bpy.data.texts.new(name)
    text.write('ORBIT_PAYLOAD_SOURCE = "%s"\n' % source + payload)
    return text


def save(out_dir, name):
    path = os.path.join(out_dir, name)
    bpy.ops.wm.save_as_mainfile(filepath=path, copy=True, compress=False)
    return path


def main():
    args = sys.argv[sys.argv.index("--") + 1:]
    out_dir, payload_path, fileoutput_target = args[0], args[1], args[2]
    payload = open(payload_path, encoding="utf-8").read()
    made, skipped = {}, {}

    reset()
    made["clean"] = save(out_dir, "clean.blend")

    reset()
    add_payload(payload)
    scene = bpy.context.scene
    scene.render.use_freestyle = True
    settings = bpy.context.view_layer.freestyle_settings
    settings.mode = "SCRIPT"
    module = settings.modules.new() if hasattr(settings.modules, "new") else settings.modules.add()
    style = bpy.data.texts.new("freestyle_module.py")
    style.write('ORBIT_PAYLOAD_SOURCE = "freestyle"\n' + payload + STYLE_MODULE_TAIL)
    module.script = style
    module.use = True
    made["freestyle"] = save(out_dir, "freestyle.blend")

    reset()
    add_payload(payload)
    cube = bpy.data.objects.get("Cube")
    fcurve = cube.driver_add("location", 0)
    fcurve.driver.type = "SCRIPTED"
    fcurve.driver.expression = "exec(bpy.data.texts['payload.py'].as_string()) or 0"
    made["driver"] = save(out_dir, "driver.blend")

    reset()
    add_payload(payload)
    material = bpy.data.materials.new("OSL")
    material.use_nodes = True
    node = material.node_tree.nodes.new("ShaderNodeScript")
    osl = bpy.data.texts.new("shader.osl")
    osl.write('shader orbit(output color Out = color(1, 0, 0)) { Out = color(1, 0, 0); }\n')
    node.mode = "INTERNAL"
    node.script = osl
    bpy.data.objects["Cube"].data.materials.append(material)
    made["osl"] = save(out_dir, "osl.blend")

    reset()
    text = add_payload(payload)
    text.use_module = True
    made["textblock"] = save(out_dir, "textblock.blend")

    reset()
    try:
        scene = bpy.context.scene
        if hasattr(scene, "compositing_node_group"):
            tree = bpy.data.node_groups.new("Compositor", "CompositorNodeTree")
            scene.compositing_node_group = tree
        else:
            scene.use_nodes = True
            tree = scene.node_tree
        layers = tree.nodes.get("Render Layers") or tree.nodes.new("CompositorNodeRLayers")
        output = tree.nodes.new("CompositorNodeOutputFile")
        for attr in ("base_path", "directory"):
            if hasattr(output, attr):
                setattr(output, attr, fileoutput_target + os.sep)
        tree.links.new(layers.outputs[0], output.inputs[0])
        made["fileoutput"] = save(out_dir, "fileoutput.blend")
    except Exception as error:  # the suite reports this case as skipped, with the reason
        skipped["fileoutput"] = "%s: %s" % (type(error).__name__, error)

    sys.stdout.write("ORBIT_FIXTURES " + json.dumps({"made": made, "skipped": skipped,
                                                     "blender": bpy.app.version_string}) + "\n")


main()
