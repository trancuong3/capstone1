from __future__ import annotations

import hashlib
import json
from pathlib import Path
import sys
import types

import pytest

from ai.vietocr_v2.artifact_store import assemble_shards, shard_file
from ai.vietocr_v2.contracts import (
    DatasetContractError,
    DatasetRow,
    assert_original_vocabulary,
    load_jsonl,
    normalize_label,
    stable_split,
    validate_rows,
    vocabulary_fingerprint,
    write_jsonl,
)
from ai.vietocr_v2.metrics import PairedLine, benchmark_metrics, edit_distance
from ai.vietocr_v2.quality_gate import GatePolicy, evaluate_gate
from ai.vietocr_v2.flow2_register import _locked_test_rows, _read_trdg_provenance
from ai.vietocr_v2.flow2_prepare import match_external_annotations
from ai.vietocr_v2.train import (
    PROFILES,
    _WidthBucketBatchSampler,
    _install_vietocr_numpy_bytes_compatibility,
    _should_resume,
    validate_flow1_sample_counts,
)
from ai.vietocr_v2.trdg_generate import generate_trdg


def test_t01_vietnamese_text_is_normalized_to_nfc():
    assert normalize_label("a\u0301") == "á"


def test_t02_blank_ground_truth_is_rejected():
    with pytest.raises(DatasetContractError):
        normalize_label("  \n")


def test_t03_vocabulary_fingerprint_is_stable():
    expected = hashlib.sha256(b'"a"').hexdigest()
    assert vocabulary_fingerprint("a") == (1, expected)


def test_t04_non_original_vocabulary_is_rejected():
    with pytest.raises(DatasetContractError, match="vocabulary"):
        assert_original_vocabulary("a")


def test_t05_page_group_split_is_deterministic():
    assert stable_split("page-1") == stable_split("page-1")


def test_t06_same_group_cannot_leak_between_splits():
    rows = [
        DatasetRow("a.png", "a", "page", "FLOW1_VERIFIED", "train", verified=True),
        DatasetRow("b.png", "b", "page", "FLOW1_VERIFIED", "validation", verified=True),
    ]
    with pytest.raises(DatasetContractError, match="leakage"):
        validate_rows(rows)


def test_t07_flow1_requires_admin_verified_revision():
    with pytest.raises(DatasetContractError, match="VERIFIED"):
        DatasetRow.from_mapping({"image": "x", "label": "xin", "group_id": "p",
                                 "source_flow": "FLOW1_VERIFIED", "split": "train"})


def test_t08_external_labels_require_annotation_provenance():
    with pytest.raises(DatasetContractError, match="annotation_id"):
        DatasetRow.from_mapping({"image": "x", "label": "xin", "group_id": "p",
                                 "source_flow": "FLOW2_EXTERNAL", "split": "train"})


def test_t09_synthetic_rows_cannot_claim_admin_verification():
    with pytest.raises(DatasetContractError, match="synthetic"):
        DatasetRow.from_mapping({"image": "x", "label": "xin", "group_id": "p",
                                 "source_flow": "FLOW2_TRDG", "split": "train", "verified": True})


def test_t10_independent_flows_cannot_be_mixed_in_a_profile_manifest():
    rows = [
        DatasetRow("a", "a", "a", "FLOW1_VERIFIED", "train", verified=True),
        DatasetRow("b", "b", "b", "FLOW2_TRDG", "train"),
    ]
    with pytest.raises(DatasetContractError, match="independent"):
        validate_rows(rows, expected_flow="FLOW1_VERIFIED")


def test_t11_image_hash_must_be_sha256():
    with pytest.raises(DatasetContractError, match="image_sha256"):
        DatasetRow.from_mapping({"image": "x", "label": "xin", "group_id": "p", "source_flow": "FLOW2_TRDG",
                                 "split": "train", "image_sha256": "deadbeef"})


def test_t11a_duplicate_image_content_is_rejected_even_when_paths_differ():
    digest = hashlib.sha256(b"same image bytes").hexdigest()
    rows = [
        DatasetRow("real.png", "xin", "page", "FLOW2_EXTERNAL", "train", digest, True, "ann-1"),
        DatasetRow("synthetic.png", "xin", "label", "FLOW2_TRDG", "train", digest),
    ]
    with pytest.raises(DatasetContractError, match="duplicate image content"):
        validate_rows(rows)


def test_t12_locked_test_cannot_enter_a_training_manifest():
    with pytest.raises(DatasetContractError, match="separately sealed"):
        DatasetRow.from_mapping({"image": "x", "label": "xin", "group_id": "p", "source_flow": "FLOW2_TRDG",
                                 "split": "locked_test"})


def test_t13_levenshtein_distance_is_exact():
    assert edit_distance("kitten", "sitting") == 3


def test_t14_cer_keeps_vietnamese_diacritics():
    line = PairedLine("page", "á", "á", "a", "sample")
    result = benchmark_metrics([line], replicates=50, seed=11)
    assert result["cer"]["candidate_error_count"] == 1


def test_t15_wer_keeps_punctuation_tokens():
    line = PairedLine("page", "xin chào,", "xin chào,", "xin chào", "sample")
    result = benchmark_metrics([line], replicates=50, seed=11)
    assert result["wer"]["candidate_error_count"] == 1


def test_t16_cluster_bootstrap_is_reproducible():
    rows = [PairedLine("page-a", "abc", "abc", "ab", "1"), PairedLine("page-b", "def", "def", "de", "2")]
    assert benchmark_metrics(rows, replicates=100, seed=9) == benchmark_metrics(rows, replicates=100, seed=9)


def test_t17_cluster_bootstrap_uses_document_groups():
    rows = [PairedLine("page-a", "abc", "abc", "ab", "1"), PairedLine("page-a", "def", "def", "de", "2")]
    result = benchmark_metrics(rows, replicates=100, seed=9)
    assert result["group_count"] == 1
    assert result["cer"]["cluster_count"] == 1


def _metrics(status: str = "win"):
    ci = [-0.02, -0.01] if status == "win" else ([0.0, 0.0] if status == "neutral" else [0.01, 0.02])
    return {"sample_count": 200, "group_count": 30,
            "cer": {"original_rate": 0.2, "candidate_rate": 0.1, "delta_candidate_minus_original": -0.1,
                    "paired_cluster_bootstrap_95ci": ci},
            "wer": {"original_rate": 0.3, "candidate_rate": 0.2, "delta_candidate_minus_original": -0.1,
                    "paired_cluster_bootstrap_95ci": ci}}


def test_t18_locked_test_manifest_hash_mismatch_fails_closed():
    result = evaluate_gate(_metrics(), paired_manifest_hash="wrong", expected_locked_manifest_hash="right")
    assert result["status"] == "EVALUATION_FAILED" and result["promotion_allowed"] is False


def test_t19_small_locked_test_is_insufficient_evidence():
    metrics = _metrics()
    metrics["sample_count"] = 2
    result = evaluate_gate(metrics, paired_manifest_hash="h", expected_locked_manifest_hash="h")
    assert result["status"] == "INSUFFICIENT_EVIDENCE"


