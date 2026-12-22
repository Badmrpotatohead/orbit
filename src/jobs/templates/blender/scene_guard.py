"""Scene checks for Orbit's bundled Blender templates (prompt #8621).

Pure Python over duck-typed objects so it can be unit-tested without Blender.
The template refuses scenes that carry script-bearing features v1 does not
support, and reports every one it finds:

  * Freestyle enabled (Freestyle style modules run Python even with
    --disable-autoexec)
  * Python-scripted drivers
  * OSL script nodes
  * text blocks registered to run as modules
  * linked libraries (other .blend files)

These checks reduce what a hostile scene can attempt. They are not the
boundary: the compute launcher's worker account, Job Object and ACLs contain a
fully compromised Blender regardless.
"""

ALLOWED_PARAM_KEYS = {
    "frame", "camera", "engine", "samples", "resolution", "format", "device",
    "outDir", "inDir", "probe",
}
FORMATS = {"PNG": "png", "EXR": "exr", "JPEG": "jpg"}
DEVICES = {"CPU", "CUDA", "OPTIX", "HIP", "ONEAPI"}
# #8624: export_glb and turntable also accept METAL (macOS); render_frame@1 is unchanged.
TEMPLATE_DEVICES = DEVICES | {"METAL"}


class GuardError(Exception):
    def __init__(self, code, details):
        Exception.__init__(self, code)
        self.code = code
        self.details = details


def _int_in(value, low, high, name):
    if isinstance(value, bool) or not isinstance(value, int) or value < low or value > high:
        raise GuardError("invalid_params", ["%s must be an integer from %d to %d" % (name, low, high)])
    return value


def validate_params(params):
    if not isinstance(params, dict):
        raise GuardError("invalid_params", ["params must be an object"])
    unknown = sorted(k for k in params if k not in ALLOWED_PARAM_KEYS)
    if unknown:
        raise GuardError("invalid_params", ["unknown param %s" % k for k in unknown])
    out = {
        "frame": _int_in(params.get("frame"), -1048574, 1048574, "frame"),
        "samples": _int_in(params.get("samples"), 1, 4096, "samples"),
        "engine": params.get("engine"),
        "format": params.get("format"),
        "device": params.get("device", "CPU"),
        "probe": params.get("probe") is True,
    }
    if out["engine"] not in ("CYCLES", "EEVEE"):
        raise GuardError("invalid_params", ["engine must be CYCLES or EEVEE"])
    if out["format"] not in FORMATS:
        raise GuardError("invalid_params", ["format must be PNG, EXR or JPEG"])
    if out["device"] not in DEVICES:
        raise GuardError("invalid_params", ["device is not supported"])
    res = params.get("resolution")
    if not isinstance(res, list) or len(res) != 2:
        raise GuardError("invalid_params", ["resolution must be [width, height]"])
    out["resolution"] = [_int_in(res[0], 1, 7680, "width"), _int_in(res[1], 1, 4320, "height")]
    camera = params.get("camera")
    if camera is not None:
        if not isinstance(camera, str) or not (0 < len(camera) < 64) or any(
                not (c.isalnum() or c in " ._-") for c in camera):
            raise GuardError("invalid_params", ["camera name is invalid"])
        out["camera"] = camera
    for key in ("outDir", "inDir"):
        value = params.get(key)
        if not isinstance(value, str) or not value:
            raise GuardError("invalid_params", ["%s is required" % key])
        out[key] = value
    return out


def _object_name(value, name):
    if not isinstance(value, str) or not (0 < len(value) < 64) or any(
            not (c.isalnum() or c in " ._-") for c in value):
        raise GuardError("invalid_params", ["%s is not a valid object name" % name])
    return value


def _bool(value, name, default):
    if value is None:
        return default
    if not isinstance(value, bool):
        raise GuardError("invalid_params", ["%s must be true or false" % name])
    return value


def _dirs(params, out):
    for key in ("outDir", "inDir"):
        value = params.get(key)
        if not isinstance(value, str) or not value:
            raise GuardError("invalid_params", ["%s is required" % key])
        out[key] = value
    return out


