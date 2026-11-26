"""Private local Whisper artifacts; no publication or transcript grants.

Manifest modes hold a nonblocking output lock, including inspection/VTT repair.
--allow-candidates is explicit; the default accepts published decisions only.
--inspect, --check and --quarantine-invalid emit one text-free JSON document.
Transcription writes --report (default OUTPUT/batch.json), including exact-byte
artifact hashes. Empty manifests are successful zero-work batches.

Exit codes: 0 success/no speech/zero work; 1 per-ID runtime failure; 2 invalid
CLI/input/artifact; 3 missing runtime/cache; 4 YouTube bot challenge; 6 lock busy;
130 interrupted. A supervisor timeout is not a successful empty batch.
"""

import argparse
from contextlib import contextmanager
import fcntl
import hashlib
from html import escape
import importlib
import json
import math
import os
from pathlib import Path
import re
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
from datetime import datetime, timezone
from importlib.metadata import version
import uuid
MODEL_REPO = "mlx-community/whisper-large-v3-turbo"
MODEL_REVISION = "a4aaeec0636e6fef84abdcbe3544cb2bf7e9f6fb"


MAX_ARTIFACT_BYTES = 20 * 1024 * 1024
VIDEO_ID = re.compile(r"[A-Za-z0-9_-]{11}")
DIRECTORY_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


class InvalidArtifact(ValueError):
    pass


class MissingRuntime(RuntimeError):
    pass


class LockBusy(RuntimeError):
    pass


@contextmanager
def directory_fd(path, create=False):
    """Walk lexical absolute paths without following even intermediate symlinks."""
    if ".." in Path(path).parts:
        raise InvalidArtifact("unsafe_parent_path")
    path = Path(os.path.abspath(path))
    fd = os.open("/", DIRECTORY_FLAGS)
    try:
        for part in path.parts[1:]:
            if create:
                try:
                    os.mkdir(part, mode=0o700, dir_fd=fd)
                except FileExistsError:
                    pass
            next_fd = os.open(part, DIRECTORY_FLAGS, dir_fd=fd)
            os.close(fd)
            fd = next_fd
        yield fd
    finally:
        os.close(fd)


def regular_bytes_at(fd, name, limit=MAX_ARTIFACT_BYTES):
    handle = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    try:
        before = os.fstat(handle)
        if not stat.S_ISREG(before.st_mode):
            raise InvalidArtifact("unsafe_artifact")
        if before.st_size > limit:
            raise InvalidArtifact("artifact_too_large")
        chunks = []
        remaining = limit + 1
        while remaining:
            chunk = os.read(handle, min(65536, remaining))
            if not chunk:
                break
            chunks.append(chunk)
            remaining -= len(chunk)
        data = b"".join(chunks)
        after = os.fstat(handle)
        if len(data) > limit or (
            before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns
        ) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns):
            raise InvalidArtifact("artifact_changed")
        return data
    finally:
        os.close(handle)


def read_bytes(path):
    with directory_fd(path.parent) as fd:
        return regular_bytes_at(fd, path.name)


def atomic_bytes(path, data):
    with directory_fd(path.parent) as fd:
        try:
            existing = os.stat(path.name, dir_fd=fd, follow_symlinks=False)
            if not stat.S_ISREG(existing.st_mode):
                raise InvalidArtifact("unsafe_artifact")
        except FileNotFoundError:
            pass
        name = "." + path.name + "." + uuid.uuid4().hex + ".tmp"
        handle = os.open(
            name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
            0o600, dir_fd=fd,
        )
        try:
            with os.fdopen(handle, "wb") as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(name, path.name, src_dir_fd=fd, dst_dir_fd=fd)
            os.fsync(fd)
        finally:
            try:
                os.unlink(name, dir_fd=fd)
            except FileNotFoundError:
                pass


