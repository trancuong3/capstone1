"""Exercise the actual dataset handoff from the queue to the VietOCR trainer."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path

import pytest

from .colab_worker import ColabWorker
from .contracts import DatasetRow, load_jsonl, sha256_file
from .train import _validate_dataset_receipt


def _flow1_snapshot(tmp_path):
    items = []
    payloads = {}
    for source in ("FLOW2_EXTERNAL", "FLOW2_TRDG"):
        for split in ("train", "validation", "holdout"):
            key = f"{source}-{split}"
            payloads[key] = key.encode()
            items.append({
                "source_flow": source, "sample_id": key, "group_id": key, "split": split,
                "image_sha256": hashlib.sha256(payloads[key]).hexdigest(), "label": "Bé đi học",
                "annotation_id": f"human-{key}" if source == "FLOW2_EXTERNAL" else None,
                "verified": source == "FLOW2_EXTERNAL",
            })
    receipt = tmp_path / "registered.json"
    receipt.write_text(json.dumps({
        "schema": "viread-dataset-v1", "source_flow": "FLOW2_EXTERNAL_TRDG", "samples": items,
    }), encoding="utf-8")
    api_items = [
        {**{k: v for k, v in item.items() if k not in ("verified", "annotation_id")},
         "source_annotation_id": item["sample_id"], "image_url": item["sample_id"]}
        for item in items
    ]
    return receipt, api_items, payloads


def test_colab_preserves_verified_annotations_and_never_downloads_holdout(tmp_path, monkeypatch):
    receipt, items, payloads = _flow1_snapshot(tmp_path)
    dataset = {"manifest_url": "receipt", "version_sha256": sha256_file(receipt)}
    downloaded = []
    worker = ColabWorker("https://example.invalid", "x" * 32, tmp_path)

    def fetch(url, destination, expected_sha256, **_kwargs):
        downloaded.append(url)
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(receipt.read_bytes() if url == "receipt" else payloads[url])
        assert sha256_file(destination) == expected_sha256

    monkeypatch.setattr(worker, "_fetch_artifact", fetch)
    # A retry must replace an obsolete or interrupted local JSONL, never the receipt.
    (tmp_path / "training.jsonl").write_text("incomplete", encoding="utf-8")
    with worker.session:
        manifest, sealed, _ = worker.materialize_dataset("job", dataset, items, tmp_path)
    assert not any(url.endswith("holdout") for url in downloaded)
    rows = load_jsonl(manifest)
    assert len(rows) == 4
    assert all(row.verified == (row.source_flow == "FLOW2_EXTERNAL") for row in rows)
    assert rows[0].annotation_id == "human-FLOW2_EXTERNAL-train"
    assert sealed.read_bytes() == receipt.read_bytes()
    counts = _validate_dataset_receipt(rows, str(sealed), dataset["version_sha256"])
    assert counts == {"FLOW2_EXTERNAL": 3, "FLOW2_TRDG": 3}


def test_training_receipt_requires_exact_train_validation_and_original_verification(tmp_path):
    receipt, items, _ = _flow1_snapshot(tmp_path)
    rows = [
        DatasetRow("unused", item["label"], item["group_id"], item["source_flow"],
                   item["split"], item["image_sha256"], item["source_flow"] == "FLOW2_EXTERNAL",
                   f"human-{item['sample_id']}" if item["source_flow"] == "FLOW2_EXTERNAL" else None)
        for item in items if item["split"] != "holdout"
    ]
    assert _validate_dataset_receipt(rows, str(receipt), sha256_file(receipt))["FLOW2_TRDG"] == 3
    with pytest.raises(ValueError, match="differ"):
        _validate_dataset_receipt(rows[:-1], str(receipt), sha256_file(receipt))
    raw = json.loads(receipt.read_text(encoding="utf-8"))
    for key, invalid in (("verified", False), ("annotation_id", None), ("split", "locked_test")):
        bad = {**raw, "samples": [{**raw["samples"][0], key: invalid}, *raw["samples"][1:]]}
        receipt.write_text(json.dumps(bad), encoding="utf-8")
        with pytest.raises(ValueError):
            _validate_dataset_receipt(rows, str(receipt), sha256_file(receipt))


def test_colab_aborts_incomplete_pagination_instead_of_repeating_the_same_page(tmp_path, monkeypatch):
    worker = ColabWorker("https://example.invalid", "x" * 32, tmp_path)
    responses = iter([{"dataset": {"sample_count": 1}, "items": [], "next_offset": 0}])
    monkeypatch.setattr(worker, "call", lambda *a, **kw: next(responses))
    with worker.session, pytest.raises(ValueError, match="DATASET"):
        worker.dataset("job")


def test_colab_rejects_partial_snapshot_before_download(tmp_path, monkeypatch):
    worker = ColabWorker("https://example.invalid", "x" * 32, tmp_path)
    monkeypatch.setattr(worker, "call", lambda *a, **kw: {
        "dataset": {"sample_count": 3}, "items": [{"sample_id": "one"}], "next_offset": None,
    })
    with worker.session, pytest.raises(ValueError, match="DATASET"):
        worker.dataset("job")


def test_partial_page_disappearing_during_pagination_does_not_look_like_no_job(tmp_path, monkeypatch):
    worker = ColabWorker("https://example.invalid", "x" * 32, tmp_path)
    pages = iter([{"dataset": {"sample_count": 2}, "items": [{}], "next_offset": 1}, {"dataset": None}])
    monkeypatch.setattr(worker, "call", lambda *a, **kw: next(pages))
    with worker.session, pytest.raises(ValueError, match="DATASET_CHANGED"):
        worker.dataset("job")


def test_worker_refreshes_only_the_expired_page_and_checks_its_version(tmp_path, monkeypatch):
    import requests

    worker = ColabWorker("https://example.invalid", "x" * 32, tmp_path)
    payload = b"fixture"
    digest = hashlib.sha256(payload).hexdigest()
    receipt = b'{"schema":"viread-dataset-v1","source_flow":"FLOW1_VERIFIED","samples":[]}'
    version = hashlib.sha256(receipt).hexdigest()
    dataset = {"id": "version", "manifest_url": "receipt", "version_sha256": version, "sample_count": 201}
    item = {"sample_id": "train", "image_url": "expired", "image_sha256": digest, "group_id": "g",
            "label": "Bé đi học", "split": "train", "source_flow": "FLOW1_VERIFIED"}
    pages = []
    def get_page(method, url, params):
        pages.append(params["offset"])
        if params["offset"] == 0:
            return {"dataset": dataset, "items": [{"split": "holdout"}] * 200, "next_offset": 200}
        page_item = {**item, "image_url": "fresh" if len(pages) > 2 else "expired"}
        return {"dataset": dataset, "items": [page_item], "next_offset": None}

    def fetch(url, destination, expected_sha256, **kwargs):
        if url == "expired":
            response = requests.Response()
            response.status_code = 403
            raise requests.HTTPError(response=response)
        destination.parent.mkdir(exist_ok=True, parents=True)
        destination.write_bytes(receipt if url == "receipt" else payload)
        assert sha256_file(destination) == expected_sha256

    monkeypatch.setattr(worker, "call", get_page)
    monkeypatch.setattr(worker, "_fetch_artifact", fetch)
    with worker.session:
        metadata, items = worker.dataset("job")
        worker.materialize_dataset("job", metadata, items, tmp_path)
        assert pages == [0, 200, 200]
        monkeypatch.setattr(worker, "call", lambda *a, **kw: {
            "dataset": {**metadata, "version_sha256": "b" * 64}, "items": [{**item, "image_url": "other"}],
        })
        with pytest.raises(ValueError, match="DATASET_CHANGED"):
            worker.materialize_dataset("job", metadata, items, tmp_path / "retry")


def test_vietocr_reads_utf8_tsv_even_with_legacy_windows_locale(tmp_path, monkeypatch):
    import builtins
    cv2 = pytest.importorskip("cv2")
    np = pytest.importorskip("numpy")
    pytest.importorskip("vietocr")
    pytest.importorskip("lmdb")
    from PIL import Image
    from vietocr.tool import create_dataset
    from .train import _install_vietocr_numpy_bytes_compatibility

    def legacy_open(file, mode="r", **kwargs):
        if "b" not in mode:
            kwargs.setdefault("encoding", "cp1252")
        return builtins.open(file, mode, **kwargs)

    monkeypatch.setattr(create_dataset, "open", legacy_open, raising=False)
    _install_vietocr_numpy_bytes_compatibility(np, cv2)
    label = "Bé đi học giữa trời mưa"
    Image.new("RGB", (80, 24), "white").save(tmp_path / "line.png")
    (tmp_path / "train.tsv").write_text(f"line.png\t{label}\n", encoding="utf-8")
    path = str(tmp_path / "utf8.lmdb")
    create_dataset.createDataset(path, str(tmp_path), "train.tsv")
    with create_dataset.lmdb.open(path, readonly=True, lock=False) as env:
        with env.begin() as txn:
            assert txn.get(b"label-000000000").decode("utf-8") == label
            assert txn.get(b"image-000000000") == (tmp_path / "line.png").read_bytes()


def test_original_config_is_available_offline_and_matches_the_lock(monkeypatch):
    from . import train
    import requests

    def no_network(*args, **kwargs):
        pytest.fail("Training and evaluation must load bundled VietOCR YAML offline")

    monkeypatch.setattr(requests.Session, "request", no_network)
    config = train.load_original_config()
    assert train._assert_original_config(config) == "a26f0adfc33ffe32cdf73c7daa04c39a86a36a8ac0dcc6047fe7a4d9b4fe6dc6"
    assert config["dataset"]["image_height"] == 32


def test_flow1_cli_can_queue_an_existing_version_without_upload(monkeypatch, capsys):
    import sys
    from uuid import uuid4
    from . import flow2_register as cli

    version_id = str(uuid4())
    def queue(session, method, url, **kwargs):
        assert method == "POST"
        assert url == "https://example.invalid/books/admin/viread-training/flow1/trigger"
        assert kwargs["params"] == {"dataset_version_id": version_id}
        return {"scheduled": 1, "dataset_version_id": version_id}

    monkeypatch.setenv("VIREAD_API_BASE", "https://example.invalid/")
    monkeypatch.setenv("VIREAD_ADMIN_BEARER", "fake-for-test")
    monkeypatch.setattr(sys, "argv", ["flow1_register", "--queue-version", version_id])
    monkeypatch.setattr(cli, "_api_call", queue)
    cli.main()
    assert json.loads(capsys.readouterr().out)["scheduled"] == 1


def test_ten_step_training_can_initialize_vietocr_scheduler(tmp_path):
    torch = pytest.importorskip("torch")
    from .train import _profile_config, load_original_config

    base = load_original_config()
    cfg = _profile_config("FLOW2_ADMIN_VERIFIED", base, tmp_path, tmp_path / "train.tsv",
                          tmp_path / "valid.tsv", tmp_path, 10, 2, 123, "c" * 64)
    optimizer = torch.optim.AdamW([torch.nn.Parameter(torch.ones(1))])
    torch.optim.lr_scheduler.OneCycleLR(optimizer, total_steps=10, **cfg["optimizer"])


def test_partial_lmdb_from_a_previous_attempt_does_not_poison_retries(tmp_path):
    from types import SimpleNamespace
    from PIL import Image
    cv2 = pytest.importorskip("cv2")
    np = pytest.importorskip("numpy")
    lmdb = pytest.importorskip("lmdb")
    pytest.importorskip("vietocr")
    from .train import _install_vietocr_numpy_bytes_compatibility
    _install_vietocr_numpy_bytes_compatibility(np, cv2)
    from vietocr.model.trainer import Trainer

    name = "train_viread_v2_flow2_admin_verified_012345678901"
    with lmdb.open(str(tmp_path / name), map_size=16 * 1024 * 1024) as env:
        with env.begin(write=True) as txn:
            txn.put(b"image-000000000", b"partial")
    trainer = SimpleNamespace(config={"dataset": {"image_height": 32, "image_min_width": 32, "image_max_width": 512},
                                     "dataloader": {"num_workers": 0}}, vocab=None, batch_size=8)
    Image.new("RGB", (80, 24), "white").save(tmp_path / "line.png")
    tsv = tmp_path / "train.tsv"
    for label in ("Bé đi học", "Cây bưởi"):
        tsv.write_text(f"line.png\t{label}\n", encoding="utf-8")
        loader = Trainer.data_gen(trainer, name, str(tmp_path), "train.tsv")
        try:
            assert loader.dataset.nSamples == 1
            assert loader.dataset.read_buffer(0)[1] == label
            if os.name == "nt":
                assert (Path(loader.dataset.lmdb_path) / "data.mdb").stat().st_size <= 512 * 1024**2
        finally:
            loader.dataset.env.close()
    tsv.write_text("line.png\tBé\nmissing.png\tBưởi\n", encoding="utf-8")
    with pytest.raises(ValueError, match="LMDB"):
        Trainer.data_gen(trainer, name, str(tmp_path), "train.tsv")
    Image.new("RGB", (84, 24), "tan").save(tmp_path / "missing.png")
    loader = Trainer.data_gen(trainer, name, str(tmp_path), "train.tsv")
    try:
        assert loader.dataset.nSamples == 2
    finally:
        loader.dataset.env.close()


def test_windows_lmdb_budget_scales_with_images_instead_of_reserving_a_terabyte(tmp_path, monkeypatch):
    from .train import _windows_lmdb_map_bytes

    monkeypatch.delenv("VIREAD_WINDOWS_LMDB_MAP_SIZE_MB", raising=False)
    image = tmp_path / "line.png"
    image.write_bytes(b"example")
    tsv = tmp_path / "train.tsv"
    tsv.write_text("line.png\tBé đi học\n", encoding="utf-8")
    small = _windows_lmdb_map_bytes(tsv, tmp_path)
    assert 1 <= small // (1024 ** 2) <= 128
    with image.open("wb") as stream:
        stream.truncate(5 * 1024 ** 2)
    tsv.write_text("line.png\tBé\n" * 150, encoding="utf-8")
    assert 750 * 1024**2 < _windows_lmdb_map_bytes(tsv, tmp_path) < 2 * 1024**3
    monkeypatch.setenv("VIREAD_WINDOWS_LMDB_MAP_SIZE_MB", "64")
    assert _windows_lmdb_map_bytes(tsv, tmp_path) > 750 * 1024**2


def test_worker_retries_an_interrupted_shard_build_from_verified_candidate(tmp_path, monkeypatch):
    worker = ColabWorker("https://example.invalid", "x" * 32, tmp_path)
    chunk = b"z" * (8 * 1024**2)
    payload = chunk + b"last bytes"
    weights = tmp_path / "candidate.pth"
    weights.write_bytes(payload)
    meta = {"profile": "FLOW1_EXTERNAL_TRDG", "manifest_sha256": "a" * 64,
            "parent_checkpoint_sha256": "b" * 64, "config_sha256": "c" * 64,
            "architecture_sha256": "d" * 64, "vocabulary_sha256": "e" * 64,
            "checkpoint_sha256": sha256_file(weights), "steps": 5}
    (tmp_path / "candidate.json").write_text(json.dumps(meta), encoding="utf-8")
    cache = tmp_path / "upload-shards-8mib"
    cache.mkdir()
    orphan = cache / f"part-0000-{hashlib.sha256(chunk).hexdigest()[:12]}.bin"
    orphan.write_bytes(b"interrupted")
    job = {"id": "job", "profile": meta["profile"], "dataset_version_id": "dataset"}
    uploaded = []

    def call(method, path, **kwargs):
        if path.endswith("/runs"):
            return {"status": "RUNNING", "run_id": "run"}
        if path.endswith("/chunks"):
            assert int(kwargs["data"]["chunk_index"]) == len(uploaded)
            uploaded.append(kwargs["files"]["file"][1].read())
        else:
            assert path.endswith("/complete")
            assert kwargs["json"]["checkpoint_sha256"] == sha256_file(weights)
        return {}

    monkeypatch.setattr(worker, "call", call)
    with worker.session:
        assert worker.upload_candidate(job, meta, tmp_path) == ("run", "CANDIDATE", weights)
    assert uploaded == [chunk, b"last bytes"]
    assert orphan.read_bytes() == b"interrupted"
