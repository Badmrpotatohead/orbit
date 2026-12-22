"""Unit tests for src/jobs/templates/blender/scene_guard.py (prompt #8621).

Plain Python with fake Blender data; run by tests/compute-template-8621.test.mjs:
    python -I tests/compute-isolation/test_scene_guard.py
"""
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "src", "jobs", "templates", "blender"))
import scene_guard  # noqa: E402


class Obj(object):
    def __init__(self, **kw):
        self.__dict__.update(kw)


def data(**kw):
    base = dict(scenes=[], objects=[], materials=[], worlds=[], lights=[], textures=[], linestyles=[],
                node_groups=[], texts=[], libraries=[], meshes=[], shape_keys=[])
    base.update(kw)
    return Obj(**base)


def scene(name="Scene", freestyle=False, compositor=None):
    return Obj(name=name, render=Obj(use_freestyle=freestyle), node_tree=compositor, animation_data=None)


COLLECTIONS = ["scenes", "objects", "materials", "worlds", "lights", "textures", "node_groups", "meshes", "shape_keys"]


class ScanTests(unittest.TestCase):
    def test_clean_scene_has_no_issues(self):
        d = data(scenes=[scene()], objects=[Obj(name="Cube", animation_data=None)],
                 texts=[Obj(name="notes.txt", use_module=False)])
        self.assertEqual(scene_guard.scan(d, COLLECTIONS), [])

    def test_freestyle_is_refused(self):
        d = data(scenes=[scene(freestyle=True)])
        self.assertEqual(scene_guard.scan(d, COLLECTIONS), ["freestyle (scene 'Scene')"])

    def test_scripted_driver_is_refused_wherever_it_lives(self):
        scripted = Obj(driver=Obj(type="SCRIPTED"))
        averaged = Obj(driver=Obj(type="AVERAGE"))
        obj = Obj(name="Cube", animation_data=Obj(drivers=[averaged, scripted]))
        embedded_tree = Obj(nodes=[], animation_data=Obj(drivers=[scripted]))
        mat = Obj(name="Mat", animation_data=None, node_tree=embedded_tree)
        key = Obj(name="Key", animation_data=Obj(drivers=[scripted]))
        issues = scene_guard.scan(data(objects=[obj], materials=[mat], shape_keys=[key]), COLLECTIONS)
        self.assertIn("scripted driver (objects 'Cube')", issues)
        self.assertIn("scripted driver (materials node tree '?')", issues)
        self.assertIn("scripted driver (shape_keys 'Key')", issues)

    def test_osl_script_node_is_refused_in_materials_groups_and_worlds(self):
        osl = Obj(bl_idname="ShaderNodeScript")
        ok = Obj(bl_idname="ShaderNodeBsdfPrincipled")
        issues = scene_guard.scan(data(
            materials=[Obj(name="M", animation_data=None, node_tree=Obj(nodes=[ok, osl], animation_data=None))],
            node_groups=[Obj(name="G", animation_data=None, nodes=[osl])],
            worlds=[Obj(name="W", animation_data=None, node_tree=Obj(nodes=[osl], animation_data=None))]), COLLECTIONS)
        self.assertEqual(issues, ["OSL script node (material 'M')", "OSL script node (node group 'G')",
                                  "OSL script node (world 'W')"])

    def test_registered_text_block_and_library_are_refused(self):
        issues = scene_guard.scan(data(texts=[Obj(name="run_me.py", use_module=True), Obj(name="ok.py", use_module=False)],
                                       libraries=[Obj(name="other.blend")]), COLLECTIONS)
        self.assertEqual(issues, ["linked library 'other.blend'", "registered text block 'run_me.py'"])

    def test_every_issue_is_reported_together(self):
        issues = scene_guard.scan(data(scenes=[scene(freestyle=True)], texts=[Obj(name="a.py", use_module=True)],
                                       node_groups=[Obj(name="G", animation_data=None, nodes=[Obj(bl_idname="ShaderNodeScript")])]),
                                  COLLECTIONS)
        self.assertEqual(len(issues), 3)

    def test_file_output_nodes_are_found_in_compositor_and_groups(self):
        fo = Obj(bl_idname="CompositorNodeOutputFile")
        d = data(scenes=[scene(compositor=Obj(nodes=[fo]))], node_groups=[Obj(name="G", nodes=[fo])])
        self.assertEqual([label for label, _ in scene_guard.file_output_nodes(d)],
                         ["node group 'G'", "scene 'Scene' compositor"])


class ParamTests(unittest.TestCase):
    def good(self, **kw):
        p = {"frame": 1, "engine": "CYCLES", "samples": 64, "resolution": [1920, 1080], "format": "PNG",
             "outDir": "C:\\jobs\\j\\out", "inDir": "C:\\jobs\\j\\in"}
        p.update(kw)
        return p

    def test_valid_params_normalize(self):
        out = scene_guard.validate_params(self.good(device="OPTIX", camera="Cam 1"))
        self.assertEqual(out["device"], "OPTIX")
        self.assertEqual(out["camera"], "Cam 1")
        self.assertFalse(out["probe"])

    def test_limits_and_unknown_keys_are_refused(self):
        bad = [self.good(samples=4097), self.good(samples=True), self.good(resolution=[7681, 10]),
               self.good(resolution=[10, 4321]), self.good(format="TIFF"), self.good(engine="WORKBENCH"),
               self.good(device="METAL"), self.good(script="x.py"), self.good(camera="../x"), self.good(outDir="")]
        for params in bad:
            with self.assertRaises(scene_guard.GuardError, msg=repr(params)):
                scene_guard.validate_params(params)

    def test_is_inside(self):
        self.assertTrue(scene_guard.is_inside("C:\\jobs\\j\\in\\tex\\a.png", "C:\\Jobs\\J\\in"))
        self.assertFalse(scene_guard.is_inside("C:\\jobs\\j\\input\\a.png", "C:\\jobs\\j\\in"))
        self.assertFalse(scene_guard.is_inside("C:\\Users\\owner\\a.png", "C:\\jobs\\j\\in"))


if __name__ == "__main__":
    unittest.main()
