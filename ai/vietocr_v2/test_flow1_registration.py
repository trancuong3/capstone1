"""Catch local dataset errors before starting a large upload."""
from __future__ import annotations

import hashlib
import json
import sys

import pytest
from PIL import Image

from . import flow2_register as cli
from .contracts import DatasetRow, sha256_file, write_jsonl


def _manifest(folder, *, labels=("Bé đi học", "Đọc sách"), source="FLOW2_EXTERNAL"):
    folder.mkdir(exist_ok=True)
    external = source == "FLOW2_EXTERNAL"
    rows = []
    for i, label in enumerate(labels):
        image = folder / f"{i}.png"
        Image.new("RGB", (80 + i, 24), "white" if external else "tan").save(image)
        rows.append(DatasetRow(image.name, label, f"{source}-{i}", source, "train" if i == 0 else "validation",
                               sha256_file(image), external, f"human-{i}" if external else None))
    manifest = folder / "source.jsonl"
    write_jsonl(manifest, rows)
    if not external:
        (folder / "provenance.json").write_text(json.dumps([
            {"image": row.image, "generator": "trdg", "seed": i} for i, row in enumerate(rows)
        ]), encoding="utf-8")
    return manifest


def _offline(*args, **kwargs):
    pytest.fail("invalid or check-only registrations must never upload")


def test_check_only_needs_no_credentials_and_resolves_each_relative_manifest(tmp_path, monkeypatch, capsys):
    external = _manifest(tmp_path / "real")
    synthetic = _manifest(tmp_path / "synthetic", source="FLOW2_TRDG")
    monkeypatch.delenv("VIREAD_API_BASE", raising=False)
    monkeypatch.delenv("VIREAD_ADMIN_BEARER", raising=False)
    monkeypatch.setattr(cli, "_api_call", _offline)
    from . import train
    monkeypatch.setitem(train.PROFILES["FLOW1_EXTERNAL_TRDG"], "sample_volume_limits",
                        {"FLOW2_EXTERNAL": (2, 2), "FLOW2_TRDG": (2, 2)})
    monkeypatch.setattr(sys, "argv", ["flow1_register", "--check-only", "--external-manifest", str(external),
                        "--trdg-manifest", str(synthetic), "--trdg-provenance", str(synthetic.with_name("provenance.json"))])
    cli.main()
    report = json.loads(capsys.readouterr().out)[0]
    assert report["source_flow"] == "FLOW2_EXTERNAL_TRDG"
    assert report["sample_count"] == 4
    assert report["split_counts"] == {"train": 2, "validation": 2}
    assert report["check_only"] is True


@pytest.mark.parametrize("label", ["Dòng lỗi 🚗", "\u200b", "A\tB"])
def test_bad_last_label_fails_before_first_upload(tmp_path, monkeypatch, label):
    manifest = _manifest(tmp_path, labels=("Bé học", label))
    monkeypatch.setattr(cli, "_api_call", _offline)
    with pytest.raises(ValueError, match="label"):
        cli.register_datasets(api_base="https://example.invalid", bearer_token="test", external_manifest=manifest)


def test_label_must_fit_decoder_after_typographic_normalization(tmp_path, monkeypatch):
    config = cli.load_original_config()
    limit = config["transformer"]["max_seq_length"] - 2  # GO and EOS are part of the input.
    at_limit = "A" * (limit - 3) + "…"
    assert len(cli._label_for_locked_vocabulary(at_limit, config["vocab"])) == limit
    manifest = _manifest(tmp_path, labels=("Bé học", at_limit + "B"))
    monkeypatch.setattr(cli, "_api_call", _offline)
    with pytest.raises(ValueError, match="label.*1022"):
        cli.register_datasets(api_base="https://example.invalid", bearer_token="test", external_manifest=manifest)


@pytest.mark.parametrize("field", ["label", "annotation_id", "sample_id", "group_id"])
def test_locked_test_nulls_are_not_converted_to_reference_text(tmp_path, field):
    Image.new("RGB", (80, 24), "white").save(tmp_path / "line.png")
    item = {"sample_id": "sample", "group_id": "doc", "annotation_id": "ann",
            "image": "line.png", "label": "Bé đọc", "verified": True}
    item[field] = None
    path = tmp_path / "locked.json"
    path.write_text(json.dumps([item]), encoding="utf-8")
    with pytest.raises(ValueError, match="Locked Test"):
        cli.register_datasets(api_base="", bearer_token="", check_only=True, locked_test_manifest=path)


def test_unreadable_jpeg_pixels_rejected_before_upload(tmp_path):
    path = tmp_path / "crop.jpg"
    Image.new("RGB", (240, 40), "white").save(path)
    path.write_bytes(path.read_bytes()[:-24])
    with pytest.raises(ValueError, match="image"):
        cli._verify_image(path)


def test_missing_annotation_text_is_not_used_as_training_label(tmp_path):
    from .flow1_prepare import match_external_annotations

    page = tmp_path / "page.png"
    Image.new("RGB", (160, 88), "white").save(page)
    annotations = [{"image": str(page), "annotation_id": "line-1", "group_id": "doc",
                    "label": None, "verified": True, "bbox": [8, 10, 140, 35]}]
    with pytest.raises(ValueError, match="label"):
        match_external_annotations(annotations, _offline, tmp_path / "out")