def test_t20_non_regression_limit_blocks_promotion():
    metrics = _metrics()
    metrics["cer"]["delta_candidate_minus_original"] = 0.01
    result = evaluate_gate(metrics, paired_manifest_hash="h", expected_locked_manifest_hash="h")
    assert result["status"] == "ORIGINAL_WIN" and not result["promotion_allowed"]


def test_t21_neutral_paired_result_does_not_promote():
    result = evaluate_gate(_metrics("neutral"), paired_manifest_hash="h", expected_locked_manifest_hash="h")
    assert result["status"] == "NO_SIGNIFICANT_DIFFERENCE" and not result["promotion_allowed"]


def test_t22_passing_gate_requires_admin_approval():
    result = evaluate_gate(_metrics("win"), paired_manifest_hash="h", expected_locked_manifest_hash="h")
    assert result["status"] == "V2_WIN"
    assert result["promotion_allowed"] is True
    assert result["requires_human_approval"] is True


def test_manifest_round_trip_keeps_rows_and_file_hash(tmp_path):
    image = tmp_path / "line.png"
    image.write_bytes(b"image")
    row = DatasetRow(str(image), "xin chào", "book-page", "FLOW1_VERIFIED", "train", verified=True)
    path = tmp_path / "manifest.jsonl"
    digest = write_jsonl(path, [row])
    assert load_jsonl(path, expected_flow="FLOW1_VERIFIED") == [row]
    assert len(digest) == 64


def test_checkpoint_shards_round_trip_and_preserve_original(tmp_path):
    source = tmp_path / "candidate.pth"
    payload = bytes(range(251)) * 1000
    source.write_bytes(payload)
    manifest = shard_file(source, tmp_path / "shards", chunk_bytes=10_000)
    assembled = tmp_path / "assembled.pth"
    digest = assemble_shards(manifest, tmp_path / "shards", assembled)
    assert assembled.read_bytes() == payload
    assert digest == manifest["sha256"]
    with pytest.raises(FileExistsError):
        assemble_shards(manifest, tmp_path / "shards", source)


def test_corrupt_checkpoint_shard_is_rejected(tmp_path):
    source = tmp_path / "candidate.pth"
    source.write_bytes(b"candidate bytes")
    manifest = shard_file(source, tmp_path / "shards", chunk_bytes=5)
    (tmp_path / "shards" / manifest["chunks"][0]["name"]).write_bytes(b"bad")
    with pytest.raises(ValueError, match="integrity"):
        assemble_shards(manifest, tmp_path / "shards", tmp_path / "assembled.pth")


def test_t23_locked_test_registration_requires_human_verified_source(tmp_path):
    image = tmp_path / "locked.png"
    image.write_bytes(b"image-bytes")
    source = tmp_path / "locked.json"
    source.write_text(json.dumps([{"sample_id": "sample-1", "group_id": "book-page-1",
                                   "image": str(image), "label": "Xin chào",
                                   "annotation_id": "review-1"}]), encoding="utf-8")
    with pytest.raises(ValueError, match="verified reference"):
        _locked_test_rows(source)


def test_t24_trdg_provenance_must_be_explicit_and_unique(tmp_path):
    image = tmp_path / "synthetic.png"
    provenance = tmp_path / "provenance.json"
    provenance.write_text(json.dumps([{"image": str(image), "generator": "trdg", "seed": 7}]), encoding="utf-8")
    assert _read_trdg_provenance(provenance)[str(image.resolve())]["seed"] == 7
    provenance.write_text(json.dumps([{"image": str(image), "generator": "unknown"}]), encoding="utf-8")
    with pytest.raises(ValueError, match="TRDG generator"):
        _read_trdg_provenance(provenance)


def test_t25_public_training_profiles_map_to_separate_legacy_dataset_sources():
    assert PROFILES["FLOW1_EXTERNAL_TRDG"]["flows"] == {"FLOW2_EXTERNAL", "FLOW2_TRDG"}
    assert PROFILES["FLOW2_ADMIN_VERIFIED"]["flows"] == {"FLOW1_VERIFIED"}


def test_t26_production_gate_checks_parent_and_active_non_regression():
    metrics = _metrics("win")
    regression = {
        "candidate_rate": 0.11,
        "parent_rate": 0.10,
        "delta_candidate_minus_parent": 0.01,
        "paired_cluster_bootstrap_95ci_candidate_minus_parent": [0.002, 0.018],
    }
    metrics["parent_cer"] = regression
    metrics["parent_wer"] = regression
    metrics["active_cer"] = {"candidate_rate": 0.11, "active_rate": 0.10,
                             "delta_candidate_minus_active": 0.0,
                             "paired_cluster_bootstrap_95ci_candidate_minus_active": [-0.01, 0.0]}
    metrics["active_wer"] = metrics["active_cer"]
    result = evaluate_gate(metrics, paired_manifest_hash="h", expected_locked_manifest_hash="h")
    assert result["status"] == "ORIGINAL_WIN"
    assert result["promotion_allowed"] is False


def test_t27_non_finite_confidence_interval_fails_closed():
    metrics = _metrics("win")
    metrics["cer"]["paired_cluster_bootstrap_95ci"] = [float("nan"), -0.01]
    result = evaluate_gate(metrics, paired_manifest_hash="h", expected_locked_manifest_hash="h")
    assert result["status"] == "EVALUATION_FAILED"
    assert result["promotion_allowed"] is False
    assert PROFILES["FLOW1_EXTERNAL_TRDG"]["flows"].isdisjoint(PROFILES["FLOW2_ADMIN_VERIFIED"]["flows"])


def test_t28_flow1_enforces_the_real_and_synthetic_sample_ranges():
    validate_flow1_sample_counts({"FLOW2_EXTERNAL": 500, "FLOW2_TRDG": 20_000})
    validate_flow1_sample_counts({"FLOW2_EXTERNAL": 1_000, "FLOW2_TRDG": 50_000})
    with pytest.raises(ValueError, match="500-1,000 real and 20,000-50,000 TRDG"):
        validate_flow1_sample_counts({"FLOW2_EXTERNAL": 499, "FLOW2_TRDG": 20_000})
    with pytest.raises(ValueError, match="500-1,000 real and 20,000-50,000 TRDG"):
        validate_flow1_sample_counts({"FLOW2_EXTERNAL": 1_001, "FLOW2_TRDG": 20_000})
    with pytest.raises(ValueError, match="500-1,000 real and 20,000-50,000 TRDG"):
        validate_flow1_sample_counts({"FLOW2_EXTERNAL": 500, "FLOW2_TRDG": 50_001})


def test_t29_colab_resume_defaults_start_a_fresh_run_without_a_checkpoint(tmp_path):
    checkpoint = tmp_path / "latest.pt"
    assert _should_resume(True, checkpoint, tmp_path) is False
    checkpoint.write_bytes(b"checkpoint")
    assert _should_resume(True, checkpoint, tmp_path) is True


def test_t30_resume_refuses_best_weights_without_the_matching_training_state(tmp_path):
    (tmp_path / "best-example.pth").write_bytes(b"best weights")
    with pytest.raises(FileNotFoundError, match="resumable checkpoint is missing"):
        _should_resume(True, tmp_path / "latest.pt", tmp_path)


