"""Offline WOFF2/GSUB coverage check. Requires fonttools and brotli in Python."""
from pathlib import Path
import re
from fontTools.ttLib import TTFont

ROOT = Path(__file__).resolve().parent.parent
expected_axes = {
    "outlined": {"FILL": (0, 0, 1), "wght": (100, 400, 700)},
    "rounded": {
        "FILL": (0, 0, 1), "GRAD": (-50, 0, 200),
        "opsz": (20, 24, 48), "wght": (100, 400, 700),
    },
}
used = set()
for directory in ["src", "electron", "defaults/plugins"]:
    for path in (ROOT / directory).rglob("*"):
        if path.suffix not in {".html", ".js", ".mjs"}:
            continue
        source = path.read_text(encoding="utf-8")
        used.update(re.findall(
            r'<(?:span|i)\b[^>]*\bclass=[^>]*material-symbols-(?:outlined|rounded)[^>]*>([a-z0-9_]+)</',
            source,
        ))
assert used, "no UI icon literals found"
# #8119 — bundled plugins' sidebar icons (manifest panel.icon) render through
# the same subset font, so their Material names must be covered too.
import json
for manifest in (ROOT / "defaults/plugins").glob("*/manifest.json"):
    icon = (json.loads(manifest.read_text(encoding="utf-8")).get("panel") or {}).get("icon")
    if isinstance(icon, str) and re.fullmatch(r"[a-z0-9_]+", icon):
        used.add(icon)
used.add("extension")  # /api/plugins/panels default when a plugin declares no icon

for style, expected in expected_axes.items():
    files = list((ROOT / "vendor/fonts").glob(f"material-symbols-{style}-*.woff2"))
    assert len(files) == 1, files
    font = TTFont(files[0])
    axes = {a.axisTag: (a.minValue, a.defaultValue, a.maxValue) for a in font["fvar"].axes}
    assert axes == expected, axes
    reverse = {glyph: chr(code) for code, glyph in font.getBestCmap().items() if code < 128}
    names = set()
    for lookup in font["GSUB"].table.LookupList.Lookup:
        for subtable in lookup.SubTable:
            subtable = getattr(subtable, "ExtSubTable", subtable)
            for first, ligatures in getattr(subtable, "ligatures", {}).items():
                for ligature in ligatures:
                    glyphs = [first] + ligature.Component
                    if all(glyph in reverse for glyph in glyphs):
                        names.add("".join(reverse[glyph] for glyph in glyphs))
    missing = used - names
    assert not missing, f"{style}: missing UI icon ligatures: {sorted(missing)}"
    assert {"info", "history", "rocket_launch", "lock"} <= names
    print(f"PASS {style}: {len(names)} ligatures, all {len(used)} literal UI icons covered; axes={axes}")
