from contextlib import redirect_stdout
import hashlib
import io
import json
from pathlib import Path
import os
import runpy
import tempfile
import subprocess
import sys
import unittest
from unittest import mock

transcript = runpy.run_path(
    str(Path(__file__).with_name("transcribe-local.py")), run_name="transcript_tests"
)


class TranscriptTests(unittest.TestCase):
    def test_blank_zero_length_decoder_cues_preserve_real_speech(self):
        result = {
            "text": "こんにちは",
            "segments": [
                {"start": 0.0, "end": 2.0, "text": "こんにちは"},
                {"start": 2.0, "end": 2.0, "text": "", "words": []},
            ],
        }
        self.assertEqual(
            [segment["text"] for segment in transcript["segments_from"](result)],
            ["こんにちは"],
        )

    def test_nonempty_cues_require_finite_positive_time_ranges(self):
        for start, end in [
            (0, float("nan")),
            (0, float("inf")),
            (-1, 2),
            (2, 2),
            (3, 2),
            (False, 2),
        ]:
            with self.subTest(start=start, end=end), self.assertRaises(ValueError):
                transcript["segments_from"](
                    {
                        "text": "speech",
                        "segments": [{"start": start, "end": end, "text": "speech"}],
                    }
                )

    def test_missing_timed_speech_is_not_reported_as_silence(self):
        with self.assertRaises(ValueError):
            transcript["segments_from"]({"text": "spoken words", "segments": []})
        self.assertEqual(transcript["segments_from"]({"text": "", "segments": []}), [])

    def test_vtt_time_rollover_and_literal_text(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory).resolve() / "speech.vtt"
            transcript["save_vtt"](
                path, [{"start": 59.9999, "end": 61, "text": "A&B <日本語> --> 次"}]
            )
            content = path.read_text()
            self.assertIn("00:01:00.000 --> 00:01:01.000", content)
            self.assertIn("A&amp;B &lt;日本語&gt; → 次", content)

    def test_unavailable_measurements_preserve_speech_without_inventing_scores(self):
        result = {
            "text": "日本語",
            "segments": [
                {
                    "start": 0.0,
                    "end": 2.0,
                    "text": "日本語",
                    "avg_logprob": float("nan"),
                    "words": [
                        {
                            "word": "日本語",
                            "start": float("nan"),
                            "end": 2.0,
                            "probability": float("nan"),
                        }
                    ],
                }
            ],
        }
        segments = transcript["segments_from"](result)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory).resolve() / "speech.json"
            transcript["save_json"](path, {"segments": segments})
            saved = json.loads(path.read_text())["segments"][0]
        self.assertEqual(saved["text"], "日本語")
        self.assertEqual((saved["start"], saved["end"]), (0.0, 2.0))
        self.assertIsNone(saved["avg_logprob"])
        self.assertEqual(saved["words"][0]["word"], "日本語")
        self.assertIsNone(saved["words"][0]["start"])
        self.assertIsNone(saved["words"][0]["probability"])

    def test_json_never_publishes_nonfinite_confidence(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory).resolve() / "speech.json"
            with self.assertRaises(ValueError):
                transcript["save_json"](path, {"confidence": float("nan")})
            self.assertFalse(path.exists())
            transcript["save_json"](path, {"confidence": 0.5})
            self.assertEqual(json.loads(path.read_text()), {"confidence": 0.5})


VIDEO_ID = "abcdefghijk"
OTHER_ID = "lmnopqrstuv"
SCRIPT = Path(__file__).with_name("transcribe-local.py")
GLOBALS = transcript["main"].__globals__


def artifact(segments=None):
    return {
        "youtubeId": VIDEO_ID, "engine": "mlx-whisper",
        "engineVersion": "test", "model": transcript["MODEL_REPO"],
        "modelRevision": transcript["MODEL_REVISION"],
        "machineGenerated": True, "humanReviewed": False,
        "audioDurationSeconds": 5,
        "segments": [{"start": 0, "end": 2, "text": "日本語", "words": [
            {"start": 0, "end": 2, "word": "日本語", "probability": 0.9}
        ]}] if segments is None else segments,
    }


class LocalContractTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        # macOS /var and /tmp are system symlinks; choose the actual canonical root.
        self.root = Path(self.temporary.name).resolve()
        self.output = self.root / "outputs"
        self.output.mkdir(mode=0o700)
        self.manifest = self.root / "manifest.json"
        self.write_manifest()

    def write_manifest(self, rows=None):
        self.manifest.write_text(json.dumps(
            [{"youtubeId": VIDEO_ID, "status": "published"}] if rows is None else rows
        ))

    def save_artifact(self, value=None):
        path = self.output / (VIDEO_ID + ".json")
        transcript["save_json"](path, artifact() if value is None else value)
        return path

    def invoke(self, *options):
        output = io.StringIO()
        with redirect_stdout(output):
            code = transcript["main"]([
                "--manifest", str(self.manifest), "--output", str(self.output), *options
            ])
        return code, json.loads(output.getvalue())

    def test_candidates_require_opt_in_and_hidden_never_authorized(self):
        self.write_manifest([{"youtubeId": VIDEO_ID, "status": "candidate"}])
        self.save_artifact()
        self.assertEqual(self.invoke("--inspect")[0], 2)
        code, result = self.invoke("--inspect", "--allow-candidates")
        self.assertEqual(code, 0)
        self.assertEqual(result["results"][VIDEO_ID]["status"], "valid")
        self.write_manifest([{"youtubeId": VIDEO_ID, "status": "hidden"}])
        self.assertEqual(self.invoke("--inspect", "--allow-candidates")[0], 2)

    def test_manifest_empty_is_zero_work_without_runtime(self):
        self.write_manifest([])
        with mock.patch.dict(GLOBALS, runtime_check=mock.Mock(side_effect=AssertionError)):
            code, result = self.invoke("--report", str(self.root / "run" / "report.json"))
        self.assertEqual(code, 0)
        self.assertEqual(result["counts"], {})
        saved = json.loads((self.root / "run" / "report.json").read_text())
        self.assertEqual(saved["total"], 0)
        self.assertEqual(saved["results"], {})
        self.assertFalse((self.output / "batch.json").exists())

    def test_invalid_manifest_and_selection(self):
        for rows in (
            [{"youtubeId": VIDEO_ID, "status": "published"}] * 2,
            [{"youtubeId": 3, "status": "published"}],
            [{"youtubeId": "bad", "status": "published"}], {},
        ):
            with self.subTest(rows=rows):
                self.write_manifest(rows)
                self.assertEqual(self.invoke("--inspect")[0], 2)
        self.write_manifest()
        self.assertEqual(self.invoke("--inspect", "--only", OTHER_ID)[0], 2)
        self.assertEqual(self.invoke("--quarantine-invalid", "--only", OTHER_ID)[0], 2)

    def test_modes_are_exclusive_and_quarantine_requires_one_id(self):
        for options in (
            ["--inspect", "--check"], ["--inspect", "--quarantine-invalid"],
            ["--quarantine-invalid"], ["--inspect", "--report", "x"],
            ["--quarantine-invalid", "--only", VIDEO_ID, "--only", OTHER_ID],
            ["--quarantine-invalid", "--only", VIDEO_ID, "--only", VIDEO_ID],
        ):
            result = subprocess.run(
                [sys.executable, str(SCRIPT), "--manifest", str(self.manifest),
                 "--output", str(self.output), *options],
                capture_output=True, text=True,
            )
            self.assertEqual(result.returncode, 2)
        self.assertFalse((self.output / "batch.json").exists())

    def test_exact_bytes_hash_and_vtt_only_repairs_without_runtime(self):
        path = self.output / (VIDEO_ID + ".json")
        data = json.dumps(artifact(), ensure_ascii=False, separators=(",", ":")).encode()
        path.write_bytes(data)
        vtt = self.output / (VIDEO_ID + ".vtt")
        vtt.write_text("incorrect derived VTT")
        with mock.patch.dict(GLOBALS, runtime_check=mock.Mock(side_effect=AssertionError)):
            code, result = self.invoke("--inspect")
            self.assertEqual(code, 0)
            self.assertEqual(result["results"][VIDEO_ID]["artifactSha256"], hashlib.sha256(data).hexdigest())
            self.assertEqual(path.read_bytes(), data)
            self.assertEqual(vtt.read_bytes(), transcript["vtt_bytes"](artifact()["segments"]))
            code, _ = self.invoke()
        self.assertEqual(code, 0)
        self.assertEqual(json.loads((self.output / "batch.json").read_text())["results"][VIDEO_ID]["status"], "completed")

    def test_no_speech_is_valid_and_resume_does_not_load_model(self):
        self.save_artifact(artifact([]))
        with mock.patch.dict(GLOBALS, runtime_check=mock.Mock(side_effect=AssertionError)):
            code, result = self.invoke("--inspect")
            self.assertTrue(result["results"][VIDEO_ID]["noSpeech"])
            self.assertEqual(code, 0)
            self.assertEqual(self.invoke()[0], 0)
        self.assertEqual(json.loads((self.output / "batch.json").read_text())["results"][VIDEO_ID]["status"], "no_speech_detected")

    def test_validator_rejects_provenance_times_words_and_json_extensions(self):
        mutations = [
            lambda x: x.update(engine="other"),
            lambda x: x.update(model="other"),
            lambda x: x.update(modelRevision="other"),
            lambda x: x.update(machineGenerated=1),
            lambda x: x.update(humanReviewed=True),
            lambda x: x.update(audioDurationSeconds=0),
            lambda x: x.update(audioDurationSeconds=True),
            lambda x: x["segments"][0].update(end=0),
            lambda x: x["segments"][0].update(start=True),
            lambda x: x["segments"][0].update(text=" "),
            lambda x: x["segments"][0]["words"][0].update(probability=2),
            lambda x: x["segments"][0]["words"][0].update(start=3, end=2),
            lambda x: x["segments"].append({"start": -1, "end": 3, "text": "bad"}),
        ]
        for change in mutations:
            value = artifact()
            change(value)
            with self.subTest(value=value):
                with self.assertRaises(transcript["InvalidArtifact"]):
                    transcript["validate_artifact"](value, VIDEO_ID)
        for data in (b'{"x":NaN}', b'{"x":1e999}', b'{"x":1,"x":2}'):
            with self.assertRaises(ValueError):
                transcript["decode_json"](data)

    def test_malformed_or_incompatible_files_are_preserved_not_inferred(self):
        path = self.output / (VIDEO_ID + ".json")
        for data in (b"{bad", json.dumps(dict(artifact(), modelRevision="old")).encode()):
            path.write_bytes(data)
            with mock.patch.dict(GLOBALS, runtime_check=mock.Mock(side_effect=AssertionError)):
                self.assertEqual(self.invoke("--inspect")[0], 2)
                self.assertEqual(self.invoke()[0], 2)
            self.assertEqual(path.read_bytes(), data)
            self.assertFalse((self.output / (VIDEO_ID + ".vtt")).exists())

    def test_symlinked_root_intermediate_final_manifest_and_vtt_are_refused(self):
        self.save_artifact()
        outside = self.root / "outside.json"
        outside.write_text("untouched")
        target = self.output / (VIDEO_ID + ".vtt")
        target.symlink_to(outside)
        self.assertEqual(self.invoke("--inspect")[0], 2)
        self.assertEqual(self.invoke("--quarantine-invalid", "--only", VIDEO_ID)[0], 2)
        self.assertEqual(outside.read_text(), "untouched")
        target.unlink()
        target = self.output / (VIDEO_ID + ".json")
        target.unlink()
        target.symlink_to(outside)
        self.assertEqual(self.invoke("--inspect")[0], 2)
        self.manifest.unlink()
        self.manifest.symlink_to(outside)
        self.assertEqual(self.invoke("--inspect")[0], 2)
        link = self.root / "link"
        link.symlink_to(self.output, target_is_directory=True)
        with self.assertRaises(OSError):
            with transcript["directory_fd"](link):
                pass
        child = self.output / "child"
        child.mkdir()
        with self.assertRaises(OSError):
            with transcript["directory_fd"](link / "child"):
                pass

    def test_artifact_bound_and_nonregular_files(self):
        path = self.output / (VIDEO_ID + ".json")
        with path.open("wb") as stream:
            stream.truncate(transcript["MAX_ARTIFACT_BYTES"] + 1)
        self.assertEqual(self.invoke("--inspect")[0], 2)
        path.unlink()
        os.mkfifo(path)
        self.assertEqual(self.invoke("--inspect")[0], 2)

    def test_busy_subprocess_is_minimal_and_performs_no_mutations(self):
        self.save_artifact()
        before = {p.name: p.read_bytes() for p in self.output.iterdir()}
        with transcript["output_lock"](self.output):
            lock_bytes = (self.output / ".transcribe.lock").read_bytes()
            for options in ([], ["--inspect"], ["--quarantine-invalid", "--only", VIDEO_ID]):
                result = subprocess.run(
                    [sys.executable, str(SCRIPT), "--manifest", str(self.manifest),
                     "--output", str(self.output), *options],
                    capture_output=True, text=True,
                )
                self.assertEqual(result.returncode, 6)
                self.assertEqual(json.loads(result.stdout), {"status": "locked"})
                self.assertEqual(result.stderr, "")
                self.assertFalse((self.output / "batch.json").exists())
                self.assertFalse((self.output / (VIDEO_ID + ".vtt")).exists())
                self.assertEqual((self.output / ".transcribe.lock").read_bytes(), lock_bytes)
        self.assertEqual((self.output / (VIDEO_ID + ".json")).read_bytes(), before[VIDEO_ID + ".json"])

    def test_quarantine_valid_pair_never_moves_and_invalid_pair_is_journaled(self):
        self.save_artifact()
        self.assertEqual(self.invoke("--quarantine-invalid", "--only", VIDEO_ID)[1]["status"], "valid")
        self.assertFalse((self.output / "quarantine").exists())
        path = self.output / (VIDEO_ID + ".json")
        path.write_bytes(b"invalid")
        code, result = self.invoke("--quarantine-invalid", "--only", VIDEO_ID)
        self.assertEqual((code, result["status"]), (0, "quarantined"))
        self.assertEqual(sorted(result["moved"]), [VIDEO_ID + ".json", VIDEO_ID + ".vtt"])
        archive = next((self.output / "quarantine").iterdir())
        journal = json.loads((archive / "manifest.json").read_text())
        self.assertTrue(journal["complete"])
        self.assertEqual(archive.stat().st_mode & 0o777, 0o700)
        self.assertEqual((archive / "manifest.json").stat().st_mode & 0o777, 0o600)
        self.assertEqual((archive / (VIDEO_ID + ".json")).read_bytes(), b"invalid")
        self.assertEqual(self.invoke("--inspect")[1]["results"][VIDEO_ID]["status"], "missing")
        self.assertEqual(self.invoke("--quarantine-invalid", "--only", VIDEO_ID)[1]["status"], "missing")

    def interrupted_quarantine(self):
        (self.output / (VIDEO_ID + ".json")).write_bytes(b"invalid")
        (self.output / (VIDEO_ID + ".vtt")).write_bytes(b"old VTT")
        rename = os.rename

        def interrupt_after_move(*args, **kwargs):
            rename(*args, **kwargs)
            raise KeyboardInterrupt()

        with mock.patch.object(os, "rename", side_effect=interrupt_after_move):
            self.assertEqual(self.invoke("--quarantine-invalid", "--only", VIDEO_ID)[0], 130)

    def test_quarantine_resumes_crash_between_rename_and_journal(self):
        self.interrupted_quarantine()
        self.assertEqual(self.invoke("--inspect")[0], 2)
        code, result = self.invoke("--quarantine-invalid", "--only", VIDEO_ID)
        self.assertEqual((code, result["status"]), (0, "quarantined"))
        self.assertEqual(len(result["moved"]), 2)
        self.assertEqual(len(list((self.output / "quarantine").iterdir())), 1)

    def test_quarantine_refuses_changed_source_before_any_further_move(self):
        self.interrupted_quarantine()
        path = self.output / (VIDEO_ID + ".vtt")
        path.write_bytes(b"owner replacement")
        self.assertEqual(self.invoke("--quarantine-invalid", "--only", VIDEO_ID)[0], 2)
        self.assertEqual(path.read_bytes(), b"owner replacement")

    def test_runtime_missing_and_challenge_have_distinct_exits_and_reports(self):
        with mock.patch.dict(GLOBALS, runtime_check=mock.Mock(side_effect=transcript["MissingRuntime"]())):
            self.assertEqual(self.invoke()[0], 3)
        fake_runtime = (mock.Mock(), "cached", "test")
        with mock.patch.dict(GLOBALS, runtime_check=lambda: fake_runtime,
                             download_audio=mock.Mock(side_effect=RuntimeError("Sign in to confirm you're not a bot"))):
            self.assertEqual(self.invoke()[0], 4)
        report = json.loads((self.output / "batch.json").read_text())
        self.assertEqual(report["results"][VIDEO_ID]["errorCode"], "youtube_challenge")
        self.assertEqual(list((self.output / ".audio").iterdir()), [])

    def test_interruption_is_reported_and_audio_cleaned(self):
        with mock.patch.dict(GLOBALS, runtime_check=lambda: (mock.Mock(), "cached", "test"),
                             download_audio=mock.Mock(side_effect=KeyboardInterrupt)):
            self.assertEqual(self.invoke()[0], 130)
        report = json.loads((self.output / "batch.json").read_text())
        self.assertEqual(report["results"][VIDEO_ID]["status"], "interrupted")
        self.assertEqual(list((self.output / ".audio").iterdir()), [])

    def test_report_failure_does_not_start_inference(self):
        directory = self.root / "report-directory"
        directory.mkdir()
        runtime = mock.Mock(side_effect=AssertionError)
        with mock.patch.dict(GLOBALS, runtime_check=runtime):
            self.assertEqual(self.invoke("--report", str(directory))[0], 2)
        runtime.assert_not_called()
        self.save_artifact()
        self.assertEqual(self.invoke("--report", str(self.output / (VIDEO_ID + ".json")))[0], 2)
        self.assertEqual(json.loads((self.output / (VIDEO_ID + ".json")).read_text()), artifact())

    def test_audio_recovery_only_removes_own_directories_and_not_links(self):
        audio = self.output / ".audio"
        audio.mkdir()
        own = audio / "yorimichi-asr-stale"
        own.mkdir()
        (own / "audio.part").write_bytes(b"partial")
        owner = audio / "owner-work"
        owner.mkdir()
        (owner / "keep").write_bytes(b"mine")
        (audio / "yorimichi-asr-link").symlink_to(owner, target_is_directory=True)
        with transcript["output_lock"](self.output):
            transcript["recover_audio"](self.output)
        self.assertFalse(own.exists())
        self.assertEqual((owner / "keep").read_bytes(), b"mine")
        self.assertTrue((audio / "yorimichi-asr-link").is_symlink())

    def test_check_is_offline_token_free_and_has_structured_failure(self):
        hub = mock.Mock()
        hub.snapshot_download.side_effect = RuntimeError("no local snapshot")
        imports = {"mlx_whisper": mock.Mock(), "yt_dlp": mock.Mock(), "huggingface_hub": hub}
        original_env = os.environ.copy()
        self.addCleanup(lambda: (os.environ.clear(), os.environ.update(original_env)))
        os.environ["HF_TOKEN"] = "test-do-not-use"
        output = io.StringIO()
        with mock.patch.object(importlib_for_tests(), "import_module", side_effect=lambda name: imports[name]):
            with redirect_stdout(output):
                code = transcript["main"](["--check"])
        self.assertEqual(code, 3)
        self.assertEqual(json.loads(output.getvalue())["ok"], False)
        self.assertEqual(os.environ["HF_HUB_OFFLINE"], "1")
        self.assertNotIn("HF_TOKEN", os.environ)
        self.assertEqual(hub.snapshot_download.call_args.kwargs["local_files_only"], True)
        self.assertEqual(hub.snapshot_download.call_args.kwargs["token"], False)
        self.assertEqual(hub.snapshot_download.call_args.kwargs["revision"], transcript["MODEL_REVISION"])

    def test_fresh_transcription_writes_private_valid_pair_and_exact_report_hash(self):
        mlx = mock.Mock()
        mlx.transcribe.return_value = {
            "text": "日本語",
            "segments": [{"start": 0, "end": 2, "text": "日本語"}],
        }

        def download(_video_id, directory, _format):
            path = directory / "audio.m4a"
            path.write_bytes(b"test audio")
            return path, 5

        with mock.patch.dict(GLOBALS, runtime_check=lambda: (mlx, "pinned-local", "test"),
                             download_audio=download):
            code, result = self.invoke()
        self.assertEqual(code, 0)
        self.assertEqual(result["counts"], {"completed": 1})
        self.assertNotIn("日本語", json.dumps(result, ensure_ascii=False))
        path = self.output / (VIDEO_ID + ".json")
        data = path.read_bytes()
        saved = json.loads(data)
        self.assertFalse(saved["humanReviewed"])
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertEqual((self.output / (VIDEO_ID + ".vtt")).stat().st_mode & 0o777, 0o600)
        report = json.loads((self.output / "batch.json").read_text())
        self.assertEqual(report["results"][VIDEO_ID]["artifactSha256"], hashlib.sha256(data).hexdigest())
        self.assertEqual(list((self.output / ".audio").iterdir()), [])
        self.assertEqual(mlx.transcribe.call_args.kwargs["path_or_hf_repo"], "pinned-local")
        self.assertTrue(mlx.transcribe.call_args.kwargs["word_timestamps"])

    def test_ordinary_failure_is_not_challenge_or_success(self):
        with mock.patch.dict(GLOBALS, runtime_check=lambda: (mock.Mock(), "cached", "test"),
                             download_audio=mock.Mock(side_effect=RuntimeError("download failed"))):
            self.assertEqual(self.invoke()[0], 1)
        report = json.loads((self.output / "batch.json").read_text())
        self.assertEqual(report["results"][VIDEO_ID]["errorCode"], "transcription_failed")
        self.assertEqual(list((self.output / ".audio").iterdir()), [])

    def test_oversized_invalid_json_can_be_quarantined_and_large_vtt_repaired(self):
        self.save_artifact()
        vtt = self.output / (VIDEO_ID + ".vtt")
        with vtt.open("wb") as stream:
            stream.truncate(transcript["MAX_ARTIFACT_BYTES"] + 1)
        self.assertEqual(self.invoke("--inspect")[0], 0)
        path = self.output / (VIDEO_ID + ".json")
        with path.open("wb") as stream:
            stream.truncate(transcript["MAX_ARTIFACT_BYTES"] + 1)
        self.assertEqual(self.invoke("--inspect")[0], 2)
        code, result = self.invoke("--quarantine-invalid", "--only", VIDEO_ID)
        self.assertEqual((code, result["status"]), (0, "quarantined"))

    def test_check_success_requires_both_imports_and_complete_pinned_cache(self):
        cache = self.root / "cache"
        cache.mkdir()
        for name in ("config.json", "weights.safetensors"):
            (cache / name).write_bytes(b"cached fixture")
        hub = mock.Mock()
        hub.snapshot_download.return_value = str(cache)
        imports = {"mlx_whisper": mock.Mock(), "yt_dlp": mock.Mock(), "huggingface_hub": hub}
        importer = mock.Mock(side_effect=lambda name: imports[name])
        output = io.StringIO()
        with mock.patch.object(importlib_for_tests(), "import_module", importer):
            with mock.patch.dict(GLOBALS, version=lambda _: "test"):
                with mock.patch.object(GLOBALS["shutil"], "which", return_value="/fixture/executable"):
                    with redirect_stdout(output):
                        code = transcript["main"](["--check"])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(output.getvalue()), {
            "mode": "check", "ok": True, "model": transcript["MODEL_REPO"],
            "modelRevision": transcript["MODEL_REVISION"], "engineVersion": "test",
        })
        self.assertEqual([call.args[0] for call in importer.call_args_list],
                         ["mlx_whisper", "yt_dlp", "huggingface_hub"])
        self.assertFalse((self.output / ".transcribe.lock").exists())


def importlib_for_tests():
    return GLOBALS["importlib"]


if __name__ == "__main__":
    unittest.main()
