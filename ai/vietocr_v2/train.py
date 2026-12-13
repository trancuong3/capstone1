from __future__ import annotations

import argparse
import hashlib
import json
import logging
import os
import random
import re
import shutil
import tempfile
import unicodedata
from collections import Counter
from contextlib import contextmanager
from contextvars import ContextVar
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Callable
from uuid import uuid4

from .contracts import (
    ORIGINAL_CHECKPOINT_SHA256, ORIGINAL_MODEL_FAMILY, ORIGINAL_VOCAB_SHA256,
    canonical_sha256, load_jsonl, sha256_file, verified_external_annotations,
)

logger = logging.getLogger("viread.vietocr.train")

# The two public profiles follow the product flow numbering. The source_flow values
# remain legacy database identifiers so existing Admin VERIFIED rows stay readable.
PROFILES = {
    "FLOW1_EXTERNAL_TRDG": {"flows": {"FLOW2_EXTERNAL", "FLOW2_TRDG"}, "learning_rate": 1e-4, "weight_decay": 5e-4, "image_aug": True,
                             "sample_volume_limits": {"FLOW2_EXTERNAL": (500, 1_000), "FLOW2_TRDG": (20_000, 50_000)}},
    "FLOW2_ADMIN_VERIFIED": {"flows": {"FLOW1_VERIFIED"}, "learning_rate": 3e-5, "weight_decay": 1e-3, "image_aug": False, "valid_every": 200},
    # Read/resume compatibility for runs created before the public flow names were corrected.
    "FLOW1_VERIFIED": {"flows": {"FLOW1_VERIFIED"}, "learning_rate": 3e-5, "weight_decay": 1e-3, "image_aug": False, "valid_every": 200},
    "FLOW2_EXTERNAL_TRDG": {"flows": {"FLOW2_EXTERNAL", "FLOW2_TRDG"}, "learning_rate": 1e-4, "weight_decay": 5e-4, "image_aug": True},
}


def validate_flow1_sample_counts(counts: dict[str, int]) -> None:
    limits = PROFILES["FLOW1_EXTERNAL_TRDG"]["sample_volume_limits"]
    out_of_range = {
        flow: {"count": int(counts.get(flow, 0)), "minimum": minimum, "maximum": maximum}
        for flow, (minimum, maximum) in limits.items()
        if not minimum <= int(counts.get(flow, 0)) <= maximum
    }
    if out_of_range:
        raise ValueError(f"Flow 1 dataset must contain 500-1,000 real and 20,000-50,000 TRDG samples: {out_of_range}")
ORIGINAL_WEIGHTS_URL = "https://vocr.vn/data/vietocr/vgg_transformer.pth"
# The locked Transformer's 1,024 positions include VietOCR's GO and EOS tokens.
MAX_TRAINING_LABEL_LENGTH = 1024 - 2
PREPROCESSING_CONFIG = {
    "pipeline": "opencv-line-v1",
    "label_unicode_policy": "locked-vocab-typographic-punctuation-v1",
    "deskew_max_degrees": 10.0,
    "denoise_h": 3,
    "clahe_clip_limit": 2.0,
    "clahe_grid_size": [8, 8],
    "vietnamese_labels_are_never_autocorrected": True,
}


def _architecture(config: dict[str, Any]) -> dict[str, Any]:
    return {key: config.get(key) for key in ("backbone", "cnn", "transformer", "seq_modeling", "vocab")}


def load_original_config() -> dict[str, Any]:
    """Use the same checked-in YAML as the OCR worker, even on an offline retry."""
    import yaml

    directory = Path(__file__).resolve().parents[2] / "ocr_worker" / "configs"
    config = yaml.safe_load((directory / "base.yml").read_text(encoding="utf-8"))
    config.update(yaml.safe_load((directory / "vgg-transformer.yml").read_text(encoding="utf-8")))
    return config


def _assert_original_config(config: dict[str, Any]) -> str:
    from .contracts import ORIGINAL_CHECKPOINT_SHA256, ORIGINAL_VOCAB_SHA256, assert_original_vocabulary, vocabulary_fingerprint

    lock = json.loads((Path(__file__).parent / "original_artifact.json").read_text(encoding="utf-8"))
    actual = {"backbone": config.get("backbone"),
              "cnn": {key: config.get("cnn", {}).get(key) for key in ("ss", "ks", "hidden")},
              "seq_modeling": config.get("seq_modeling"), "transformer": dict(config.get("transformer", {})),
              "input": {key: config.get("dataset", {}).get(key) for key in ("image_height", "image_min_width", "image_max_width")}}
    if lock.get("checkpoint", {}).get("sha256") != ORIGINAL_CHECKPOINT_SHA256:
        raise ValueError("repository Original checkpoint lock is inconsistent")
    if lock.get("vocabulary", {}).get("canonical_json_sha256") != ORIGINAL_VOCAB_SHA256:
        raise ValueError("repository Original vocabulary lock is inconsistent")
    assert_original_vocabulary(str(config.get("vocab", "")))
    if vocabulary_fingerprint(str(config["vocab"]))[0] != lock["vocabulary"]["unicode_scalar_count"]:
        raise ValueError("VietOCR Original vocabulary length mismatch")
    if actual != lock.get("architecture"):
        raise ValueError("VietOCR Original architecture or input dimensions differ from the locked config")
    return canonical_sha256(actual)


def _profile_config(profile: str, config: dict[str, Any], data_root: Path, train_tsv: Path, valid_tsv: Path,
                    run_dir: Path, steps: int, batch_size: int, seed: int, dataset_version_sha256: str) -> dict[str, Any]:
    from copy import deepcopy

    cfg = deepcopy(config)
    cfg["device"] = "cuda" if __import__("torch").cuda.is_available() else "cpu"
    cfg["quiet"] = True
    cfg["cnn"]["pretrained"] = False
    cfg["dataset"].update({"name": f"viread_v2_{profile.lower()}_{dataset_version_sha256[:12]}", "data_root": str(data_root),
                          "train_annotation": str(train_tsv), "valid_annotation": str(valid_tsv)})
    cfg["trainer"].update({"iters": steps, "batch_size": batch_size, "print_every": 50,
                           "valid_every": int(PROFILES[profile].get("valid_every", 500)),
                           "checkpoint": str(run_dir / "latest.pt"), "export": str(run_dir / "candidate.pth"),
                           "metrics": None, "log": None})
    cfg["aug"]["image_aug"] = PROFILES[profile]["image_aug"]
    cfg["aug"]["masked_language_model"] = True
    cfg["optimizer"].update({"max_lr": PROFILES[profile]["learning_rate"]})
    # VietOCR constructs a temporary OneCycleLR even though the training loop
    # replaces it with CosineAnnealingLR. A one-step warmup divides by zero.
    if steps * cfg["optimizer"].get("pct_start", 0.3) == 1:
        cfg["optimizer"]["pct_start"] = 0.3
    cfg["training_weight_decay"] = PROFILES[profile]["weight_decay"]
    cfg["dataloader"].update({"num_workers": 0, "pin_memory": cfg["device"] == "cuda"})
    cfg["training_seed"] = seed
    return cfg