def save_json(path, value):
    data = (json.dumps(value, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode()
    atomic_bytes(path, data)


def timestamp(seconds):
    milliseconds = round(seconds * 1000)
    hours, milliseconds = divmod(milliseconds, 3_600_000)
    minutes, milliseconds = divmod(milliseconds, 60_000)
    seconds, milliseconds = divmod(milliseconds, 1000)
    return f"{hours:02}:{minutes:02}:{seconds:02}.{milliseconds:03}"


def vtt_bytes(segments):
    cues = [
        "WEBVTT", "",
        "NOTE Machine-generated local Whisper transcript; not human-reviewed.", "",
    ]
    for segment in segments:
        cues.extend([
            f"{timestamp(segment['start'])} --> {timestamp(segment['end'])}",
            escape(segment["text"].replace("-->", "→"), quote=False), "",
        ])
    return ("\n".join(cues) + "\n").encode()


def save_vtt(path, segments):
    atomic_bytes(path, vtt_bytes(segments))


def nullable_measurements(record, fields, prefix, warnings):
    normalized = record
    for field in fields:
        value = record.get(field)
        if value is None or math.isfinite(value):
            continue
        if normalized is record:
            normalized = record.copy()
        normalized[field] = None
        warnings.append(f"{prefix}{field}: unavailable non-finite model measurement")
    return normalized


def segments_from(result):
    segments = []
    for raw in result["segments"]:
        text = raw["text"].strip()
        if not text:
            continue
        start, end = raw["start"], raw["end"]
        if (
            not all(
                isinstance(n, (int, float))
                and not isinstance(n, bool)
                and math.isfinite(n)
                for n in (start, end)
            )
            or start < 0
            or end <= start
        ):
            raise ValueError("Whisper returned invalid segment timestamps")
        segment = {
            key: raw[key]
            for key in (
                "start",
                "end",
                "avg_logprob",
                "no_speech_prob",
                "compression_ratio",
            )
            if key in raw
        }
        warnings = []
        segment = nullable_measurements(
            segment,
            ("avg_logprob", "no_speech_prob", "compression_ratio"),
            "",
            warnings,
        )
        segment["text"] = text
        segment["words"] = [
            nullable_measurements(
                word, ("start", "end", "probability"), f"words[{index}].", warnings
            )
            for index, word in enumerate(raw.get("words", []))
        ]
        if warnings:
            segment["qualityWarnings"] = warnings
        segments.append(segment)
    if result.get("text", "").strip() and not segments:
        raise ValueError("Whisper returned text without usable timed segments")
    return segments


def download_audio(video_id, directory, audio_format):
    command = [
        sys.executable,
        "-m",
        "yt_dlp",
        "--ignore-config",
        "--no-plugin-dirs",
        "--no-playlist",
        "--no-write-playlist-metafiles",
        "--no-cookies",
        "--proxy",
        "",
        "--no-cache-dir",
        "--no-js-runtimes",
        "--js-runtimes",
        "node",
        "--retries",
        "0",
        "--fragment-retries",
        "0",
        "--extractor-retries",
        "0",
        "--file-access-retries",
        "0",
        "--socket-timeout",
        "15",
        "--abort-on-unavailable-fragments",
        "--no-progress",
        "--match-filters",
        "!is_live & live_status!=is_upcoming",
        "--format",
        audio_format,
        "--write-info-json",
        "--output",
        str(directory / "audio.%(ext)s"),
        f"https://www.youtube.com/watch?v={video_id}",
    ]
    process = subprocess.run(command, capture_output=True, text=True, timeout=180)
    if process.returncode:
        diagnostic = re.sub(r"https?://\S+", "[URL]", process.stderr.strip())[-1200:]
        raise RuntimeError(diagnostic or "YouTube audio download failed")
    info_path = directory / "audio.info.json"
    info = json.loads(info_path.read_text())
    if (
        info.get("id") != video_id
        or info.get("_type", "video") != "video"
        or "entries" in info
        or info.get("is_live")
        or info.get("live_status") in ("is_live", "is_upcoming", "post_live")
    ):
        raise ValueError("Download was not the requested finite video")
    files = [p for p in directory.iterdir() if p != info_path]
    if (
        len(files) != 1
        or not files[0].is_file()
        or files[0].is_symlink()
        or files[0].suffix in (".part", ".ytdl", ".json")
        or files[0].stat().st_size == 0
    ):
        raise ValueError("Downloaded audio is incomplete")
    probe = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_entries",
            "format=duration:stream=codec_type",
            "-of",
            "json",
            str(files[0]),
        ],
        capture_output=True,
        text=True,
        timeout=30,
        check=True,
    )
    media = json.loads(probe.stdout)
    duration = float(media["format"]["duration"])
    if (
        not math.isfinite(duration)
        or duration <= 0
        or not any(s.get("codec_type") == "audio" for s in media.get("streams", []))
    ):
        raise ValueError("Downloaded media has no finite audio")
    return files[0], duration