def test_vietocr_width_bucket_sampler_keeps_partial_batches_without_mixing_widths():
    dataset = types.SimpleNamespace(cluster_indices={
        64: [0, 1, 2],
        96: [3, 4],
        128: [5, 6, 7, 8, 9, 10],
    })
    sampler = _WidthBucketBatchSampler(dataset, batch_size=8, shuffle=False)

    batches = list(sampler)
    assert len(sampler) == 3
    assert [len(batch) for batch in batches] == [3, 2, 6]
    assert sorted(index for batch in batches for index in batch) == list(range(11))
    bucket_for_index = {
        index: bucket
        for bucket, indices in dataset.cluster_indices.items()
        for index in indices
    }
    assert all(len({bucket_for_index[index] for index in batch}) == 1 for batch in batches)


def test_vietocr_width_bucket_sampler_rejects_nonpositive_batch_size():
    dataset = types.SimpleNamespace(cluster_indices={})
    with pytest.raises(ValueError, match="batch size must be positive"):
        _WidthBucketBatchSampler(dataset, batch_size=0)


def test_vietocr_legacy_lmdb_image_validator_supports_numpy_2_bytes(tmp_path, monkeypatch):
    np = pytest.importorskip("numpy")
    cv2 = pytest.importorskip("cv2")
    lmdb = pytest.importorskip("lmdb")
    pillow_image = pytest.importorskip("PIL.Image")
    pytest.importorskip("vietocr")
    import vietocr.tool.create_dataset as vietocr_dataset
    from vietocr.loader import dataloader as vietocr_dataloader

    original_validator = vietocr_dataset.checkImageIsValid
    monkeypatch.setattr(vietocr_dataset, "checkImageIsValid", original_validator)

    original_fromstring = np.fromstring

    def numpy2_fromstring_behavior(value, *args, **kwargs):
        if isinstance(value, (bytes, bytearray, memoryview)) and not kwargs.get("sep", ""):
            raise ValueError("The binary mode of fromstring is removed, use frombuffer instead")
        return original_fromstring(value, *args, **kwargs)

    monkeypatch.setattr(np, "fromstring", numpy2_fromstring_behavior)
    monkeypatch.delattr(pillow_image, "ANTIALIAS", raising=False)
    _install_vietocr_numpy_bytes_compatibility(np, cv2)
    assert pillow_image.ANTIALIAS == pillow_image.Resampling.LANCZOS

    image = np.full((23, 57), 255, dtype=np.uint8)
    encoded_ok, encoded = cv2.imencode(".png", image)
    assert encoded_ok
    image_bytes = encoded.tobytes()
    assert vietocr_dataset.checkImageIsValid(image_bytes) == (True, 23, 57)
    assert vietocr_dataset.checkImageIsValid(b"not an encoded image") == (False, None, None)

    (tmp_path / "line-a.png").write_bytes(image_bytes)
    (tmp_path / "line-b.png").write_bytes(image_bytes)
    (tmp_path / "train.tsv").write_text(
        "line-a.png\tverified label one\nline-b.png\tverified label two\n",
        encoding="utf-8",
    )
    lmdb_path = tmp_path / "train.lmdb"
    vietocr_dataset.createDataset(str(lmdb_path), str(tmp_path), "train.tsv")

    environment = lmdb.open(str(lmdb_path), readonly=True, lock=False, readahead=False)
    try:
        with environment.begin() as transaction:
            assert transaction.get(b"image-000000000") == image_bytes
            assert transaction.get(b"label-000000000") == b"verified label one"
            assert transaction.get(b"image-000000001") == image_bytes
            assert transaction.get(b"label-000000001") == b"verified label two"
    finally:
        environment.close()

    dataset = vietocr_dataloader.OCRDataset(
        lmdb_path=str(lmdb_path),
        root_dir=str(tmp_path),
        annotation_path="train.tsv",
        vocab=types.SimpleNamespace(encode=lambda label: label),
    )
    try:
        assert dataset.nSamples == 2
        assert dataset.get_bucket(0) == 80
        assert dataset.get_bucket(1) == 80
        assert dataset.cluster_indices[80] == [0, 1]
        assert dataset.read_buffer(0)[1:] == ("verified label one", "line-a.png")
        assert dataset.read_buffer(1)[1:] == ("verified label two", "line-b.png")
        assert dataset[0]["word"] == "verified label one"
        assert dataset[1]["word"] == "verified label two"
    finally:
        dataset.env.close()

    from vietocr.model.trainer import Trainer

    trainer = types.SimpleNamespace(
        config={
            "dataset": {"image_height": 32, "image_min_width": 32, "image_max_width": 512},
            "dataloader": {"num_workers": 0},
        },
        vocab=types.SimpleNamespace(encode=lambda _label: np.array([1, 2], dtype=np.int32)),
        batch_size=8,
    )
    train_generator = Trainer.data_gen(trainer, str(lmdb_path), str(tmp_path), "train.tsv")
    try:
        batches = list(train_generator)
        assert len(batches) == 1
        assert batches[0]["img"].shape[0] == 2
        assert len(batches[0]["filenames"]) == 2
    finally:
        train_generator.dataset.env.close()


def test_t26_trdg_supports_multiple_reviewed_fonts_without_changing_ground_truth(tmp_path, monkeypatch):
    pillow = pytest.importorskip("PIL.Image")
    font_a, font_b = tmp_path / "font-a.ttf", tmp_path / "font-b.ttf"
    font_a.write_bytes(b"font-a")
    font_b.write_bytes(b"font-b")

    class FakeGenerator:
        def __init__(self, strings, count, fonts, language):
            self.strings = strings
            self.fonts = fonts

        def __iter__(self):
            yield pillow.new("RGB", (64, 24), "white"), self.strings[0]

    trdg_module = types.ModuleType("trdg")
    generator_module = types.ModuleType("trdg.generators")
    generator_module.GeneratorFromStrings = FakeGenerator
    trdg_module.generators = generator_module
    monkeypatch.setitem(sys.modules, "trdg", trdg_module)
    monkeypatch.setitem(sys.modules, "trdg.generators", generator_module)

    rows, provenance = generate_trdg(texts=["Xin chào"], font=[str(font_a), str(font_b)],
                                     output_dir=tmp_path / "generated", count_per_text=1)
    assert len(rows) == 2
    assert {row.label for row in rows} == {"Xin chào"}
    assert {item["font_sha256"] for item in provenance} == {
        hashlib.sha256(b"font-a").hexdigest(), hashlib.sha256(b"font-b").hexdigest(),
    }


def test_t27_invalid_external_boxes_go_to_review_instead_of_becoming_crops(tmp_path):
    pillow = pytest.importorskip("PIL.Image")
    image = tmp_path / "page.png"
    pillow.new("RGB", (100, 50), "white").save(image)
    annotations = [{"image": str(image), "annotation_id": "ann-1", "group_id": "page-1",
                    "bbox": [10, 10, 120, 30], "label": "Xin chào", "verified": True}]
    rows, review = match_external_annotations(annotations, lambda _path: [[[10, 10], [80, 10], [80, 30], [10, 30]]],
                                              tmp_path / "crops")
    assert rows == []
    assert review[0]["reason"] == "invalid_annotation_box"