_LOCKED_VOCAB_PUNCTUATION = str.maketrans({
    "\u2018": "'", "\u2019": "'", "\u201a": "'", "\u201b": "'",
    "\u201c": '"', "\u201d": '"', "\u201e": '"', "\u201f": '"',
    "\u2010": "-", "\u2011": "-", "\u2012": "-", "\u2013": "-", "\u2014": "-",
    "\u2026": "...", "\u00a0": " ",
})


def _label_for_locked_vocabulary(label: str, vocabulary: str) -> str:
    """Map common typographic punctuation to equivalent characters in Original.

    The VietOCR Original decoder has a fixed, hash-locked vocabulary. Keep source
    labels untouched, normalize only their training/validation text view, and
    fail early with a readable codepoint for any unsupported character that
    cannot be represented without changing its meaning.
    """
    cleaned = "".join(
        ch
        for ch in unicodedata.normalize("NFC", str(label))
        if unicodedata.category(ch) != "Cf"
    )
    normalized = cleaned.translate(_LOCKED_VOCAB_PUNCTUATION)
    if not normalized.strip():
        raise ValueError("training label is blank after Unicode normalization")
    if len(normalized) > MAX_TRAINING_LABEL_LENGTH:
        raise ValueError(f"training label exceeds {MAX_TRAINING_LABEL_LENGTH} characters after normalization")
    unsupported = sorted(set(normalized).difference(vocabulary))
    if unsupported:
        details = ", ".join(f"U+{ord(char):04X} ({char!r})" for char in unsupported)
        raise ValueError(f"training label contains characters unsupported by the locked VietOCR vocabulary: {details}")
    return normalized


def _write_annotations(rows, manifest_dir: Path, root: Path, *, vocabulary: str) -> tuple[Path, Path]:
    import sys

    service_dir = Path(__file__).resolve().parents[2] / "backend" / "app" / "services"
    if str(service_dir) not in sys.path:
        sys.path.insert(0, str(service_dir))
    from viread_vietocr_v2_preprocessing import preprocess_line_image

    root.mkdir(parents=True, exist_ok=True)
    processed_root = root / "preprocessed" / PREPROCESSING_CONFIG["pipeline"]
    train_path, valid_path = root / "train.tsv", root / "validation.tsv"
    for split, target in (("train", train_path), ("validation", valid_path)):
        split_rows = [row for row in rows if row.split == split]
        count = len(split_rows)
        with target.open("w", encoding="utf-8", newline="\n") as stream:
            for idx, row in enumerate(split_rows, start=1):
                image = Path(row.image)
                if not image.is_absolute():
                    image = (manifest_dir / image).resolve()
                if not image.is_file():
                    raise ValueError(f"dataset image missing: {image}")
                if "\t" in row.label or "\n" in row.label:
                    raise ValueError("Training labels must not contain tab or newline characters")
                processed = processed_root / f"{sha256_file(image)}.png"
                if not processed.exists():
                    temporary = processed.with_suffix(".tmp.png")
                    preprocess_line_image(image, temporary)
                    temporary.replace(processed)
                label = _label_for_locked_vocabulary(row.label, vocabulary)
                stream.write(f"{processed.as_posix()}\t{label}\n")
                if idx % 500 == 0 or idx == count:
                    print(f"Preprocessed {split} crops: {idx}/{count}", flush=True)
    if not train_path.stat().st_size or not valid_path.stat().st_size:
        raise ValueError("training requires both train and validation groups")
    return train_path, valid_path


def _validate_dataset_receipt(rows, receipt_path: str, expected_version_sha256: str) -> Counter[str]:
    """Validate the complete training projection and count the full registered version."""
    receipt_file = Path(receipt_path).resolve()
    if not receipt_file.is_file() or sha256_file(receipt_file) != expected_version_sha256:
        raise ValueError("registered source dataset receipt is missing or its SHA-256 does not match")
    receipt = json.loads(receipt_file.read_text(encoding="utf-8"))
    if receipt.get("schema") != "viread-dataset-v1":
        raise ValueError("unsupported registered dataset receipt")
    source_flow = receipt.get("source_flow")
    annotations = verified_external_annotations(receipt)
    expected = Counter()
    counts: Counter[str] = Counter()
    group_splits: dict[str, str] = {}
    seen_images: set[str] = set()
    for item in receipt.get("samples", []):
        flow = item.get("source_flow", source_flow)
        split, group, digest = item["split"], item["group_id"], item["image_sha256"]
        if split not in {"train", "validation", "holdout"}:
            raise ValueError("unexpected split in training dataset receipt")
        if group_splits.setdefault(group, split) != split or digest in seen_images:
            raise ValueError("group leakage or duplicate image in registered dataset receipt")
        if flow == "FLOW2_TRDG" and item.get("verified"):
            raise ValueError("synthetic samples cannot claim verification")
        if flow == "FLOW1_VERIFIED" and item.get("verified") is False:
            raise ValueError("unverified Admin sample in training dataset receipt")
        seen_images.add(digest)
        counts[flow] += 1
        if split != "holdout":
            expected[(flow, group, split, digest, item["label"])] += 1
    actual = Counter((row.source_flow, row.group_id, row.split, row.image_sha256, row.label) for row in rows)
    if expected != actual:
        raise ValueError("local training rows differ from the registered dataset receipt")
    if any(row.source_flow == "FLOW2_EXTERNAL" and (
        not row.verified or annotations.get(row.image_sha256) != row.annotation_id
    ) for row in rows):
        raise ValueError("external training annotation differs from its verified receipt")
    return counts


def _rng_state(torch):
    state = {"python": random.getstate(), "numpy": __import__("numpy").random.get_state(), "torch": torch.get_rng_state()}
    if torch.cuda.is_available():
        state["cuda"] = torch.cuda.get_rng_state_all()
    return state


def _to_cpu_byte_tensor(torch, value: Any):
    if hasattr(value, "to"):
        return value.to(device="cpu", dtype=torch.uint8).contiguous()
    return torch.tensor(list(value), dtype=torch.uint8, device="cpu")


def _restore_rng(torch, state: dict[str, Any]) -> None:
    random.setstate(state["python"])
    __import__("numpy").random.set_state(state["numpy"])
    torch.set_rng_state(_to_cpu_byte_tensor(torch, state["torch"]))
    if "cuda" in state and torch.cuda.is_available():
        cuda_states = [_to_cpu_byte_tensor(torch, item) for item in state["cuda"]]
        torch.cuda.set_rng_state_all(cuda_states)