def validate_export_glb_params(params):
    """blender.export_glb@1 (#8624): objects?, apply_modifiers, draco, texture_max <= 4096."""
    if not isinstance(params, dict):
        raise GuardError("invalid_params", ["params must be an object"])
    allowed = {"objects", "apply_modifiers", "draco", "texture_max", "outDir", "inDir"}
    unknown = sorted(k for k in params if k not in allowed)
    if unknown:
        raise GuardError("invalid_params", ["unknown param %s" % k for k in unknown])
    out = {
        "apply_modifiers": _bool(params.get("apply_modifiers"), "apply_modifiers", True),
        "draco": _bool(params.get("draco"), "draco", False),
        "texture_max": _int_in(params.get("texture_max", 4096), 16, 4096, "texture_max"),
        "objects": None,
    }
    objects = params.get("objects")
    if objects is not None:
        if not isinstance(objects, list) or not (0 < len(objects) <= 64):
            raise GuardError("invalid_params", ["objects must list 1 to 64 object names"])
        out["objects"] = [_object_name(o, "objects") for o in objects]
    return _dirs(params, out)


def validate_bake_params(params):
    if not isinstance(params, dict) or params.get("kind") not in ("cache", "texture"):
        raise GuardError("invalid_params", ["kind must be cache or texture"])
    kind = params["kind"]
    fields = {"frame_start", "frame_end"} if kind == "cache" else {
        "objects", "resolution", "margin", "bake_type", "selected_to_active"}
    unknown = params.keys() - fields - {"kind", "inDir", "outDir"}
    if unknown:
        raise GuardError("invalid_params", ["unknown param %s" % k for k in sorted(unknown)])
    out = _dirs(params, {"kind": kind})
    if kind == "cache":
        start = _int_in(params.get("frame_start"), 1, 1048574, "frame_start")
        out.update(frame_start=start, frame_end=_int_in(params.get("frame_end"), start, min(start + 359, 1048574), "frame_end"))
        return out
    objects = params.get("objects")
    if not isinstance(objects, list) or not 1 <= len(objects) <= 64:
        raise GuardError("invalid_params", ["expected 1 to 64 mesh names"])
    out["objects"] = [_object_name(name, "objects") for name in objects]
    if any(not name.isascii() for name in objects) or len(set(objects)) != len(objects):
        raise GuardError("invalid_params", ["expected unique ASCII mesh names"])
    active = params.get("selected_to_active", False)
    if not isinstance(active, bool) or (active and len(objects) < 2):
        raise GuardError("invalid_params", ["selected_to_active needs sources and a target"])
    bake_type = params.get("bake_type", "NORMAL")
    if bake_type not in ("NORMAL", "AO", "DIFFUSE", "COMBINED", "EMIT", "SHADOW"):
        raise GuardError("invalid_params", ["unsupported bake_type"])
    out.update(bake_type=bake_type, selected_to_active=active,
               resolution=_int_in(params.get("resolution", 1024), 1, 4096, "resolution"),
               margin=_int_in(params.get("margin", 16), 0, 64, "margin"))
    return out


def validate_turntable_params(params):
    """blender.turntable@1 (#8624): object, frames <= 360, resolution <= 1920x1080, engine, samples <= 512, format."""
    if not isinstance(params, dict):
        raise GuardError("invalid_params", ["params must be an object"])
    allowed = {"object", "frames", "resolution", "engine", "samples", "format", "device", "outDir", "inDir"}
    unknown = sorted(k for k in params if k not in allowed)
    if unknown:
        raise GuardError("invalid_params", ["unknown param %s" % k for k in unknown])
    out = {
        "object": _object_name(params.get("object"), "object"),
        "frames": _int_in(params.get("frames"), 2, 360, "frames"),
        "samples": _int_in(params.get("samples"), 1, 512, "samples"),
        "engine": params.get("engine"),
        "format": params.get("format"),
        "device": params.get("device", "CPU"),
    }
    if out["engine"] not in ("CYCLES", "EEVEE"):
        raise GuardError("invalid_params", ["engine must be CYCLES or EEVEE"])
    if out["format"] not in ("MP4", "PNG_ZIP"):
        raise GuardError("invalid_params", ["format must be MP4 or PNG_ZIP"])
    if out["device"] not in TEMPLATE_DEVICES:
        raise GuardError("invalid_params", ["device is not supported"])
    res = params.get("resolution")
    if not isinstance(res, list) or len(res) != 2:
        raise GuardError("invalid_params", ["resolution must be [width, height]"])
    out["resolution"] = [_int_in(res[0], 16, 1920, "width"), _int_in(res[1], 16, 1080, "height")]
    if out["format"] == "MP4" and (out["resolution"][0] % 2 or out["resolution"][1] % 2):
        raise GuardError("invalid_params", ["MP4 needs an even width and height"])
    return _dirs(params, out)