def test_flow2_profile_hyperparams_runtime_shims_and_step0_baseline(tmp_path, monkeypatch):
    import numpy as np
    from PIL import Image
    import ai.vietocr_v2.benchmark as benchmark_mod
    from ai.vietocr_v2 import train as train_mod

    flow2_profile = PROFILES["FLOW2_ADMIN_VERIFIED"]
    assert flow2_profile["learning_rate"] == 3e-5
    assert flow2_profile["weight_decay"] == 1e-3
    assert flow2_profile["image_aug"] is False
    assert flow2_profile["valid_every"] == 200

    # Ensure np.bool shim is restored alongside np.sctypes and np.complex
    monkeypatch.delattr(np, "bool", raising=False)
    monkeypatch.setattr(train_mod, "_install_vietocr_numpy_bytes_compatibility", lambda *_a: None)
    monkeypatch.setattr("importlib.metadata.version", lambda pkg: {
        "vietocr": "0.3.12",
        "imgaug": "0.4.0",
        "prefetch-generator": "1.0.1",
        "Pillow": "11.3.0",
        "opencv-python": "4.13.0.92",
    }.get(pkg, "1.0.0"))
    fake_torch = types.SimpleNamespace(
        __version__="2.14.1+cu126",
        cuda=types.SimpleNamespace(is_available=lambda: False),
    )
    fake_tv = types.SimpleNamespace(__version__="0.29.1")
    fake_cv2 = types.SimpleNamespace(__version__="4.13.0")
    fake_vietocr = types.ModuleType("vietocr")
    fake_vietocr.model = types.ModuleType("vietocr.model")
    fake_vietocr.model.trainer = types.ModuleType("vietocr.model.trainer")
    fake_vietocr.model.trainer.Trainer = object
    fake_vietocr.tool = types.ModuleType("vietocr.tool")
    fake_vietocr.tool.config = types.ModuleType("vietocr.tool.config")
    fake_vietocr.tool.config.Cfg = object
    monkeypatch.setitem(sys.modules, "torch", fake_torch)
    monkeypatch.setitem(sys.modules, "torchvision", fake_tv)
    monkeypatch.setitem(sys.modules, "cv2", fake_cv2)
    monkeypatch.setitem(sys.modules, "vietocr", fake_vietocr)
    monkeypatch.setitem(sys.modules, "vietocr.model", fake_vietocr.model)
    monkeypatch.setitem(sys.modules, "vietocr.model.trainer", fake_vietocr.model.trainer)
    monkeypatch.setitem(sys.modules, "vietocr.tool", fake_vietocr.tool)
    monkeypatch.setitem(sys.modules, "vietocr.tool.config", fake_vietocr.tool.config)

    runtime_info = train_mod.prepare_vietocr_training_runtime()
    assert np.bool is bool
    assert runtime_info["torch_version"] == "2.14.1"
    assert hasattr(Image, "ANTIALIAS") and hasattr(benchmark_mod.Image, "ANTIALIAS")