class _WidthBucketBatchSampler:
    """Yield complete and partial batches without mixing image-width buckets.

    VietOCR 0.3.12's ``ClusterRandomSampler`` discards every bucket tail shorter
    than the configured batch size. With a small verified dataset, that can
    leave the training DataLoader empty even when its reported length is nonzero.
    Batches must stay within a single bucket because the collator stacks images
    into one tensor and different resized widths cannot be stacked together.
    """

    def __init__(self, dataset, batch_size: int, shuffle: bool = True):
        if batch_size < 1:
            raise ValueError("VietOCR batch size must be positive")
        self.dataset = dataset
        self.batch_size = batch_size
        self.shuffle = shuffle

    def __iter__(self):
        batches = []
        for indices in self.dataset.cluster_indices.values():
            bucket = list(indices)
            if self.shuffle:
                random.shuffle(bucket)
            batches.extend(
                bucket[start : start + self.batch_size]
                for start in range(0, len(bucket), self.batch_size)
            )
        if self.shuffle:
            random.shuffle(batches)
        yield from batches

    def __len__(self) -> int:
        return sum(
            (len(indices) + self.batch_size - 1) // self.batch_size
            for indices in self.dataset.cluster_indices.values()
        )


def _windows_lmdb_map_bytes(tsv: Path, root: Path) -> int:
    """Budget for encoded crops, page rounding, three metadata keys and tree growth."""
    mib = 1024 * 1024
    minimum = max(64, int(os.getenv("VIREAD_WINDOWS_LMDB_MAP_SIZE_MB", "64"))) * mib
    estimate = 0
    with tsv.open(encoding="utf-8") as lines:
        for line in lines:
            image = root / line.split("\t", 1)[0]
            try:
                estimate += image.stat().st_size + len(line.encode("utf-8")) + 8192
            except OSError as exc:
                raise ValueError(f"VietOCR LMDB cannot read image: {image}") from exc
    return max(minimum, ((estimate * 5 // 4 + mib - 1) // mib) * mib)


def _prepare_training_lmdb(module, target: Path, data_root: str, annotation: str) -> tuple[str, int]:
    """Publish a complete, TSV-specific cache. VietOCR would reuse a half-built directory."""
    tsv = Path(data_root) / annotation
    with tsv.open("rb") as lines:
        expected = sum(1 for _ in lines)
    if not expected:
        raise ValueError("cannot create VietOCR LMDB from empty annotations")
    # Old Windows caches can be 1 TiB sparse files even for one crop. Reopening
    # either split may exhaust the paging file before the first training step.
    suffix = "-win" if os.name == "nt" else ""
    cache = target.with_name(f"{target.name}-{sha256_file(tsv)[:16]}{suffix}")
    if not cache.is_dir():
        with tempfile.TemporaryDirectory(dir=target.parent, prefix=".viread-lmdb-") as staging:
            pending = Path(staging) / "data"
            budget = getattr(module.lmdb, "_viread_map_size", None)
            if budget is None:
                module.createDataset(str(pending), data_root, annotation)
            else:
                token = budget.set(_windows_lmdb_map_bytes(tsv, Path(data_root)))
                try:
                    module.createDataset(str(pending), data_root, annotation)
                finally:
                    budget.reset(token)
            with module.lmdb.open(str(pending), readonly=True, lock=False) as env, env.begin() as txn:
                # VietOCR 0.3.12 writes the last zero-based index as num-samples
                # and silently drops images that do not decode.
                if (txn.get(b"num-samples") not in {str(expected - 1).encode(), str(expected).encode()}
                        or txn.get(f"image-{expected - 1:09d}".encode()) is None
                        or txn.get(f"image-{expected:09d}".encode()) is not None):
                    raise ValueError(f"VietOCR LMDB did not include all {expected} images from {tsv.name}")
            pending.rename(cache)
    return str(cache), expected


def _install_vietocr_numpy_bytes_compatibility(np, cv2) -> None:
    """Make VietOCR 0.3.12's LMDB image paths work with NumPy 2.x.

    Upstream VietOCR uses ``np.fromstring`` both for encoded image bytes while
    building LMDB and for the binary int32 dimensions while loading it. NumPy 2
    removed that binary-input behavior. It also uses Pillow's removed
    ``Image.ANTIALIAS`` alias while resizing samples. Adapt only these legacy
    call sites instead of changing NumPy globally or modifying installed
    packages; preserve the original VietOCR contracts.
    """
    from PIL import Image
    from vietocr.tool import create_dataset as vietocr_dataset
    from vietocr.loader import dataloader as vietocr_dataloader
    from vietocr.model import trainer as vietocr_trainer

    if not hasattr(Image, "ANTIALIAS"):
        Image.ANTIALIAS = Image.Resampling.LANCZOS

    # VietOCR 0.3.12 opens the TSV without an encoding. Bind only this module's
    # text reads to the encoding used by _write_annotations, including on Windows.
    def open_dataset_file(file, mode="r", **kwargs):
        if "b" not in mode:
            kwargs.setdefault("encoding", "utf-8")
        return open(file, mode, **kwargs)

    vietocr_dataset.open = open_dataset_file

    if os.name == "nt":
        lmdb_mod = getattr(vietocr_dataset, "lmdb", None)
        current_lmdb_open = getattr(lmdb_mod, "open", None) if lmdb_mod is not None else None
        if callable(current_lmdb_open) and not hasattr(lmdb_mod, "_viread_map_size"):
            budget = ContextVar("vietocr_lmdb_map_size", default=64 * 1024**2)

            def windows_safe_lmdb_open(*args, **kwargs):
                if kwargs.get("map_size") == 1024**4:
                    kwargs["map_size"] = budget.get()
                return current_lmdb_open(*args, **kwargs)

            # Keep the adapter local to the legacy writer. Other LMDB users,
            # including the read-only training loader, retain the original API.
            vietocr_dataset.lmdb = SimpleNamespace(open=windows_safe_lmdb_open, _viread_map_size=budget)

    current_validator = vietocr_dataset.checkImageIsValid
    if not getattr(current_validator, "_viread_numpy_bytes_compatibility", False):
        def check_image_is_valid(image_bytes):
            height = width = None
            try:
                if image_bytes is None:
                    return False, height, width
                encoded = np.frombuffer(image_bytes, dtype=np.uint8)
                image = cv2.imdecode(encoded, cv2.IMREAD_GRAYSCALE)
                if image is None:
                    return False, height, width
                height, width = (int(image.shape[0]), int(image.shape[1]))
                return bool(height * width), height, width
            except Exception:
                return False, height, width

        check_image_is_valid._viread_numpy_bytes_compatibility = True
        vietocr_dataset.checkImageIsValid = check_image_is_valid

    current_get_bucket = vietocr_dataloader.OCRDataset.get_bucket
    if not getattr(current_get_bucket, "_viread_numpy_bytes_compatibility", False):
        def get_bucket(dataset, idx):
            key = f"dim-{idx:09d}".encode()
            dimension_bytes = dataset.txn.get(key)
            if dimension_bytes is None:
                raise ValueError(f"VietOCR LMDB is missing dimension metadata for sample {idx}")
            dimensions = np.frombuffer(dimension_bytes, dtype=np.int32)
            if dimensions.size != 2:
                raise ValueError(f"VietOCR LMDB has invalid dimension metadata for sample {idx}")
            image_height, image_width = dimensions
            resized_width, _ = vietocr_dataloader.resize(
                image_width,
                image_height,
                dataset.image_height,
                dataset.image_min_width,
                dataset.image_max_width,
            )
            return resized_width

        get_bucket._viread_numpy_bytes_compatibility = True
        vietocr_dataloader.OCRDataset.get_bucket = get_bucket

    current_init = vietocr_dataloader.OCRDataset.__init__
    if not getattr(current_init, "_viread_lmdb_sample_count_compatibility", False):
        def initialize_dataset(dataset, *args, **kwargs):
            current_init(dataset, *args, **kwargs)
            cursor = dataset.txn.cursor()
            image_count = 0
            try:
                if cursor.set_range(b"image-"):
                    while cursor.key().startswith(b"image-"):
                        expected_key = f"image-{image_count:09d}".encode()
                        if cursor.key() != expected_key:
                            raise ValueError("VietOCR LMDB image keys are not contiguous")
                        if (
                            dataset.txn.get(f"label-{image_count:09d}".encode()) is None
                            or dataset.txn.get(f"dim-{image_count:09d}".encode()) is None
                        ):
                            raise ValueError(
                                f"VietOCR LMDB sample {image_count} is missing its label or dimensions"
                            )
                        image_count += 1
                        cursor.next()
            finally:
                cursor.close()
            if image_count not in (dataset.nSamples, dataset.nSamples + 1):
                raise ValueError(
                    "VietOCR LMDB sample count mismatch: metadata reports "
                    f"{dataset.nSamples}, but found {image_count} image entries"
                )
            if image_count != dataset.nSamples:
                previous_count = dataset.nSamples
                dataset.nSamples = image_count
                dataset.build_cluster_indices()
                print(
                    "VietOCR LMDB sample count corrected from "
                    f"{previous_count} to {image_count}; all stored image-label pairs are included."
                )

        initialize_dataset._viread_lmdb_sample_count_compatibility = True
        vietocr_dataloader.OCRDataset.__init__ = initialize_dataset

    current_data_gen = vietocr_trainer.Trainer.data_gen
    if not getattr(current_data_gen, "_viread_partial_bucket_batches", False):
        def data_gen(trainer, lmdb_path, data_root, annotation,
                     masked_language_model=True, transform=None):
            if lmdb_path and data_root and not Path(lmdb_path).is_absolute():
                lmdb_path = str(Path(data_root) / lmdb_path)
            expected = None
            if (lmdb_path and data_root and Path(lmdb_path).name.startswith(("train_viread_v2_", "valid_viread_v2_"))
                    and (Path(data_root) / annotation).is_file()):
                lmdb_path, expected = _prepare_training_lmdb(vietocr_dataset, Path(lmdb_path), data_root, annotation)
            dataset = vietocr_dataloader.OCRDataset(
                lmdb_path=lmdb_path,
                root_dir=data_root,
                annotation_path=annotation,
                vocab=trainer.vocab,
                transform=transform,
                image_height=trainer.config["dataset"]["image_height"],
                image_min_width=trainer.config["dataset"]["image_min_width"],
                image_max_width=trainer.config["dataset"]["image_max_width"],
            )
            if expected is not None and dataset.nSamples != expected:
                dataset.env.close()
                raise ValueError("VietOCR LMDB count differs from the training annotations")
            batch_sampler = _WidthBucketBatchSampler(dataset, trainer.batch_size, shuffle=True)
            return vietocr_trainer.DataLoader(
                dataset,
                batch_sampler=batch_sampler,
                collate_fn=vietocr_dataloader.Collator(masked_language_model),
                **trainer.config["dataloader"],
            )

        data_gen._viread_partial_bucket_batches = True
        vietocr_trainer.Trainer.data_gen = data_gen


_install_vietocr_compatibility = _install_vietocr_numpy_bytes_compatibility


@contextmanager
def _vietocr_sdpa_math_context(torch: Any, enabled: bool = True):
    """Force PyTorch 2.x MATH SDPA kernel under CUDA AMP for Turing GPUs (sm_75).

    VietOCR's ``LanguageTransformer.forward`` mixes a ``float32`` ``tgt_mask`` and
    a ``bool`` ``tgt_key_padding_mask`` under ``torch.autocast`` FP16, which
    triggers SDPA kernel ``AcceleratorError`` on Turing GPUs unless routed through
    ``SDPBackend.MATH``.
    """
    if not enabled:
        yield
        return
    attention_mod = getattr(getattr(torch, "nn", None), "attention", None)
    sdpa_kernel = getattr(attention_mod, "sdpa_kernel", None)
    sdp_backend = getattr(attention_mod, "SDPBackend", None)
    math_backend = getattr(sdp_backend, "MATH", None)
    if callable(sdpa_kernel) and math_backend is not None:
        with sdpa_kernel(math_backend):
            yield
        return
    yield


def _is_cuda_accelerator_error(torch: Any, exc: BaseException) -> bool:
    oom_cls = getattr(getattr(torch, "cuda", None), "OutOfMemoryError", None)
    if isinstance(oom_cls, type) and issubclass(oom_cls, BaseException) and isinstance(exc, oom_cls):
        return False
    accel_cls = getattr(torch, "AcceleratorError", None)
    if isinstance(accel_cls, type) and issubclass(accel_cls, BaseException) and isinstance(exc, accel_cls):
        return True
    if isinstance(exc, RuntimeError):
        detail = f"{type(exc).__name__}: {exc}".lower()
        if "acceleratorerror" in detail or "cuda error" in detail:
            return True
    return False


def _recover_cuda_after_amp_error(torch: Any) -> None:
    cuda_mod = getattr(torch, "cuda", None)
    if cuda_mod is None:
        return
    is_available = getattr(cuda_mod, "is_available", None)
    if callable(is_available):
        try:
            if not is_available():
                return
        except Exception:
            pass
    for method_name in ("synchronize", "empty_cache"):
        fn = getattr(cuda_mod, method_name, None)
        if callable(fn):
            try:
                fn()
            except Exception:
                pass


def _store_best_model(torch, model, run_dir: Path) -> tuple[Path, str]:
    """Store an immutable validation-best weights file for crash-safe resume."""
    temporary = run_dir / f".best-{uuid4().hex}.tmp"
    torch.save(model.state_dict(), temporary)
    digest = sha256_file(temporary)
    target = run_dir / f"best-{digest}.pth"
    if target.exists():
        if sha256_file(target) != digest:
            raise ValueError("existing best validation checkpoint path has different bytes")
        temporary.unlink()
    else:
        temporary.replace(target)
    return target, digest


def _prune_stale_best_models(run_dir: Path, keep: Path | None) -> None:
    """Drop obsolete validation-best weights only after latest.pt points to the current best."""
    keep_name = keep.name if keep is not None else None
    for candidate in run_dir.glob("best-*.pth"):
        if candidate.name != keep_name and re.fullmatch(r"best-[a-f0-9]{64}\.pth", candidate.name):
            candidate.unlink(missing_ok=True)


def _should_resume(requested: bool, checkpoint_path: Path, run_dir: Path) -> bool:
    if requested and not checkpoint_path.is_file():
        if any(run_dir.glob("best-*.pth")):
            raise FileNotFoundError("best validation weights exist but the resumable checkpoint is missing")
        return False
    return requested


def _parse_version_tuple(raw: str) -> tuple[int, ...]:
    base = str(raw).split("+", 1)[0].strip()
    parts: list[int] = []
    for segment in base.split("."):
        match = re.match(r"^(\d+)", segment.strip())
        if not match:
            break
        parts.append(int(match.group(1)))
    return tuple(parts)


def prepare_vietocr_training_runtime() -> dict[str, str | bool]:
    """Import the pinned training stack before a Colab worker claims a job.

    VietOCR 0.3.12 pins imgaug 0.4.0, which reads ``numpy.sctypes`` during
    import and uses the removed ``numpy.complex`` alias in one augmentation.
    Restore only those legacy compatibility names; this does not alter arrays,
    model weights, labels, or the OCR architecture.
    """
    from importlib.metadata import version as package_version

    import warnings

    import numpy as np

    if not hasattr(np, "sctypes"):
        np.sctypes = {
            "int": [np.int8, np.int16, np.int32, np.int64],
            "uint": [np.uint8, np.uint16, np.uint32, np.uint64],
            "float": [np.float16, np.float32, np.float64, np.longdouble],
            "complex": [np.complex64, np.complex128, np.clongdouble],
            "others": [np.bool_, np.object_, np.str_, np.bytes_, np.void],
        }
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", FutureWarning)
        if not hasattr(np, "complex"):
            np.complex = complex
        if not hasattr(np, "bool"):
            np.bool = bool

    import cv2
    import torch
    import torchvision
    from PIL import Image  # noqa: F401 - verify the image dependency before claim
    from prefetch_generator import background  # noqa: F401 - required by VietOCR's dataloader
    from vietocr.model.trainer import Trainer  # noqa: F401 - imports imgaug
    from vietocr.tool.config import Cfg  # noqa: F401
    _install_vietocr_numpy_bytes_compatibility(np, cv2)

    torch_version = torch.__version__.split("+", 1)[0]
    torchvision_version = torchvision.__version__.split("+", 1)[0]
    vietocr_version = package_version("vietocr")
    imgaug_version = package_version("imgaug")
    prefetch_generator_version = package_version("prefetch-generator")
    pillow_version = package_version("Pillow")
    np_ver = _parse_version_tuple(np.__version__)
    if not ((len(np_ver) >= 2 and np_ver[0] == 1 and np_ver[1] == 26) or (len(np_ver) >= 1 and np_ver[0] == 2)):
        raise RuntimeError(f"COLAB_NUMPY_VERSION_MISMATCH:{np.__version__}")
    if vietocr_version != "0.3.12" or imgaug_version != "0.4.0":
        raise RuntimeError(
            f"VIETOCR_TRAINING_PACKAGE_VERSION_MISMATCH:{vietocr_version}/{imgaug_version}"
        )
    if prefetch_generator_version != "1.0.1":
        raise RuntimeError(f"PREFETCH_GENERATOR_VERSION_MISMATCH:{prefetch_generator_version}")
    torch_ver = _parse_version_tuple(torch_version)
    tv_ver = _parse_version_tuple(torchvision_version)
    if torch_ver < (2, 0) or tv_ver < (0, 15):
        raise RuntimeError(
            f"COLAB_TORCH_VERSION_MISMATCH:{torch_version}/{torchvision_version}"
        )
    cv2_ver = _parse_version_tuple(cv2.__version__)
    if not cv2_ver or cv2_ver[0] != 4:
        raise RuntimeError(f"COLAB_OPENCV_VERSION_MISMATCH:{cv2.__version__}")
    return {
        "numpy_version": np.__version__,
        "vietocr_version": vietocr_version,
        "imgaug_version": imgaug_version,
        "prefetch_generator_version": prefetch_generator_version,
        "pillow_version": pillow_version,
        "torch_version": torch_version,
        "torchvision_version": torchvision_version,
        "opencv_version": cv2.__version__,
        "cuda_available": bool(torch.cuda.is_available()),
    }


def run_training(*, profile: str, manifest_path: str, output_dir: str, parent_checkpoint: str,
                 total_steps: int, dataset_receipt_path: str, dataset_version_sha256: str,
                 batch_size: int = 32, seed: int = 20261112, resume: bool = False,
                 freeze_epochs: int = 5, use_fp16: bool = True,
                 job_config_sha256: str | None = None,
                 progress_callback: Callable[[int, int], None] | None = None,
                 progress_interval_steps: int = 100) -> dict[str, Any]:
    if profile not in PROFILES:
        raise ValueError(f"profile must be one of {sorted(PROFILES)}")
    manifest = Path(manifest_path).resolve()
    run_dir = Path(output_dir).resolve()
    if len(dataset_version_sha256) != 64 or any(c not in "0123456789abcdef" for c in dataset_version_sha256.lower()):
        raise ValueError("dataset_version_sha256 must be a 64-character SHA-256 digest")
    if job_config_sha256 is not None and (
        len(job_config_sha256) != 64
        or any(c not in "0123456789abcdef" for c in job_config_sha256.lower())
    ):
        raise ValueError("job_config_sha256 must be a 64-character SHA-256 digest")
    run_dir.mkdir(parents=True, exist_ok=True)
    rows = load_jsonl(manifest, verify_files=True)
    counts = _validate_dataset_receipt(rows, dataset_receipt_path, dataset_version_sha256.lower())
    allowed = PROFILES[profile]["flows"]
    if not rows or not set(counts).issubset(allowed):
        raise ValueError("manifest contains no eligible samples or mixes a different data flow/profile")
    if PROFILES[profile].get("sample_volume_limits"):
        validate_flow1_sample_counts(counts)
        if {(row.source_flow, row.split) for row in rows} != {
            (flow, split) for flow in allowed for split in ("train", "validation")
        }:
            raise ValueError("Flow 1 requires train and validation samples from each source")
    if total_steps < 2 or freeze_epochs < 1:
        raise ValueError("training requires at least two steps and one VGG freeze epoch")
    if progress_interval_steps < 1:
        raise ValueError("progress_interval_steps must be positive")
    if any(row.split in {"holdout", "locked_test"} for row in rows):
        raise ValueError("holdout or Locked Test samples cannot be used as training data")
    original_parent = parent_checkpoint.lower() in {"original", ORIGINAL_CHECKPOINT_SHA256}
    prepare_vietocr_training_runtime()

    if original_parent:
        parent_path = run_dir / "vgg_transformer_original.pth"
        shared_cache = run_dir.parent / f"original-{ORIGINAL_CHECKPOINT_SHA256}.pth"
        if not parent_path.exists() and shared_cache.is_file():
            try:
                if sha256_file(shared_cache) == ORIGINAL_CHECKPOINT_SHA256:
                    temporary_parent = parent_path.with_suffix(".tmp")
                    shutil.copyfile(shared_cache, temporary_parent)
                    temporary_parent.replace(parent_path)
            except OSError:
                pass
        if not parent_path.exists():
            downloaded_path: Path | None = None
            try:
                from .colab_worker import ColabWorker

                ColabWorker.download(ORIGINAL_WEIGHTS_URL, parent_path, ORIGINAL_CHECKPOINT_SHA256)
                downloaded_path = parent_path
            except Exception as exc:
                logger.warning(
                    "Retried Original checkpoint download failed (%s); falling back to vietocr.tool.utils.download_weights",
                    type(exc).__name__,
                )
                from vietocr.tool.utils import download_weights

                downloaded = Path(download_weights(ORIGINAL_WEIGHTS_URL, quiet=True))
                if sha256_file(downloaded) != ORIGINAL_CHECKPOINT_SHA256:
                    raise ValueError("downloaded VietOCR Original checkpoint hash mismatch; refusing to train")
                shutil.copyfile(downloaded, parent_path)
                downloaded_path = parent_path
            if downloaded_path and downloaded_path.is_file() and not shared_cache.is_file():
                try:
                    shared_tmp = shared_cache.with_suffix(".tmp")
                    shutil.copyfile(downloaded_path, shared_tmp)
                    shared_tmp.replace(shared_cache)
                except OSError:
                    pass
        if sha256_file(parent_path) != ORIGINAL_CHECKPOINT_SHA256:
            raise ValueError("Original checkpoint hash mismatch; refusing to overwrite or continue")
    else:
        parent_path = Path(parent_checkpoint).resolve()
        if not parent_path.is_file():
            raise ValueError("parent checkpoint file does not exist")
    parent_hash = sha256_file(parent_path)

    import torch
    from vietocr.model.trainer import Trainer
    config = load_original_config()
    architecture_sha = _assert_original_config(config)
    train_tsv, valid_tsv = _write_annotations(
        rows, manifest.parent, run_dir / "dataset", vocabulary=str(config["vocab"]),
    )
    cfg = _profile_config(profile, config, run_dir / "dataset", train_tsv, valid_tsv, run_dir,
                          total_steps, batch_size, seed, dataset_version_sha256)
    amp_enabled = bool(use_fp16 and cfg["device"] == "cuda")
    effective_config_sha = canonical_sha256({"architecture_sha256": architecture_sha, "profile": profile,
                                  "optimizer": cfg["optimizer"], "trainer": {"steps": total_steps, "batch_size": batch_size,
                                  "valid_every": int(cfg["trainer"]["valid_every"])},
                                  "freeze_epochs": freeze_epochs, "freeze_encoder_lr": 1e-5,
                                  "full_model_lr": 1e-5, "fp16": amp_enabled,
                                  "scheduler": "CosineAnnealingLR",
                                  "preprocessing": PREPROCESSING_CONFIG,
                                  "training_weight_decay": cfg["training_weight_decay"], "image_aug": cfg["aug"]["image_aug"],
                                  "dataset_version_sha256": dataset_version_sha256.lower()})
    candidate_config_sha = job_config_sha256.lower() if job_config_sha256 else effective_config_sha
    random.seed(seed)
    __import__("numpy").random.seed(seed)
    torch.manual_seed(seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(seed)

    checkpoint_path = run_dir / "latest.pt"
    best_model_path: Path | None = None
    candidate_path = run_dir / f"candidate-{profile.lower()}-{dataset_version_sha256[:12]}-{uuid4().hex}.pth"
    trainer = Trainer(cfg, pretrained=False)
    parent_state = torch.load(parent_path, map_location="cpu", weights_only=True)
    if isinstance(parent_state, dict) and "model_state" in parent_state:
        parent_state = parent_state["model_state"]
    trainer.model.load_state_dict(parent_state, strict=True)
    del parent_state
    trainer.iter = 0
    train_batches_per_epoch = len(trainer.train_gen)
    if train_batches_per_epoch < 1:
        raise ValueError("VietOCR training dataset produced no width-compatible batches")
    freeze_steps = max(
        1,
        min(
            freeze_epochs * train_batches_per_epoch,
            max(200, int(total_steps * 0.20)),
            total_steps - 1,
        ),
    )
    cnn_parameters = list(trainer.model.cnn.parameters())
    cnn_ids = {id(parameter) for parameter in cnn_parameters}
    decoder_parameters = [parameter for parameter in trainer.model.parameters() if id(parameter) not in cnn_ids]
    for parameter in cnn_parameters:
        parameter.requires_grad_(False)
    optimizer = torch.optim.AdamW(
        [
            {"params": cnn_parameters, "lr": 1e-5},
            {"params": decoder_parameters, "lr": PROFILES[profile]["learning_rate"]},
        ],
        betas=(0.9, 0.98), eps=1e-9, weight_decay=cfg["training_weight_decay"],
    )
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(
        optimizer, T_max=max(1, freeze_steps), eta_min=1e-7,
    )
    scaler = torch.amp.GradScaler("cuda", enabled=amp_enabled)
    trainer.optimizer = optimizer
    trainer.scheduler = scheduler
    stage = "freeze_vgg"
    step0_validation_loss: float | None = None
    best_validation_loss: float | None = None
    best_step = 0
    best_model_sha256: str | None = None
    raw_patience = os.getenv("VIETOCR_EARLY_STOPPING_PATIENCE", "0").strip()
    try:
        early_stopping_patience = max(0, int(raw_patience)) if raw_patience else 0
    except ValueError:
        early_stopping_patience = 0
    evals_without_improvement = 0
    early_stopped = False
    # Colab defaults to resume so reruns keep working, but a new run folder
    # must still start from the selected parent checkpoint.
    resume = _should_resume(resume, checkpoint_path, run_dir)
    if resume:
        saved = torch.load(checkpoint_path, map_location="cpu", weights_only=False)
        if saved.get("model_family") != ORIGINAL_MODEL_FAMILY or saved.get("parent_checkpoint_sha256") != parent_hash:
            raise ValueError("resume checkpoint has a different lineage parent")
        if (saved.get("profile") != profile
                or saved.get("config_sha256") != effective_config_sha
                or saved.get("manifest_sha256") != dataset_version_sha256.lower()):
            raise ValueError("resume checkpoint config, profile, or dataset manifest changed")
        trainer.model.load_state_dict(saved["model_state"], strict=True)
        trainer.iter = int(saved["step"])
        stage = saved.get("stage", "freeze_vgg" if trainer.iter < freeze_steps else "unfreeze_all")
        if stage == "unfreeze_all":
            for parameter in cnn_parameters:
                parameter.requires_grad_(True)
            scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(
                optimizer, T_max=max(1, total_steps - trainer.iter), eta_min=1e-7,
            )
            trainer.scheduler = scheduler
        trainer.optimizer.load_state_dict(saved["optimizer_state"])
        trainer.scheduler.load_state_dict(saved["scheduler_state"])
        if saved.get("amp_enabled") is False:
            amp_enabled = False
            scaler = torch.amp.GradScaler("cuda", enabled=False)
        elif saved.get("scaler_state"):
            scaler.load_state_dict(saved["scaler_state"])
        validation_loss = saved.get("validation_loss")
        stored_step0_loss = saved.get("step0_validation_loss")
        if stored_step0_loss is not None:
            step0_validation_loss = float(stored_step0_loss)
        evals_without_improvement = max(0, int(saved.get("evals_without_improvement") or 0))
        stored_best_loss = saved.get("best_validation_loss")
        stored_best_step = saved.get("best_step")
        stored_best_sha = saved.get("best_model_sha256")
        stored_best_filename = saved.get("best_model_filename")
        if stored_best_loss is not None:
            if (not isinstance(stored_best_filename, str)
                    or Path(stored_best_filename).name != stored_best_filename
                    or not stored_best_filename.startswith("best-")
                    or not stored_best_filename.endswith(".pth")
                    or not stored_best_sha):
                raise ValueError("resume checkpoint references a missing best validation model")
            best_model_path = run_dir / stored_best_filename
            if not best_model_path.is_file():
                raise ValueError("resume checkpoint references a missing best validation model")
            if sha256_file(best_model_path) != stored_best_sha:
                raise ValueError("best validation model failed integrity verification")
            best_payload = torch.load(best_model_path, map_location="cpu", weights_only=True)
            trainer.model.load_state_dict(best_payload, strict=True)
            del best_payload
            best_validation_loss = float(stored_best_loss)
            best_step = int(stored_best_step or 0)
            best_model_sha256 = stored_best_sha
            if step0_validation_loss is None and best_step == 0:
                step0_validation_loss = best_validation_loss
            # Restore the latest-step weights after validating the saved best payload.
            trainer.model.load_state_dict(saved["model_state"], strict=True)
        else:
            # Older resumable checkpoints did not save a best model. Revalidate
            # the exact resumed weights and use them as the starting best.
            with _vietocr_sdpa_math_context(torch, enabled=(cfg["device"] == "cuda")):
                validation_loss = float(trainer.validate())
            if not __import__("math").isfinite(validation_loss):
                raise ValueError("resumed model validation loss is non-finite")
            best_validation_loss = validation_loss
            best_step = trainer.iter
            if step0_validation_loss is None and best_step == 0:
                step0_validation_loss = best_validation_loss
            best_model_path, best_model_sha256 = _store_best_model(torch, trainer.model, run_dir)
        _restore_rng(torch, saved["rng_state"])
        del saved
    elif checkpoint_path.exists() or any(run_dir.glob("best-*.pth")):
        raise FileExistsError("run directory already has a checkpoint; pass --resume or choose a new path")

    iterator = iter(trainer.train_gen)
    step = trainer.iter

    def save_checkpoint() -> None:
        state = {"model_family": ORIGINAL_MODEL_FAMILY, "profile": profile, "step": step,
                 "stage": stage, "amp_enabled": amp_enabled,
                 "parent_checkpoint_sha256": parent_hash, "manifest_sha256": dataset_version_sha256.lower(),
                 "local_manifest_sha256": sha256_file(manifest),
                 "config_sha256": effective_config_sha, "architecture_sha256": architecture_sha,
                 "vocabulary_sha256": ORIGINAL_VOCAB_SHA256, "validation_loss": validation_loss,
                 "step0_validation_loss": step0_validation_loss,
                 "best_validation_loss": best_validation_loss, "best_step": best_step,
                 "evals_without_improvement": evals_without_improvement,
                 "best_model_sha256": best_model_sha256,
                 "best_model_filename": best_model_path.name if best_model_path else None,
                 "model_state": trainer.model.state_dict(), "optimizer_state": trainer.optimizer.state_dict(),
                 "scheduler_state": trainer.scheduler.state_dict(), "scaler_state": scaler.state_dict(),
                 "rng_state": _rng_state(torch)}
        temporary = checkpoint_path.with_suffix(".tmp")
        torch.save(state, temporary)
        temporary.replace(checkpoint_path)
        _prune_stale_best_models(run_dir, best_model_path)

    if not resume:
        # Evaluate the untouched parent at step=0 so best-checkpoint selection
        # never exports weights worse on validation loss than the parent.
        with _vietocr_sdpa_math_context(torch, enabled=(cfg["device"] == "cuda")):
            validation_loss = float(trainer.validate())
        if not __import__("math").isfinite(validation_loss):
            raise ValueError("initial parent model validation loss is non-finite")
        step0_validation_loss = validation_loss
        best_validation_loss = validation_loss
        best_step = 0
        best_model_path, best_model_sha256 = _store_best_model(torch, trainer.model, run_dir)
        # A stop before step 100 must not leave only best-*.pth with no resumable state.
        save_checkpoint()
    while step < total_steps:
        if step >= freeze_steps and stage == "freeze_vgg":
            for parameter in cnn_parameters:
                parameter.requires_grad_(True)
            for group in trainer.optimizer.param_groups:
                group["lr"] = 1e-5
            trainer.scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(
                trainer.optimizer, T_max=max(1, total_steps - step), eta_min=1e-7,
            )
            stage = "unfreeze_all"
            evals_without_improvement = 0
        try:
            batch = next(iterator)
        except StopIteration:
            iterator = iter(trainer.train_gen)
            batch = next(iterator)
        batch = trainer.batch_to_device(batch)
        while True:
            trainer.model.train()
            if stage == "freeze_vgg":
                trainer.model.cnn.eval()
            trainer.optimizer.zero_grad(set_to_none=True)
            try:
                with (
                    _vietocr_sdpa_math_context(torch, enabled=amp_enabled),
                    torch.autocast(device_type=cfg["device"], dtype=torch.float16, enabled=amp_enabled),
                ):
                    outputs = trainer.model(
                        batch["img"],
                        batch["tgt_input"],
                        tgt_key_padding_mask=batch["tgt_padding_mask"],
                    )
                    outputs = outputs.reshape(-1, outputs.size(2))
                    targets = batch["tgt_output"].reshape(-1)
                    loss = trainer.criterion(outputs, targets)
                scaler.scale(loss).backward()
                scaler.unscale_(trainer.optimizer)
                torch.nn.utils.clip_grad_norm_(
                    (p for p in trainer.model.parameters() if p.requires_grad), 1.0
                )
                scaler.step(trainer.optimizer)
                scaler.update()
                break
            except BaseException as exc:
                if not (amp_enabled and _is_cuda_accelerator_error(torch, exc)):
                    raise
                logger.warning(
                    "CUDA AMP FP16 encountered %s (%s); disabling AMP and retrying current batch in FP32",
                    type(exc).__name__,
                    exc,
                )
                trainer.optimizer.zero_grad(set_to_none=True)
                amp_enabled = False
                scaler = torch.amp.GradScaler("cuda", enabled=False)
                _recover_cuda_after_amp_error(torch)
        trainer.scheduler.step()
        step += 1
        trainer.iter = step
        validated = step % int(cfg["trainer"]["valid_every"]) == 0 or step == total_steps
        if validated:
            with _vietocr_sdpa_math_context(torch, enabled=(cfg["device"] == "cuda")):
                validation_loss = float(trainer.validate())
            if not __import__("math").isfinite(validation_loss):
                raise ValueError("validation loss became non-finite; candidate training stopped")
            if best_validation_loss is None or validation_loss < best_validation_loss:
                best_model_path, best_model_sha256 = _store_best_model(torch, trainer.model, run_dir)
                best_validation_loss = validation_loss
                best_step = step
                evals_without_improvement = 0
            else:
                evals_without_improvement += 1
                if (
                    stage == "unfreeze_all"
                    and early_stopping_patience > 0
                    and evals_without_improvement >= early_stopping_patience
                ):
                    early_stopped = True
        if step % 100 == 0 or step == total_steps or validated:
            save_checkpoint()
        if (progress_callback is not None
                and (step % progress_interval_steps == 0 or validated or step == total_steps)):
            progress_callback(step, total_steps)
        if early_stopped:
            logger.info(
                "Early stopping triggered at step %d/%d after %d evals without improvement "
                "(best_step=%d, best_validation_loss=%.6f)",
                step,
                total_steps,
                evals_without_improvement,
                best_step,
                best_validation_loss if best_validation_loss is not None else float("nan"),
            )
            break
    if (best_model_path is None or not best_model_path.is_file()
            or best_model_sha256 != sha256_file(best_model_path)):
        raise ValueError("no intact best validation checkpoint is available")
    best_model = torch.load(best_model_path, map_location="cpu", weights_only=True)
    trainer.model.load_state_dict(best_model, strict=True)
    torch.save(trainer.model.state_dict(), candidate_path)
    improved_over_parent = bool(
        best_step > 0
        and (
            step0_validation_loss is None
            or (best_validation_loss is not None and best_validation_loss < step0_validation_loss)
        )
    )
    if not improved_over_parent:
        logger.warning(
            "Candidate training did not beat step-0 parent validation loss "
            "(best_step=%d, step0_validation_loss=%s, best_validation_loss=%s); "
            "exported weights remain identical to parent checkpoint",
            best_step,
            step0_validation_loss,
            best_validation_loss,
        )
    result = {"model_family": ORIGINAL_MODEL_FAMILY, "profile": profile, "parent_checkpoint_sha256": parent_hash,
              "checkpoint_sha256": sha256_file(candidate_path), "config_sha256": candidate_config_sha,
              "effective_config_sha256": effective_config_sha,
              "architecture_sha256": architecture_sha, "vocabulary_sha256": ORIGINAL_VOCAB_SHA256,
              "manifest_sha256": dataset_version_sha256.lower(), "local_manifest_sha256": sha256_file(manifest),
              "dataset_receipt_sha256": sha256_file(dataset_receipt_path), "steps": step, "candidate_path": str(candidate_path),
              "validation_loss": validation_loss, "step0_validation_loss": step0_validation_loss,
              "best_validation_loss": best_validation_loss, "best_step": best_step,
              "improved_over_parent": improved_over_parent,
              "early_stopped": early_stopped, "early_stopping_patience": early_stopping_patience,
              "best_model_sha256": best_model_sha256,
              "best_model_filename": best_model_path.name,
              "device": cfg["device"], "fp16": amp_enabled,
              "freeze_steps": freeze_steps, "batch_size": batch_size,
              "status": "CANDIDATE_REQUIRES_LOCKED_BENCHMARK"}
    (run_dir / f"{candidate_path.stem}.manifest.json").write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description="Fine-tune one ViOCR V2 profile with resumable strict checkpoints")
    parser.add_argument("--profile", choices=sorted(PROFILES), required=True)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--dataset-receipt", required=True)
    parser.add_argument("--dataset-version-sha256", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--parent", default="original", help="Original or an approved V2 checkpoint path")
    parser.add_argument("--steps", type=int, default=5000)
    parser.add_argument("--batch-size", type=int, default=32)
    parser.add_argument("--freeze-epochs", type=int, default=5)
    parser.add_argument("--no-fp16", action="store_true", help="Disable CUDA mixed precision")
    parser.add_argument("--seed", type=int, default=20261112)
    parser.add_argument("--resume", action="store_true")
    args = parser.parse_args()
    print(json.dumps(run_training(profile=args.profile, manifest_path=args.manifest, output_dir=args.output,
                                  parent_checkpoint=args.parent, total_steps=args.steps, batch_size=args.batch_size,
                                  dataset_receipt_path=args.dataset_receipt, dataset_version_sha256=args.dataset_version_sha256,
                                  seed=args.seed, resume=args.resume, freeze_epochs=args.freeze_epochs,
                                  use_fp16=not args.no_fp16), ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