def test_duplicate_content_across_sources_detected_before_upload(tmp_path, monkeypatch):
    real = _manifest(tmp_path / "real")
    synthetic = _manifest(tmp_path / "generated", source="FLOW2_TRDG")
    image = synthetic.parent / "0.png"
    digest = sha256_file(image)
    image.write_bytes((real.parent / "0.png").read_bytes())
    synthetic.write_text(synthetic.read_text(encoding="utf-8").replace(digest, sha256_file(image)), encoding="utf-8")
    monkeypatch.setattr(cli, "_api_call", _offline)
    with pytest.raises(ValueError, match="duplicate image"):
        cli.register_datasets(api_base="https://example.invalid", bearer_token="test", external_manifest=real,
                              trdg_manifest=synthetic, trdg_provenance=synthetic.with_name("provenance.json"))


def test_combined_version_with_insufficient_data_fails_before_upload(tmp_path, monkeypatch):
    real = _manifest(tmp_path / "real")
    synthetic = _manifest(tmp_path / "generated", source="FLOW2_TRDG")
    monkeypatch.setattr(cli, "_api_call", _offline)
    with pytest.raises(ValueError, match="20,000"):
        cli.register_datasets(api_base="https://example.invalid", bearer_token="test", external_manifest=real,
                              trdg_manifest=synthetic, trdg_provenance=synthetic.with_name("provenance.json"))


def test_locked_test_overlap_detected_before_upload(tmp_path, monkeypatch):
    real = _manifest(tmp_path)
    locked = tmp_path / "locked.json"
    locked.write_text(json.dumps([{"sample_id": "a", "group_id": "other", "verified": True, "label": "Bé",
                                   "annotation_id": "test", "image": "0.png"}]), encoding="utf-8")
    monkeypatch.setattr(cli, "_api_call", _offline)
    with pytest.raises(ValueError, match="Locked Test"):
        cli.register_datasets(api_base="https://example.invalid", bearer_token="test", external_manifest=real,
                              locked_test_manifest=locked)


def test_interrupted_upload_reuses_only_server_confirmed_objects_for_this_api(tmp_path, monkeypatch):
    real = _manifest(tmp_path)
    state = tmp_path / "resume.sqlite"
    uploads = []
    failures = [False, True]

    def upload(session, method, url, **kwargs):
        if url.endswith("/objects"):
            name, data, _ = kwargs["files"]["file"]
            uploads.append(name)
            if failures and failures.pop(0):
                raise TimeoutError("interrupted")
            digest = hashlib.sha256(data).hexdigest()
            return {"image_sha256": digest, "image_storage_path": f"ocr-training/flow1/external/{digest}-{name}"}
        assert len(kwargs["json"]["samples"]) == 2
        assert kwargs["timeout"][1] >= 300
        return {"id": "saved"}

    monkeypatch.setattr(cli, "_api_call", upload)
    kwargs = dict(api_base="https://example.invalid", bearer_token="private-fake-token",
                  external_manifest=real, upload_state=state)
    with pytest.raises(TimeoutError):
        cli.register_datasets(**kwargs)
    assert cli.register_datasets(**kwargs)[0]["dataset_version"]["id"] == "saved"
    assert uploads == ["0.png", "1.png", "1.png"]
    assert b"private-fake-token" not in state.read_bytes()
    cli.register_datasets(**{**kwargs, "api_base": "https://another.invalid"})
    assert uploads[-2:] == ["0.png", "1.png"]


def test_large_dataset_registration_allows_server_verification_time():
    assert cli._registration_timeout(20_500)[1] > 300
    assert cli._registration_timeout(51_000)[1] >= cli._registration_timeout(20_500)[1]
    assert cli._registration_timeout(51_000)[0] == 15


def test_duplicate_external_annotation_fails_before_writing_over_a_crop(tmp_path):
    from .flow1_prepare import match_external_annotations

    page = tmp_path / "trang.png"
    Image.new("RGB", (160, 88), "white").save(page)
    annotations = [{"image": str(page), "annotation_id": "same", "group_id": "doc", "label": "Bé",
                    "verified": True, "bbox": [8, y, 140, y + 25]} for y in (10, 50)]
    with pytest.raises(ValueError, match="unique"):
        match_external_annotations(annotations, _offline, tmp_path / "out")
    assert not list((tmp_path / "out").rglob("*.png"))


def test_external_dataset_handles_numeric_ids_and_vietnamese_annotated_paths(tmp_path):
    from .flow1_prepare import match_external_annotations

    page = tmp_path / "trang số một.png"
    Image.new("RGB", (160, 88), "white").save(page)
    annotations = [{"image": str(page), "annotation_id": 1234, "group_id": "doc", "label": "Bé",
                    "verified": True, "bbox": [8, 10, 140, 35]}]
    detector = lambda p: [[[8, 10], [140, 10], [140, 35], [8, 35]]]
    rows, review = match_external_annotations(annotations, detector, tmp_path / "out")
    assert not review and rows[0].annotation_id == "1234"


def test_dbnet_detector_reads_unicode_paths_without_opencv_filename_conversion(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from .flow2_prepare import _load_dbnet_detector

    cv2 = pytest.importorskip("cv2")
    page = tmp_path / "trang tiếng Việt.png"
    Image.new("RGB", (104, 46), "white").save(page)
    detector = SimpleNamespace(text_detector=lambda arr: ([arr.shape], None))
    monkeypatch.setitem(sys.modules, "app.services.ocr_engine",
                        SimpleNamespace(_get_ocr_engines=lambda: (detector, None)))
    monkeypatch.setattr(cv2, "imread", lambda path: None)
    assert _load_dbnet_detector()(str(page)) == [(46, 104, 3)]
