"""Run with python -B tests/compute-isolation/test_unreal_archive.py."""
from pathlib import Path
import runpy
import tempfile
import unittest
import zipfile

unpack = runpy.run_path(str(Path(__file__).resolve().parents[2] / "src/jobs/templates/unreal_frame.py"))["unpack"]


class ArchiveTests(unittest.TestCase):
    def check_archive(self, names, compressed=False):
        with tempfile.TemporaryDirectory() as scratch:
            root = Path(scratch)
            archive = root / "content.zip"
            with zipfile.ZipFile(archive, "w", compression=zipfile.ZIP_DEFLATED if compressed else zipfile.ZIP_STORED) as z:
                for name in names:
                    z.writestr(name, b"asset")
            unpack(archive, root / "Content")
            for name in names:
                self.assertEqual((root / "Content" / name).read_bytes(), b"asset")

    def test_assets(self):
        self.check_archive(["Maps/Tempest.umap", "Score/Music.uasset", "Water/Surface.ubulk"])

    def test_refusals(self):
        for name in ["../x.uasset", "/x.umap", "C:/x.umap", "CON.uasset", "NUL/A.umap",
                     "x:alt.uasset", "Python/init_unreal.py", "Plugin.dll", "User.uproject", "Config/DefaultEngine.ini"]:
            with self.subTest(name=name), self.assertRaises(ValueError):
                self.check_archive([name])
        with self.assertRaises(ValueError):
            self.check_archive(["Scene.uasset", "scene.uasset"])
        with self.assertRaises(ValueError):
            self.check_archive(["Scene.uasset"], compressed=True)


if __name__ == "__main__":
    unittest.main()