def test_run_training_saves_step0_baseline_so_worse_steps_preserve_parent(tmp_path, monkeypatch):
    from pathlib import Path
    import numpy as np
    from PIL import Image
    import torch
    import torch.nn as nn
    from ai.vietocr_v2 import train as train_mod

    lock = json.loads((Path(train_mod.__file__).parent / "original_artifact.json").read_text(encoding="utf-8"))
    arch = lock["architecture"]
    service_dir = Path(train_mod.__file__).resolve().parents[2] / "backend" / "app" / "services"
    if str(service_dir) not in sys.path:
        sys.path.insert(0, str(service_dir))
    from viread_flow2_hygiene import LOCKED_VIETOCR_VOCAB

    base_cfg = {
        "backbone": arch["backbone"],
        "cnn": dict(arch["cnn"]),
        "seq_modeling": arch["seq_modeling"],
        "transformer": dict(arch["transformer"]),
        "vocab": LOCKED_VIETOCR_VOCAB,
        "dataset": dict(arch["input"]),
        "trainer": {},
        "aug": {},
        "optimizer": {},
        "dataloader": {},
    }

    img_t = tmp_path / "train.png"
    img_v = tmp_path / "val.png"
    for idx, p in enumerate((img_t, img_v)):
        arr = np.full((36, 120, 3), 255, dtype=np.uint8)
        arr[8:28, 10 + idx * 5 : 100 : 8] = 20
        Image.fromarray(arr).save(p, format="PNG")

    sha_t = hashlib.sha256(img_t.read_bytes()).hexdigest()
    sha_v = hashlib.sha256(img_v.read_bytes()).hexdigest()
    rows = [
        DatasetRow(str(img_t), "xin", "g-train", "FLOW1_VERIFIED", "train", image_sha256=sha_t, verified=True),
        DatasetRow(str(img_v), "chào", "g-val", "FLOW1_VERIFIED", "validation", image_sha256=sha_v, verified=True),
    ]
    manifest_path = tmp_path / "manifest.jsonl"
    write_jsonl(manifest_path, rows)
    receipt_path = tmp_path / "receipt.json"
    receipt_path.write_text(json.dumps({
        "schema": "viread-dataset-v1",
        "source_flow": "FLOW1_VERIFIED",
        "samples": [
            {"source_flow": "FLOW1_VERIFIED", "group_id": r.group_id, "split": r.split,
             "image_sha256": r.image_sha256, "label": r.label}
            for r in rows
        ],
    }, ensure_ascii=False), encoding="utf-8")
    receipt_sha = hashlib.sha256(receipt_path.read_bytes()).hexdigest()

    class TinyOcrModel(nn.Module):
        def __init__(self):
            super().__init__()
            self.cnn = nn.Linear(4, 4)
            self.decoder = nn.Linear(4, 4)

        def forward(self, img, _tgt_input, tgt_key_padding_mask=None):
            return self.decoder(self.cnn(img)).unsqueeze(1)

    parent_model = TinyOcrModel()
    parent_state = {k: v.clone() for k, v in parent_model.state_dict().items()}
    parent_path = tmp_path / "parent.pth"
    torch.save(parent_state, parent_path)

    val_losses = [0.25, 0.90, 0.80]

    class FakeTrainer:
        def __init__(self, cfg, pretrained=False):
            self.config = cfg
            self.iter = 0
            self.model = TinyOcrModel()
            self.train_gen = [{
                "img": torch.ones(2, 4),
                "tgt_input": torch.zeros(2, 4),
                "tgt_padding_mask": None,
                "tgt_output": torch.zeros(2, 4),
            }]
            self.optimizer = None
            self.scheduler = None

        def batch_to_device(self, batch):
            return batch

        def criterion(self, out, _tgt):
            return (out - 5.0).pow(2).sum()

        def validate(self):
            return val_losses.pop(0)

    monkeypatch.setattr(train_mod, "prepare_vietocr_training_runtime", lambda: {})
    monkeypatch.setitem(train_mod.PROFILES["FLOW2_ADMIN_VERIFIED"], "valid_every", 1)
    fake_trainer_mod = types.ModuleType("vietocr.model.trainer")
    fake_trainer_mod.Trainer = FakeTrainer
    fake_cfg_mod = types.ModuleType("vietocr.tool.config")
    fake_cfg_mod.Cfg = types.SimpleNamespace(load_config_from_name=lambda _name: base_cfg)
    fake_vietocr = types.ModuleType("vietocr")
    fake_vietocr.model = types.ModuleType("vietocr.model")
    fake_vietocr.model.trainer = fake_trainer_mod
    fake_vietocr.tool = types.ModuleType("vietocr.tool")
    fake_vietocr.tool.config = fake_cfg_mod
    monkeypatch.setitem(sys.modules, "vietocr", fake_vietocr)
    monkeypatch.setitem(sys.modules, "vietocr.model", fake_vietocr.model)
    monkeypatch.setitem(sys.modules, "vietocr.model.trainer", fake_trainer_mod)
    monkeypatch.setitem(sys.modules, "vietocr.tool", fake_vietocr.tool)
    monkeypatch.setitem(sys.modules, "vietocr.tool.config", fake_cfg_mod)

    res = train_mod.run_training(
        profile="FLOW2_ADMIN_VERIFIED",
        manifest_path=str(manifest_path),
        output_dir=str(tmp_path / "run_worse"),
        parent_checkpoint=str(parent_path),
        total_steps=2,
        dataset_receipt_path=str(receipt_path),
        dataset_version_sha256=receipt_sha,
        batch_size=2,
        freeze_epochs=1,
        use_fp16=False,
    )
    assert res["best_step"] == 0
    assert res["best_validation_loss"] == pytest.approx(0.25)
    exported = torch.load(res["candidate_path"], map_location="cpu", weights_only=True)
    for k, v in parent_state.items():
        assert torch.allclose(exported[k], v)

    val_losses[:] = [0.50, 0.12, 0.40]
    res2 = train_mod.run_training(
        profile="FLOW2_ADMIN_VERIFIED",
        manifest_path=str(manifest_path),
        output_dir=str(tmp_path / "run_better"),
        parent_checkpoint=str(parent_path),
        total_steps=2,
        dataset_receipt_path=str(receipt_path),
        dataset_version_sha256=receipt_sha,
        batch_size=2,
        freeze_epochs=1,
        use_fp16=False,
    )
    assert res2["best_step"] == 1
    assert res2["best_validation_loss"] == pytest.approx(0.12)
    assert res["step0_validation_loss"] == pytest.approx(0.25)
    assert res["improved_over_parent"] is False
    assert res["early_stopped"] is False
    assert res["early_stopping_patience"] == 0
    assert res2["step0_validation_loss"] == pytest.approx(0.50)
    assert res2["improved_over_parent"] is True
    assert res2["early_stopped"] is False

    manifest_better = json.loads(
        (Path(res2["candidate_path"]).with_name(f"{Path(res2['candidate_path']).stem}.manifest.json")).read_text(encoding="utf-8")
    )
    assert manifest_better["best_step"] == 1
    assert manifest_better["step0_validation_loss"] == pytest.approx(0.50)
    assert manifest_better["best_validation_loss"] == pytest.approx(0.12)
    assert manifest_better["improved_over_parent"] is True

    # Opt-in early stopping stops cleanly after N non-improving evals while keeping best checkpoint
    monkeypatch.setenv("VIETOCR_EARLY_STOPPING_PATIENCE", "2")
    val_losses[:] = [0.50, 0.20, 0.30, 0.35, 0.40, 0.45, 0.50]
    res_es = train_mod.run_training(
        profile="FLOW2_ADMIN_VERIFIED",
        manifest_path=str(manifest_path),
        output_dir=str(tmp_path / "run_early_stop"),
        parent_checkpoint=str(parent_path),
        total_steps=6,
        dataset_receipt_path=str(receipt_path),
        dataset_version_sha256=receipt_sha,
        batch_size=2,
        freeze_epochs=1,
        use_fp16=False,
    )
    assert res_es["steps"] == 3
    assert res_es["best_step"] == 1
    assert res_es["step0_validation_loss"] == pytest.approx(0.50)
    assert res_es["best_validation_loss"] == pytest.approx(0.20)
    assert res_es["improved_over_parent"] is True
    assert res_es["early_stopped"] is True
    assert res_es["early_stopping_patience"] == 2

    # An interruption before the first periodic save must leave a usable baseline.
    monkeypatch.setitem(train_mod.PROFILES["FLOW2_ADMIN_VERIFIED"], "valid_every", 200)
    val_losses[:] = [0.50, 0.25]
    interrupted = tmp_path / "run_interrupted"
    options = dict(profile="FLOW2_ADMIN_VERIFIED", manifest_path=str(manifest_path), output_dir=str(interrupted),
                   parent_checkpoint=str(parent_path), total_steps=3, dataset_receipt_path=str(receipt_path),
                   dataset_version_sha256=receipt_sha, batch_size=2, freeze_epochs=1, use_fp16=False)

    def interrupt(step, total):
        assert (step, total) == (1, 3)
        raise InterruptedError("restart")

    with pytest.raises(InterruptedError):
        train_mod.run_training(**options, progress_callback=interrupt, progress_interval_steps=1)
    assert (interrupted / "latest.pt").is_file()
    resumed = train_mod.run_training(**options, resume=True)
    assert resumed["steps"] == 3
    assert resumed["step0_validation_loss"] == pytest.approx(0.50)
    assert resumed["best_validation_loss"] == pytest.approx(0.25)


