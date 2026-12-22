"""Pinned Unreal Editor entry point. No executable inputs or project settings."""
import json
from pathlib import Path
import re
import shutil
import zipfile

ASSET = re.compile(r"(?:[A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+\.(?:umap|uasset|uexp|ubulk|uptnl)", re.ASCII | re.I)
PACKAGE = re.compile(r"/Game(?:/[A-Za-z0-9_]+)+", re.ASCII)


def unpack(archive, content):
    # Orbit's requester emits stored ZIP32 entries only. Do not extract
    # arbitrary ZIPs, follow links, or trust a path supplied by the requester.
    with zipfile.ZipFile(archive) as bundle:
        seen = set()
        size = 0
        for info in bundle.infolist():
            name = info.orig_filename
            size += info.file_size
            if (not ASSET.fullmatch(name) or name.lower() in seen or
                    info.compress_type != zipfile.ZIP_STORED or
                    size > 2 * 1024**3 or size > archive.stat().st_size or
                    any(re.fullmatch(r"CON|NUL|AUX|PRN|(?:COM|LPT)\d", p.split('.')[0], re.I)
                        for p in name.split('/'))):
                raise ValueError("Unsafe Unreal asset")
            seen.add(name.lower())
            path = content / name
            path.parent.mkdir(exist_ok=True, parents=True)
            with bundle.open(info) as source, path.open("xb") as dest:
                shutil.copyfileobj(source, dest)


def render(ue, root):
    settings = json.loads((root / "render.json").read_text(encoding="utf-8-sig"))
    content = root / "Content"
    content.mkdir(exist_ok=True)
    output = root / "Frames"
    output.mkdir()
    if settings == {"probe": True}:
        level, frame, resolution, seq = "/Engine/Maps/Entry", 0, [64, 64], None
    else:
        level, seq = settings["map"], settings.get("sequence")
        frame, resolution = settings["frame"], settings["resolution"]
        if (set(settings) - {"map", "sequence", "frame", "resolution"} or
                not PACKAGE.fullmatch(level) or (seq is not None and not PACKAGE.fullmatch(seq)) or
                type(frame) is not int or not 0 <= frame <= 1048574 or (not seq and frame != 0) or
                len(resolution) != 2 or not all(type(n) is int and 1 <= n <= cap
                                                 for n, cap in zip(resolution, [7680, 4320]))):
            raise ValueError("Invalid frame parameters")
        unpack(root.parent / "in" / "content.zip", content)
        if not (content / (level[6:] + ".umap")).is_file():
            raise ValueError("Missing level")
        ue.AssetRegistryHelpers.get_asset_registry().scan_paths_synchronous(["/Game"], True)

    if seq:
        sequence = ue.EditorAssetLibrary.load_asset(seq)
        if not isinstance(sequence, ue.LevelSequence):
            raise ValueError("Missing Level Sequence")
    else:
        # Prefer an unambiguous authored camera to the player spawn point.
        # The capability probe uses the same path with the Engine Entry map.
        sequence = ue.AssetToolsHelpers.get_asset_tools().create_asset(
            "OrbitProbe", "/Game", ue.LevelSequence, ue.LevelSequenceFactoryNew())
        sequence.set_playback_start(0)
        sequence.set_playback_end(2)
        if level != "/Engine/Maps/Entry":
            if not ue.get_editor_subsystem(ue.LevelEditorSubsystem).load_level(level):
                raise RuntimeError("Map could not be loaded")
            actors = ue.get_editor_subsystem(ue.EditorActorSubsystem).get_all_level_actors()
            cameras = [actor for actor in actors if isinstance(actor, ue.CameraActor)]
            if len(cameras) == 1:
                binding = sequence.add_possessable(cameras[0])
                cut = sequence.add_track(ue.MovieSceneCameraCutTrack).add_section()
                cut.set_range(0, 2)
                identifier = ue.MovieSceneObjectBindingID()
                identifier.set_editor_property("guid", binding.get_id())
                cut.set_camera_binding_id(identifier)
        if not ue.EditorAssetLibrary.save_loaded_asset(sequence):
            raise RuntimeError("Test sequence could not be saved")

    subsystem = ue.get_editor_subsystem(ue.MoviePipelineQueueSubsystem)
    queue = subsystem.get_queue()
    queue.delete_all_jobs()
    job = queue.allocate_new_job(ue.MoviePipelineExecutorJob)
    job.map = ue.SoftObjectPath(level + "." + level.split("/")[-1])
    job.sequence = ue.SoftObjectPath(sequence.get_path_name())
    config = job.get_configuration()
    config.find_or_add_setting_by_class(ue.MoviePipelineDeferredPassBase)
    config.find_or_add_setting_by_class(ue.MoviePipelineImageSequenceOutput_PNG)
    options = config.find_or_add_setting_by_class(ue.MoviePipelineOutputSetting)
    options.output_directory = ue.DirectoryPath(str(output))
    options.file_name_format = "frame_{frame_number}"
    options.output_resolution = ue.IntPoint(*resolution)
    options.use_custom_playback_range = True
    options.custom_start_frame = frame
    options.custom_end_frame = frame + 1

    def finish(_executor, success):
        try:
            images = list(output.glob("frame_*.png"))
            if success and len(images) == 1:
                with images[0].open("rb") as image:
                    if image.read(8) != b"\x89PNG\r\n\x1a\n":
                        raise ValueError("Invalid PNG")
                images[0].rename(root.parent / "out" / "render.png")
        finally:
            ue.EditorPythonScripting.set_keep_python_script_alive(False)
            ue.SystemLibrary.quit_editor()

    executor = ue.MoviePipelinePIEExecutor()
    executor.on_executor_finished_delegate.add_callable_unique(finish)
    globals()["_active"] = (executor, finish)
    ue.EditorPythonScripting.set_keep_python_script_alive(True)
    try:
        subsystem.render_queue_with_executor_instance(executor)
    except Exception:
        ue.EditorPythonScripting.set_keep_python_script_alive(False)
        raise


if __name__ == "__main__":
    import unreal
    render(unreal, Path(unreal.Paths.convert_relative_path_to_full(unreal.Paths.project_dir())))