def _name(idb):
    return getattr(idb, "name", "?")


def _iter(collection):
    try:
        return list(collection)
    except TypeError:
        return []


def _node_trees(data):
    """Every node tree: shared groups plus trees embedded in materials, worlds,
    lights, textures and scenes (which are not in data.node_groups)."""
    trees = []
    for group in _iter(getattr(data, "node_groups", [])):
        trees.append(("node group '%s'" % _name(group), group))
    for coll_name, label in (("materials", "material"), ("worlds", "world"), ("lights", "light"),
                             ("textures", "texture"), ("linestyles", "line style")):
        for idb in _iter(getattr(data, coll_name, [])):
            tree = getattr(idb, "node_tree", None)
            if tree is not None:
                trees.append(("%s '%s'" % (label, _name(idb)), tree))
    for scene in _iter(getattr(data, "scenes", [])):
        for attr in ("node_tree", "compositing_node_group"):
            tree = getattr(scene, attr, None)
            if tree is not None:
                trees.append(("scene '%s' compositor" % _name(scene), tree))
    return trees


def _animated_ids(data, collection_names):
    for coll_name in collection_names:
        for idb in _iter(getattr(data, coll_name, [])):
            yield coll_name, idb
            tree = getattr(idb, "node_tree", None)
            if tree is not None:
                yield coll_name + " node tree", tree


def scan(data, collection_names=None):
    """Return a sorted list of unsupported script-bearing features."""
    issues = set()
    for scene in _iter(getattr(data, "scenes", [])):
        render = getattr(scene, "render", None)
        if render is not None and getattr(render, "use_freestyle", False):
            issues.add("freestyle (scene '%s')" % _name(scene))
    if collection_names is None:
        collection_names = [name for name in dir(data) if not name.startswith("_")]
    for coll_name, idb in _animated_ids(data, collection_names):
        anim = getattr(idb, "animation_data", None)
        if anim is None:
            continue
        for fcurve in _iter(getattr(anim, "drivers", [])):
            driver = getattr(fcurve, "driver", None)
            if driver is not None and getattr(driver, "type", "") == "SCRIPTED":
                issues.add("scripted driver (%s '%s')" % (coll_name, _name(idb)))
    for label, tree in _node_trees(data):
        for node in _iter(getattr(tree, "nodes", [])):
            if getattr(node, "bl_idname", "") == "ShaderNodeScript":
                issues.add("OSL script node (%s)" % label)
    for text in _iter(getattr(data, "texts", [])):
        if getattr(text, "use_module", False):
            issues.add("registered text block '%s'" % _name(text))
    for library in _iter(getattr(data, "libraries", [])):
        issues.add("linked library '%s'" % _name(library))
    return sorted(issues)


def file_output_nodes(data):
    """Compositor File Output nodes anywhere (their paths ignore the render output)."""
    found = []
    for label, tree in _node_trees(data):
        for node in _iter(getattr(tree, "nodes", [])):
            if getattr(node, "bl_idname", "") == "CompositorNodeOutputFile":
                found.append((label, node))
    return found


def is_inside(path, root, sep="\\"):
    """Case-insensitive containment for already-normalized absolute paths."""
    p = path.replace("/", sep).rstrip(sep).lower()
    r = root.replace("/", sep).rstrip(sep).lower()
    return p == r or p.startswith(r + sep)