def test_paired_group_bootstrap_bit_parity_and_speed():
    import math
    import random
    import time
    from ai.vietocr_v2.metrics import aggregate_error, paired_group_bootstrap

    def naive_paired_group_bootstrap(lines, *, metric, replicates, seed, baseline="original"):
        groups = {}
        for line in lines:
            groups.setdefault(line.group_id, []).append(line)
        base_errors, total_units = aggregate_error(lines, baseline, metric)
        candidate_errors, _ = aggregate_error(lines, "candidate", metric)
        base_score = base_errors / total_units
        candidate_score = candidate_errors / total_units
        names = sorted(groups)
        rng = random.Random(seed)
        deltas = []
        for _ in range(replicates):
            sampled_names = [names[rng.randrange(len(names))] for _ in names]
            sampled = [line for name in sampled_names for line in groups[name]]
            original_n, units = aggregate_error(sampled, baseline, metric)
            candidate_n, _ = aggregate_error(sampled, "candidate", metric)
            if units:
                deltas.append(candidate_n / units - original_n / units)
        deltas.sort()
        lo = max(0, math.floor(0.025 * (len(deltas) - 1)))
        hi = min(len(deltas) - 1, math.ceil(0.975 * (len(deltas) - 1)))
        return {
            "base_errors": base_errors,
            "candidate_errors": candidate_errors,
            "total_units": total_units,
            "delta": candidate_score - base_score,
            "ci": [deltas[lo], deltas[hi]],
        }

    # 1. Bit-for-bit parity against naive resampling on Vietnamese diacritics & punctuation
    small_lines = [
        PairedLine(
            group_id=f"book-{i % 8:02d}",
            reference=f"Tiếng Việt có dấu, câu số {i}.",
            original=f"Tieng Viet co dau, cau so {i}." if i % 2 == 0 else f"Tiếng Việt có dấu, câu số {i}.",
            candidate=f"Tiếng Việt có dấu, câu số {i}." if i % 5 != 0 else f"Tiếng Việt có dấu câu số {i}",
            sample_id=f"s-{i}",
            parent=f"Tiếng Việt có dấu, câu số {i}." if i % 3 != 0 else f"Tiếng Việt co dấu, câu số {i}.",
            active=f"Tiếng Việt có dấu, câu số {i}." if i % 4 != 0 else f"Tieng Việt có dấu, câu số {i}.",
        )
        for i in range(40)
    ]
    for metric in ("cer", "wer"):
        for baseline in ("original", "parent", "active"):
            fast = paired_group_bootstrap(small_lines, metric=metric, replicates=150, seed=20261112, baseline=baseline)
            ref = naive_paired_group_bootstrap(small_lines, metric=metric, replicates=150, seed=20261112, baseline=baseline)
            assert fast[f"{baseline}_error_count"] == ref["base_errors"]
            assert fast["candidate_error_count"] == ref["candidate_errors"]
            assert fast["reference_unit_count"] == ref["total_units"]
            assert fast[f"delta_candidate_minus_{baseline}"] == ref["delta"]
            assert fast[f"paired_cluster_bootstrap_95ci_candidate_minus_{baseline}"] == ref["ci"]

    # 2. Speed test: 375 lines x 36 groups x 5,000 replicates x 6 metrics must run in < 1.0s
    lines_375 = [
        PairedLine(
            group_id=f"book-{i % 36:02d}",
            reference=f"Bé tập đọc bài số {i}: nắng vàng rực rỡ trên cánh đồng.",
            original=f"Be tap doc bai so {i}: nang vang ruc ro tren canh dong." if i % 4 == 0
                     else f"Bé tập đọc bài số {i}: nắng vàng rực rỡ trên cánh đồng.",
            candidate=f"Bé tập đọc bài số {i}: nắng vàng rực rỡ trên cánh đồng." if i % 15 != 0
                      else f"Bé tập đọc bài số {i}: nắng vàng rực rở trên cánh đồng.",
            sample_id=f"sample-{i:04d}",
            parent=f"Bé tập đọc bài số {i}: nắng vàng rực rỡ trên cánh đồng." if i % 10 != 0
                   else f"Bé tập đọc bài số {i}: nắng vàng rục rỡ trên cánh đồng.",
            active=f"Bé tập đọc bài số {i}: nắng vàng rực rỡ trên cánh đồng." if i % 10 != 0
                   else f"Bé tập đọc bài số {i}: nắng vàng rục rỡ trên cánh đồng.",
        )
        for i in range(375)
    ]
    started = time.perf_counter()
    full_metrics = benchmark_metrics(lines_375, replicates=5_000, seed=20261112)
    elapsed = time.perf_counter() - started
    assert full_metrics["sample_count"] == 375
    assert full_metrics["group_count"] == 36
    assert set(full_metrics.keys()) >= {"cer", "wer", "parent_cer", "parent_wer", "active_cer", "active_wer"}
    assert elapsed < 1.0, f"375x36x5000x6 bootstrap took {elapsed:.3f}s (expected < 1.0s)"


def test_evaluate_gate_reports_failing_checks_without_breaking_v2_win():
    # V2_WIN preserves existing keys and does not add failing_checks
    win = evaluate_gate(_metrics("win"), paired_manifest_hash="h", expected_locked_manifest_hash="h")
    assert win["status"] == "V2_WIN"
    assert win["promotion_allowed"] is True
    assert win["requires_human_approval"] is True
    assert "failing_checks" not in win

    # NO_SIGNIFICANT_DIFFERENCE pinpoints exact failing (baseline, metric) pairs
    mixed = _metrics("win")
    mixed["parent_cer"] = {
        "parent_rate": 0.12,
        "candidate_rate": 0.10,
        "delta_candidate_minus_parent": -0.02,
        "paired_cluster_bootstrap_95ci_candidate_minus_parent": [-0.03, -0.01],
    }
    mixed["parent_wer"] = {
        "parent_rate": 0.21,
        "candidate_rate": 0.20,
        "delta_candidate_minus_parent": -0.01,
        "paired_cluster_bootstrap_95ci_candidate_minus_parent": [-0.02, 0.002],
    }
    mixed["active_cer"] = {
        "active_rate": 0.10,
        "candidate_rate": 0.10,
        "delta_candidate_minus_active": 0.0,
        "paired_cluster_bootstrap_95ci_candidate_minus_active": [0.0, 0.0],
    }
    mixed["active_wer"] = {
        "active_rate": 0.20,
        "candidate_rate": 0.20,
        "delta_candidate_minus_active": 0.0,
        "paired_cluster_bootstrap_95ci_candidate_minus_active": [0.0, 0.0],
    }
    neutral = evaluate_gate(mixed, paired_manifest_hash="h", expected_locked_manifest_hash="h")
    assert neutral["status"] == "NO_SIGNIFICANT_DIFFERENCE"
    assert neutral["promotion_allowed"] is False
    assert neutral["failing_checks"] == [
        {"baseline": "parent", "metric": "wer", "delta": -0.01, "ci95": [-0.02, 0.002]},
        {"baseline": "active", "metric": "cer", "delta": 0.0, "ci95": [0.0, 0.0]},
        {"baseline": "active", "metric": "wer", "delta": 0.0, "ci95": [0.0, 0.0]},
    ]

    # ORIGINAL_WIN (non-regression exceeded) reports regressing checks
    reg = _metrics("win")
    reg["wer"]["delta_candidate_minus_original"] = 0.02
    reg_res = evaluate_gate(reg, paired_manifest_hash="h", expected_locked_manifest_hash="h")
    assert reg_res["status"] == "ORIGINAL_WIN"
    assert reg_res["failing_checks"] == [
        {"baseline": "original", "metric": "wer", "delta": 0.02, "ci95": [-0.02, -0.01]},
    ]

    # INSUFFICIENT_EVIDENCE and EVALUATION_FAILED include empty failing_checks list
    small = _metrics("win")
    small["sample_count"] = 5
    insuff = evaluate_gate(small, paired_manifest_hash="h", expected_locked_manifest_hash="h")
    assert insuff["status"] == "INSUFFICIENT_EVIDENCE"
    assert insuff["failing_checks"] == []
    mismatch = evaluate_gate(_metrics("win"), paired_manifest_hash="a", expected_locked_manifest_hash="b")
    assert mismatch["status"] == "EVALUATION_FAILED"
    assert mismatch["failing_checks"] == []