def finite_number(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def decode_json(data):
    def reject_constant(_):
        raise InvalidArtifact("nonfinite_json")

    def finite_float(value):
        number = float(value)
        if not math.isfinite(number):
            raise InvalidArtifact("nonfinite_json")
        return number

    def unique_keys(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise InvalidArtifact("duplicate_json_key")
            result[key] = value
        return result

    return json.loads(
        data.decode("utf-8"), parse_constant=reject_constant,
        parse_float=finite_float, object_pairs_hook=unique_keys,
    )


def validate_artifact(saved, video_id):
    """Canonical validator shared by fresh output, inspect and ordinary resume."""
    if not isinstance(saved, dict) or any((
        saved.get("youtubeId") != video_id,
        saved.get("engine") != "mlx-whisper",
        saved.get("model") != MODEL_REPO,
        saved.get("modelRevision") != MODEL_REVISION,
        saved.get("machineGenerated") is not True,
        saved.get("humanReviewed") is not False,
    )):
        raise InvalidArtifact("artifact_provenance")
    duration = saved.get("audioDurationSeconds")
    if not finite_number(duration) or duration <= 0:
        raise InvalidArtifact("artifact_duration")
    segments = saved.get("segments")
    if not isinstance(segments, list) or len(segments) > 20000:
        raise InvalidArtifact("artifact_segments")
    previous = -1
    for segment in segments:
        if not isinstance(segment, dict):
            raise InvalidArtifact("artifact_segment")
        start, end, text = segment.get("start"), segment.get("end"), segment.get("text")
        if (
            not finite_number(start) or not finite_number(end)
            or start < 0 or start < previous or end <= start or end > 86400
            or not isinstance(text, str) or not text.strip() or len(text.strip()) > 10000
        ):
            raise InvalidArtifact("artifact_segment")
        previous = start
        for key in ("avg_logprob", "no_speech_prob", "compression_ratio"):
            value = segment.get(key)
            if value is not None and not finite_number(value):
                raise InvalidArtifact("artifact_measurement")
        words = segment.get("words", [])
        if not isinstance(words, list):
            raise InvalidArtifact("artifact_words")
        previous_word = -1
        for word in words:
            if not isinstance(word, dict) or not isinstance(word.get("word"), str) or not word["word"].strip():
                raise InvalidArtifact("artifact_word")
            # MLX can omit unusable word measurements; null is not a fake time.
            left, right = word.get("start"), word.get("end")
            for value in (left, right):
                if value is not None and (not finite_number(value) or value < 0 or value > 86400):
                    raise InvalidArtifact("artifact_word_time")
            if left is not None:
                if left < previous_word:
                    raise InvalidArtifact("artifact_word_order")
                previous_word = left
            if left is not None and right is not None and right < left:
                raise InvalidArtifact("artifact_word_time")
            probability = word.get("probability")
            if probability is not None and (
                not finite_number(probability) or not 0 <= probability <= 1
            ):
                raise InvalidArtifact("artifact_word_probability")
    return saved


def pending_archives(output, video_id):
    root = output / "quarantine"
    try:
        with directory_fd(root) as fd:
            names = sorted(os.listdir(fd))
    except FileNotFoundError:
        return []
    result = []
    for name in names:
        if not re.fullmatch(re.escape(video_id) + r"-[0-9a-f]{32}", name):
            continue
        archive = root / name
        try:
            journal = decode_json(read_bytes(archive / "manifest.json"))
        except FileNotFoundError:
            # No journal means no moves started; an empty interrupted directory is harmless.
            with directory_fd(archive) as fd:
                if not os.listdir(fd):
                    continue
            raise InvalidArtifact("quarantine_journal")
        if (
            not isinstance(journal, dict) or journal.get("videoId") != video_id
            or not isinstance(journal.get("complete"), bool)
        ):
            raise InvalidArtifact("quarantine_journal")
        if journal.get("complete") is not True:
            result.append((archive, journal))
    if len(result) > 1:
        raise InvalidArtifact("quarantine_journal")
    return result


def inspect_artifact(output, video_id, allow_pending=False):
    try:
        if not allow_pending and pending_archives(output, video_id):
            raise InvalidArtifact("quarantine_incomplete")
        target = output / (video_id + ".json")
        try:
            data = read_bytes(target)
        except FileNotFoundError:
            # An orphaned VTT is not a clean, inference-safe missing pair.
            try:
                read_bytes(output / (video_id + ".vtt"))
            except FileNotFoundError:
                return {"status": "missing"}
            raise InvalidArtifact("orphaned_vtt")
        saved = validate_artifact(decode_json(data), video_id)
        expected = vtt_bytes(saved["segments"])
        vtt = output / (video_id + ".vtt")
        try:
            actual = read_bytes(vtt)
        except FileNotFoundError:
            actual = None
        except InvalidArtifact as error:
            if str(error) != "artifact_too_large":
                raise
            actual = None
        if actual != expected:
            atomic_bytes(vtt, expected)
        return {
            "status": "valid",
            "artifactSha256": hashlib.sha256(data).hexdigest(),
            "model": saved["model"],
            "modelRevision": saved["modelRevision"],
            "noSpeech": not saved["segments"],
        }
    except (ValueError, OSError, TypeError, RecursionError):
        return {"status": "invalid", "errorCode": "invalid_artifact"}


@contextmanager
def output_lock(output):
    with directory_fd(output, create=True) as fd:
        handle = os.open(
            ".transcribe.lock", os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK,
            0o600, dir_fd=fd,
        )
        try:
            if not stat.S_ISREG(os.fstat(handle).st_mode):
                raise InvalidArtifact("unsafe_lock")
            try:
                fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise LockBusy() from None
            yield
        finally:
            os.close(handle)


@contextmanager
def quiet_libraries():
    """Silence Python and native dependency chatter, leaving stdout JSON-only."""
    sys.stdout.flush()
    sys.stderr.flush()
    originals = [os.dup(1), os.dup(2)]
    try:
        with open(os.devnull, "w") as sink:
            os.dup2(sink.fileno(), 1)
            os.dup2(sink.fileno(), 2)
            yield
    finally:
        sys.stdout.flush()
        sys.stderr.flush()
        os.dup2(originals[0], 1)
        os.dup2(originals[1], 2)
        for handle in originals:
            os.close(handle)


def runtime_check():
    os.environ["HF_HUB_OFFLINE"] = "1"
    os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"
    os.environ["HF_HUB_DISABLE_IMPLICIT_TOKEN"] = "1"
    for key in ("HF_TOKEN", "HUGGING_FACE_HUB_TOKEN"):
        os.environ.pop(key, None)
    try:
        with quiet_libraries():
            mlx = importlib.import_module("mlx_whisper")
            importlib.import_module("yt_dlp")
            hub = importlib.import_module("huggingface_hub")
            model = hub.snapshot_download(
                repo_id=MODEL_REPO, revision=MODEL_REVISION,
                allow_patterns=["config.json", "weights.safetensors"],
                local_files_only=True, token=False,
            )
            # Hugging Face's pinned snapshot uses intentional blob symlinks.
            # These are model cache files, never artifact/manifest paths.
            if not all((Path(model) / name).is_file() for name in ("config.json", "weights.safetensors")):
                raise MissingRuntime("model_cache_missing")
            engine_version = version("mlx-whisper")
        if not shutil.which("ffprobe") or not shutil.which("node"):
            raise MissingRuntime("executable_missing")
        return mlx, str(model), engine_version
    except Exception:
        raise MissingRuntime("runtime_or_cache_missing") from None


def remove_audio_tree(parent_fd, name):
    """Descriptor-relative cleanup, including on Python versions before 3.11."""
    child_fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent_fd)
    try:
        for entry in os.listdir(child_fd):
            info = os.stat(entry, dir_fd=child_fd, follow_symlinks=False)
            if stat.S_ISDIR(info.st_mode):
                remove_audio_tree(child_fd, entry)
            else:
                os.unlink(entry, dir_fd=child_fd)
        opened = os.fstat(child_fd)
        current = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
        if (opened.st_dev, opened.st_ino) != (current.st_dev, current.st_ino):
            raise InvalidArtifact("unsafe_audio_cleanup")
        os.rmdir(name, dir_fd=parent_fd)
    finally:
        os.close(child_fd)


def recover_audio(output):
    root = output / ".audio"
    with directory_fd(root, create=True) as fd:
        for name in os.listdir(fd):
            if not re.fullmatch(r"yorimichi-asr-[A-Za-z0-9_-]+", name):
                continue
            info = os.stat(name, dir_fd=fd, follow_symlinks=False)
            if not stat.S_ISDIR(info.st_mode):
                continue
            remove_audio_tree(fd, name)
    return root


def component_digest(path):
    """Stream even oversized invalid regular files into quarantine without allocation."""
    with directory_fd(path.parent) as fd:
        handle = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        try:
            before = os.fstat(handle)
            if not stat.S_ISREG(before.st_mode):
                raise InvalidArtifact("unsafe_artifact")
            digest = hashlib.sha256()
            size = 0
            while True:
                chunk = os.read(handle, 65536)
                if not chunk:
                    break
                digest.update(chunk)
                size += len(chunk)
            after = os.fstat(handle)
            if (
                before.st_dev, before.st_ino, before.st_size, before.st_mtime_ns
            ) != (after.st_dev, after.st_ino, after.st_size, after.st_mtime_ns) or size != before.st_size:
                raise InvalidArtifact("artifact_changed")
            return size, digest.hexdigest()
        finally:
            os.close(handle)


def component_snapshot(output, name):
    try:
        size, digest = component_digest(output / name)
        return {"name": name, "sha256": digest, "size": size, "moved": False}
    except FileNotFoundError:
        return {"name": name, "missing": True}


def matching_component(path, expected):
    size, digest = component_digest(path)
    if size != expected.get("size") or digest != expected.get("sha256"):
        raise InvalidArtifact("quarantine_source_changed")


def _quarantine_invalid(output, video_id):
    base = {"mode": "quarantine", "videoId": video_id, "moved": [], "missing": []}
    pending = pending_archives(output, video_id)
    # Pending journals must be reconciled against their snapshots before any
    # derived-file repair; a changed source is never repaired into authorization.
    if not pending and inspect_artifact(output, video_id)["status"] == "valid":
        return dict(base, status="valid")
    if pending:
        archive, journal = pending[0]
    else:
        components = [component_snapshot(output, video_id + suffix) for suffix in (".json", ".vtt")]
        if all(component.get("missing") for component in components):
            return dict(base, status="missing", missing=[component["name"] for component in components])
        archive = output / "quarantine" / (video_id + "-" + uuid.uuid4().hex)
        with directory_fd(archive.parent, create=True) as fd:
            os.mkdir(archive.name, mode=0o700, dir_fd=fd)
        journal = {"videoId": video_id, "complete": False, "components": components}
        save_json(archive / "manifest.json", journal)
    components = journal.get("components")
    if (
        not isinstance(components, list) or len(components) != 2
        or [item.get("name") for item in components if isinstance(item, dict)] != [video_id + ".json", video_id + ".vtt"]
    ):
        raise InvalidArtifact("quarantine_journal")
    for component in components:
        if component.get("missing") is True:
            if set(component) != {"name", "missing"}:
                raise InvalidArtifact("quarantine_journal")
        elif (
            not isinstance(component.get("sha256"), str)
            or not re.fullmatch(r"[0-9a-f]{64}", component["sha256"])
            or not isinstance(component.get("size"), int)
            or isinstance(component["size"], bool)
            or component["size"] < 0
            or not isinstance(component.get("moved"), bool)
        ):
            raise InvalidArtifact("quarantine_journal")
    # Validate the entire journal before moving the first remaining component.
    for component in components:
        source, destination = output / component["name"], archive / component["name"]
        if component.get("missing"):
            for path in (source, destination):
                try:
                    component_digest(path)
                except FileNotFoundError:
                    continue
                raise InvalidArtifact("quarantine_source_changed")
            base["missing"].append(component["name"])
            continue
        try:
            matching_component(destination, component)
            try:
                read_bytes(source)
            except FileNotFoundError:
                component["moved"] = True  # crash between rename and journal flush
                continue
            raise InvalidArtifact("quarantine_source_changed")
        except FileNotFoundError:
            if component.get("moved"):
                raise InvalidArtifact("quarantine_source_changed")
            matching_component(source, component)
    for component in components:
        if component.get("missing"):
            continue
        if not component.get("moved"):
            with directory_fd(output) as source_fd, directory_fd(archive) as destination_fd:
                # Recheck immediately before rename; never follow a substituted file.
                matching_component(output / component["name"], component)
                os.rename(component["name"], component["name"], src_dir_fd=source_fd, dst_dir_fd=destination_fd)
                os.fsync(source_fd)
                os.fsync(destination_fd)
            component["moved"] = True
            save_json(archive / "manifest.json", journal)
        base["moved"].append(component["name"])
    journal["complete"] = True
    save_json(archive / "manifest.json", journal)
    return dict(base, status="quarantined")

def quarantine_invalid(output, video_id):
    try:
        return _quarantine_invalid(output, video_id)
    except Exception:
        result = {
            "mode": "quarantine", "videoId": video_id, "status": "invalid",
            "moved": [], "missing": [], "errorCode": "invalid_artifact",
        }
        try:
            for archive, journal in pending_archives(output, video_id):
                for component in journal.get("components", []):
                    name = component.get("name")
                    if name not in (video_id + ".json", video_id + ".vtt"):
                        continue
                    if component.get("missing"):
                        try:
                            component_digest(output / name)
                        except FileNotFoundError:
                            result["missing"].append(name)
                    else:
                        try:
                            matching_component(archive / name, component)
                        except (OSError, ValueError):
                            continue
                        result["moved"].append(name)
        except Exception:
            pass  # Only verified moves are reported; no uncertain state is success.
        return result



def load_manifest(path, allow_candidates, only):
    rows = decode_json(read_bytes(path))
    allowed = {"published", "candidate"} if allow_candidates else {"published"}
    if not isinstance(rows, list) or any(
        not isinstance(row, dict) or row.get("status") not in allowed
        or not isinstance(row.get("youtubeId"), str) or not VIDEO_ID.fullmatch(row["youtubeId"])
        for row in rows
    ):
        raise ValueError("invalid_manifest")
    ids = [row["youtubeId"] for row in rows]
    if len(set(ids)) != len(ids) or (only is not None and only not in ids):
        raise ValueError("invalid_manifest_selection")
    return [only] if only is not None else ids


def emit(value):
    print(json.dumps(value, ensure_ascii=True, allow_nan=False), flush=True)


def run_transcription(args, ids):
    report = {
        "startedAt": datetime.now(timezone.utc).isoformat(),
        "model": MODEL_REPO, "modelRevision": MODEL_REVISION,
        "machineGenerated": True, "total": len(ids),
        "results": {video_id: {"status": "pending"} for video_id in ids},
    }
    report_path = args.report or args.output / "batch.json"
    absolute_report = Path(os.path.abspath(report_path))
    forbidden = {Path(os.path.abspath(args.manifest))}
    forbidden.update(
        Path(os.path.abspath(args.output / (video_id + suffix)))
        for video_id in ids for suffix in (".json", ".vtt")
    )
    forbidden.add(Path(os.path.abspath(args.output / ".transcribe.lock")))
    if absolute_report in forbidden:
        raise InvalidArtifact("unsafe_report_path")
    with directory_fd(report_path.parent, create=True):
        pass

    def progress():
        statuses = [entry["status"] for entry in report["results"].values()]
        report["counts"] = {status: statuses.count(status) for status in sorted(set(statuses))}
        save_json(report_path, report)

    progress()
    runtime = None
    exit_code = 0
    for video_id in ids:
        try:
            inspected = inspect_artifact(args.output, video_id)
            if inspected["status"] == "invalid":
                raise InvalidArtifact("invalid_artifact")
            if inspected["status"] == "missing":
                if runtime is None:
                    runtime = runtime_check()
                mlx, model, engine_version = runtime
                audio_root = recover_audio(args.output)
                report["results"][video_id] = {"status": "downloading"}
                progress()
                with tempfile.TemporaryDirectory(prefix="yorimichi-asr-", dir=audio_root) as temporary:
                    audio, duration = download_audio(video_id, Path(temporary), args.audio_format)
                    report["results"][video_id] = {"status": "transcribing"}
                    progress()
                    with quiet_libraries():
                        result = mlx.transcribe(
                            str(audio), path_or_hf_repo=model, language="ja", task="transcribe",
                            temperature=0.0, condition_on_previous_text=False,
                            word_timestamps=True, verbose=None,
                        )
                    saved = {
                        "youtubeId": video_id,
                        "sourceUrl": f"https://www.youtube.com/watch?v={video_id}",
                        "machineGenerated": True, "humanReviewed": False,
                        "engine": "mlx-whisper", "engineVersion": engine_version,
                        "model": MODEL_REPO, "modelRevision": MODEL_REVISION,
                        "requestedLanguage": "ja",
                        "createdAt": datetime.now(timezone.utc).isoformat(),
                        "audioDurationSeconds": duration, "segments": segments_from(result),
                    }
                    validate_artifact(saved, video_id)
                    save_json(args.output / (video_id + ".json"), saved)
                    save_vtt(args.output / (video_id + ".vtt"), saved["segments"])
                inspected = inspect_artifact(args.output, video_id)
                if inspected["status"] != "valid":
                    raise InvalidArtifact("invalid_artifact")
            report["results"][video_id] = dict(
                inspected, status="no_speech_detected" if inspected["noSpeech"] else "completed",
            )
        except KeyboardInterrupt:
            report["results"][video_id] = {"status": "interrupted", "errorCode": "interrupted"}
            report["stopReason"] = "interrupted"
            progress()
            raise
        except Exception as error:
            if isinstance(error, MissingRuntime):
                code, exit_code = "runtime_or_cache_missing", 3
            elif isinstance(error, InvalidArtifact):
                code, exit_code = "invalid_artifact", max(exit_code, 2)
            elif re.search(r"not a bot|sign in to confirm|confirm you.re not a bot", str(error), re.I):
                code, exit_code = "youtube_challenge", 4
            else:
                code, exit_code = "transcription_failed", max(exit_code, 1)
            report["results"][video_id] = {"status": "failed", "errorCode": code}
            if exit_code in (3, 4):
                report["stopReason"] = code
                progress()
                break
        progress()
    report["finishedAt"] = datetime.now(timezone.utc).isoformat()
    progress()
    emit({"mode": "transcribe", "counts": report["counts"], "errorCode": report.get("stopReason")})
    return exit_code


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, help="Private curation decisions; published-only by default")
    parser.add_argument("--output", type=Path, default=Path(".local/transcripts"))
    parser.add_argument("--only", action="append", help="Exactly one authorized manifest ID")
    parser.add_argument("--allow-candidates", action="store_true")
    parser.add_argument("--report", type=Path, help="Transcription-only report; default OUTPUT/batch.json")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--inspect", action="store_true")
    modes.add_argument("--check", action="store_true")
    modes.add_argument("--quarantine-invalid", action="store_true")
    parser.add_argument("--audio-format", default="bestaudio", help="Explicit selector; no automatic format retries")
    args = parser.parse_args(argv)
    if args.only is not None:
        if len(args.only) != 1:
            parser.error("--only must appear exactly once")
        args.only = args.only[0]
    if args.check:
        if args.manifest or args.only or args.allow_candidates or args.report:
            parser.error("--check is runtime-only and accepts no manifest selection/report")
    elif not args.manifest:
        parser.error("manifest modes require --manifest")
    if args.quarantine_invalid and not args.only:
        parser.error("--quarantine-invalid requires exactly one authorized --only")
    if args.report and (args.inspect or args.quarantine_invalid):
        parser.error("--report is for transcription only")
    os.umask(0o077)

    def interrupted(*_):
        raise KeyboardInterrupt()

    previous = signal.signal(signal.SIGTERM, interrupted)
    mode = "check" if args.check else "inspect" if args.inspect else "quarantine" if args.quarantine_invalid else "transcribe"
    try:
        if args.check:
            _, _, engine_version = runtime_check()
            emit({"mode": "check", "ok": True, "model": MODEL_REPO, "modelRevision": MODEL_REVISION, "engineVersion": engine_version})
            return 0
        # Lock before even reading the manifest; busy runs perform no repairs/reports.
        with output_lock(args.output):
            ids = load_manifest(args.manifest, args.allow_candidates, args.only)
            if args.inspect:
                results = {video_id: inspect_artifact(args.output, video_id) for video_id in ids}
                emit({"mode": "inspect", "results": results})
                return 2 if any(item["status"] == "invalid" for item in results.values()) else 0
            if args.quarantine_invalid:
                result = quarantine_invalid(args.output, ids[0])
                emit(result)
                return 2 if result["status"] == "invalid" else 0
            return run_transcription(args, ids)
    except LockBusy:
        emit({"status": "locked"})
        return 6
    except KeyboardInterrupt:
        emit({"mode": mode, "errorCode": "interrupted"})
        return 130
    except MissingRuntime:
        emit({"mode": "check", "ok": False, "model": MODEL_REPO, "modelRevision": MODEL_REVISION, "errorCode": "runtime_or_cache_missing"})
        return 3
    except Exception:
        if mode == "quarantine":
            emit({"mode": mode, "videoId": args.only, "status": "invalid", "moved": [], "missing": [], "errorCode": "invalid_artifact"})
        else:
            emit({"mode": mode, "errorCode": "invalid_input_or_report"})
        return 2
    finally:
        signal.signal(signal.SIGTERM, previous)


if __name__ == "__main__":
    raise SystemExit(main())