def test_run_locked_benchmark_deduplicates_predictors_preprocessing_and_strips_cf(tmp_path, monkeypatch):
    from pathlib import Path
    import sys
    import types
    from PIL import Image
    from ai.vietocr_v2 import benchmark as bench_mod
    from ai.vietocr_v2.contracts import ORIGINAL_CHECKPOINT_SHA256
    monkeypatch.syspath_prepend(str(Path(bench_mod.__file__).resolve().parents[2] / "backend"))
    from app.services.viread_flow2_hygiene import LOCKED_VIETOCR_VOCAB

    img_path = tmp_path / "line.png"
    Image.new("RGB", (64, 24), "white").save(img_path, format="PNG")
    img_sha = hashlib.sha256(img_path.read_bytes()).hexdigest()

    manifest_path = tmp_path / "locked_manifest.json"
    manifest_payload = {
        "schema": "viread-locked-test-v1",
        "source_flow": "LOCKED_TEST",
        "sealed": True,
        "manifest_id": "locked-1",
        "samples": [
            {
                "sample_id": "s-1",
                "group_id": "g-1",
                "reference": "Xin\u200b chào",
                "image": str(img_path),
                "image_sha256": img_sha,
            }
        ],
    }
    manifest_path.write_text(json.dumps(manifest_payload), encoding="utf-8")
    manifest_sha = hashlib.sha256(manifest_path.read_bytes()).hexdigest()

    orig_ckpt = tmp_path / "orig.pth"
    orig_ckpt.write_bytes(b"orig")
    cand_ckpt = tmp_path / "cand.pth"
    cand_ckpt.write_bytes(b"cand")
    parent_ckpt = tmp_path / "parent.pth"
    parent_ckpt.write_bytes(b"parent-active")
    active_ckpt = tmp_path / "active.pth"
    active_ckpt.write_bytes(b"parent-active")  # Same weights as parent!

    sha_map = {
        str(manifest_path.resolve()): manifest_sha,
        str(img_path.resolve()): img_sha,
        str(orig_ckpt.resolve()): ORIGINAL_CHECKPOINT_SHA256,
        str(cand_ckpt.resolve()): "1" * 64,
        str(parent_ckpt.resolve()): "2" * 64,
        str(active_ckpt.resolve()): "2" * 64,
    }
    monkeypatch.setattr(bench_mod, "sha256_file", lambda p: sha_map[str(Path(p).resolve())])

    predictor_loads: list[str] = []
    predict_calls: list[str] = []
    preprocess_calls = [0]

    class FakePredictor:
        def __init__(self, weights: str):
            self.weights = weights

        def predict(self, _img):
            predict_calls.append(Path(self.weights).name)
            return "Xin\u200b chào"

    def fake_predictor(_cfg, weights: str):
        predictor_loads.append(Path(weights).name)
        return FakePredictor(weights)

    def fake_preprocess(img):
        preprocess_calls[0] += 1
        return img

    monkeypatch.setattr(bench_mod, "_predictor", fake_predictor)
    monkeypatch.setattr(bench_mod, "_preprocess_v2_candidate_image", fake_preprocess)
    monkeypatch.setattr(bench_mod, "benchmark_metrics", lambda rows: {"sample_count": len(rows), "group_count": 1, "cer": {}, "wer": {}})
    monkeypatch.setattr(bench_mod, "evaluate_gate", lambda *_a, **_kw: {"status": "NO_SIGNIFICANT_DIFFERENCE"})

    lock = json.loads((Path(bench_mod.__file__).parent / "original_artifact.json").read_text(encoding="utf-8"))
    arch = lock["architecture"]
    base_cfg = {
        "backbone": arch["backbone"],
        "cnn": dict(arch["cnn"]),
        "seq_modeling": arch["seq_modeling"],
        "transformer": dict(arch["transformer"]),
        "vocab": LOCKED_VIETOCR_VOCAB,
        "dataset": dict(arch["input"]),
    }
    fake_torch = types.SimpleNamespace(cuda=types.SimpleNamespace(is_available=lambda: False))
    fake_cfg_mod = types.ModuleType("vietocr.tool.config")
    fake_cfg_mod.Cfg = types.SimpleNamespace(load_config_from_name=lambda _n: base_cfg)
    fake_vietocr = types.ModuleType("vietocr")
    fake_vietocr.tool = types.ModuleType("vietocr.tool")
    fake_vietocr.tool.config = fake_cfg_mod
    monkeypatch.setitem(sys.modules, "torch", fake_torch)
    monkeypatch.setitem(sys.modules, "vietocr", fake_vietocr)
    monkeypatch.setitem(sys.modules, "vietocr.tool", fake_vietocr.tool)
    monkeypatch.setitem(sys.modules, "vietocr.tool.config", fake_cfg_mod)

    out_path = tmp_path / "bench-report.json"
    report = bench_mod.run_locked_benchmark(
        manifest_path=str(manifest_path),
        expected_manifest_sha256=manifest_sha,
        original_checkpoint=str(orig_ckpt),
        candidate_checkpoint=str(cand_ckpt),
        candidate_profile="FLOW2_ADMIN_VERIFIED",
        output_path=str(out_path),
        parent_checkpoint=str(parent_ckpt),
        active_checkpoint=str(active_ckpt),
        parent_profile="FLOW2_ADMIN_VERIFIED",
        active_profile="FLOW2_ADMIN_VERIFIED",
    )
    # 3 predictors loaded instead of 4 (active shares SHA with parent)
    assert predictor_loads == ["orig.pth", "cand.pth", "parent.pth"]
    # V2 preprocessing runs ONCE per image (shared by cand, parent, active)
    assert preprocess_calls[0] == 1
    # Predict runs 3 times instead of 4 (active reuses parent's cached prediction)
    assert len(predict_calls) == 3
    assert report["outputs"][0]["reference"] == "Xin chào"
    assert report["outputs"][0]["candidate"] == "Xin chào"
    assert report["outputs"][0]["parent"] == "Xin chào"
    assert report["outputs"][0]["active"] == "Xin chào"


def test_flow2_freeze_steps_cap_and_unfreeze_resets_early_stopping(tmp_path, monkeypatch):
    import numpy as np
    from PIL import Image
    import torch
    import torch.nn as nn
    from ai.vietocr_v2 import train as train_mod

    lock = json.loads((Path(train_mod.__file__).parent / "original_artifact.json").read_text(encoding="utf-8"))
    arch = lock["architecture"]
    service_dir = Path(train_mod.__file__).resolve().parents[2] / "backend" / "app" / "services"
    if str(service_dir) not in sys.path:
        sys.path.insert(0, str(service_dir))
    from viread_flow2_hygiene import LOCKED_VIETOCR_VOCAB

    base_cfg = {
        "backbone": arch["backbone"],
        "cnn": dict(arch["cnn"]),
        "seq_modeling": arch["seq_modeling"],
        "transformer": dict(arch["transformer"]),
        "vocab": LOCKED_VIETOCR_VOCAB,
        "dataset": dict(arch["input"]),
        "trainer": {},
        "aug": {},
        "optimizer": {},
        "dataloader": {},
    }

    img_t = tmp_path / "train.png"
    img_v = tmp_path / "val.png"
    for idx, p in enumerate((img_t, img_v)):
        arr = np.full((36, 120, 3), 255, dtype=np.uint8)
        arr[8:28, 10 + idx * 5 : 100 : 8] = 20
        Image.fromarray(arr).save(p, format="PNG")

    sha_t = hashlib.sha256(img_t.read_bytes()).hexdigest()
    sha_v = hashlib.sha256(img_v.read_bytes()).hexdigest()
    rows = [
        DatasetRow(str(img_t), "xin", "g-train", "FLOW1_VERIFIED", "train", image_sha256=sha_t, verified=True),
        DatasetRow(str(img_v), "chào", "g-val", "FLOW1_VERIFIED", "validation", image_sha256=sha_v, verified=True),
    ]
    manifest_path = tmp_path / "manifest.jsonl"
    write_jsonl(manifest_path, rows)
    receipt_path = tmp_path / "receipt.json"
    receipt_path.write_text(json.dumps({
        "schema": "viread-dataset-v1",
        "source_flow": "FLOW1_VERIFIED",
        "samples": [
            {"source_flow": "FLOW1_VERIFIED", "group_id": r.group_id, "split": r.split,
             "image_sha256": r.image_sha256, "label": r.label}
            for r in rows
        ],
    }, ensure_ascii=False), encoding="utf-8")
    receipt_sha = hashlib.sha256(receipt_path.read_bytes()).hexdigest()

    class TinyOcrModel(nn.Module):
        def __init__(self):
            super().__init__()
            self.cnn = nn.Linear(4, 4)
            self.decoder = nn.Linear(4, 4)

        def forward(self, img, _tgt_input, tgt_key_padding_mask=None):
            return self.decoder(self.cnn(img)).unsqueeze(1)

    parent_path = tmp_path / "parent.pth"
    torch.save(TinyOcrModel().state_dict(), parent_path)

    batch = {
        "img": torch.ones(2, 4),
        "tgt_input": torch.zeros(2, 4),
        "tgt_padding_mask": None,
        "tgt_output": torch.zeros(2, 4),
    }
    val_losses = [0.20, 0.30, 0.35, 0.40, 0.45, 0.50]

    class FakeTrainer:
        def __init__(self, cfg, pretrained=False):
            self.config = cfg
            self.iter = 0
            self.model = TinyOcrModel()
            self.train_gen = [batch] * 100
            self.optimizer = None
            self.scheduler = None

        def batch_to_device(self, b):
            return b

        def criterion(self, out, _tgt):
            return (out - 1.0).pow(2).sum()

        def validate(self):
            return val_losses.pop(0)

    monkeypatch.setattr(train_mod, "prepare_vietocr_training_runtime", lambda: {})
    monkeypatch.setitem(train_mod.PROFILES["FLOW2_ADMIN_VERIFIED"], "valid_every", 100)
    monkeypatch.setenv("VIETOCR_EARLY_STOPPING_PATIENCE", "2")
    fake_trainer_mod = types.ModuleType("vietocr.model.trainer")
    fake_trainer_mod.Trainer = FakeTrainer
    fake_cfg_mod = types.ModuleType("vietocr.tool.config")
    fake_cfg_mod.Cfg = types.SimpleNamespace(load_config_from_name=lambda _name: base_cfg)
    fake_vietocr = types.ModuleType("vietocr")
    fake_vietocr.model = types.ModuleType("vietocr.model")
    fake_vietocr.model.trainer = fake_trainer_mod
    fake_vietocr.tool = types.ModuleType("vietocr.tool")
    fake_vietocr.tool.config = fake_cfg_mod
    monkeypatch.setitem(sys.modules, "vietocr", fake_vietocr)
    monkeypatch.setitem(sys.modules, "vietocr.model", fake_vietocr.model)
    monkeypatch.setitem(sys.modules, "vietocr.model.trainer", fake_trainer_mod)
    monkeypatch.setitem(sys.modules, "vietocr.tool", fake_vietocr.tool)
    monkeypatch.setitem(sys.modules, "vietocr.tool.config", fake_cfg_mod)

    res = train_mod.run_training(
        profile="FLOW2_ADMIN_VERIFIED",
        manifest_path=str(manifest_path),
        output_dir=str(tmp_path / "run_cap"),
        parent_checkpoint=str(parent_path),
        total_steps=1200,
        dataset_receipt_path=str(receipt_path),
        dataset_version_sha256=receipt_sha,
        batch_size=8,
        freeze_epochs=5,
        use_fp16=False,
    )
    assert res["freeze_steps"] == 240
    assert res["steps"] == 400
    assert res["early_stopped"] is True
    assert res["best_step"] == 0


def test_prepare_vietocr_runtime_accepts_abi_ranges_and_rejects_incompatible_pins(monkeypatch):
    import numpy as np
    from ai.vietocr_v2 import train as train_mod

    monkeypatch.setattr(train_mod, "_install_vietocr_numpy_bytes_compatibility", lambda *_a: None)
    fake_vietocr = types.ModuleType("vietocr")
    fake_vietocr.model = types.ModuleType("vietocr.model")
    fake_vietocr.model.trainer = types.ModuleType("vietocr.model.trainer")
    fake_vietocr.model.trainer.Trainer = object
    fake_vietocr.tool = types.ModuleType("vietocr.tool")
    fake_vietocr.tool.config = types.ModuleType("vietocr.tool.config")
    fake_vietocr.tool.config.Cfg = object
    monkeypatch.setitem(sys.modules, "vietocr", fake_vietocr)
    monkeypatch.setitem(sys.modules, "vietocr.model", fake_vietocr.model)
    monkeypatch.setitem(sys.modules, "vietocr.model.trainer", fake_vietocr.model.trainer)
    monkeypatch.setitem(sys.modules, "vietocr.tool", fake_vietocr.tool)
    monkeypatch.setitem(sys.modules, "vietocr.tool.config", fake_vietocr.tool.config)

    def _setup(np_ver: str, torch_ver: str, tv_ver: str, cv2_ver: str, vietocr_ver: str = "0.3.12", imgaug_ver: str = "0.4.0", pg_ver: str = "1.0.1"):
        monkeypatch.setattr(np, "__version__", np_ver)
        monkeypatch.setattr("importlib.metadata.version", lambda pkg: {
            "vietocr": vietocr_ver,
            "imgaug": imgaug_ver,
            "prefetch-generator": pg_ver,
            "Pillow": "11.3.0",
        }.get(pkg, "1.0.0"))
        monkeypatch.setitem(sys.modules, "torch", types.SimpleNamespace(__version__=torch_ver, cuda=types.SimpleNamespace(is_available=lambda: False)))
        monkeypatch.setitem(sys.modules, "torchvision", types.SimpleNamespace(__version__=tv_ver))
        monkeypatch.setitem(sys.modules, "cv2", types.SimpleNamespace(__version__=cv2_ver))

    _setup("2.0.2", "2.5.1+cu121", "0.20.1+cu121", "4.10.0")
    info = train_mod.prepare_vietocr_training_runtime()
    assert info["numpy_version"] == "2.0.2"
    assert info["torch_version"] == "2.5.1"
    assert info["opencv_version"] == "4.10.0"

    _setup("1.26.4", "2.14.1+cu126", "0.29.1", "4.13.0.92")
    info_126 = train_mod.prepare_vietocr_training_runtime()
    assert info_126["numpy_version"] == "1.26.4"

    _setup("1.25.2", "2.5.1", "0.20.1", "4.10.0")
    with pytest.raises(RuntimeError, match="COLAB_NUMPY_VERSION_MISMATCH"):
        train_mod.prepare_vietocr_training_runtime()

    _setup("2.4.6", "1.13.1", "0.14.1", "4.10.0")
    with pytest.raises(RuntimeError, match="COLAB_TORCH_VERSION_MISMATCH"):
        train_mod.prepare_vietocr_training_runtime()

    _setup("2.4.6", "2.5.1", "0.20.1", "3.4.18")
    with pytest.raises(RuntimeError, match="COLAB_OPENCV_VERSION_MISMATCH"):
        train_mod.prepare_vietocr_training_runtime()
