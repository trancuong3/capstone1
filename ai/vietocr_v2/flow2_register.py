from __future__ import annotations

import argparse
import hashlib
import json
import mimetypes
import os
import sqlite3
from collections import Counter
from contextlib import closing, nullcontext
from dataclasses import replace
from pathlib import Path
from typing import Any
from uuid import UUID

import requests

from .contracts import DatasetRow, load_jsonl, sha256_file, validate_rows
from .train import _assert_original_config, _label_for_locked_vocabulary, load_original_config, validate_flow1_sample_counts


def _api_call(session: requests.Session, method: str, url: str, **kwargs: Any) -> Any:
    kwargs.setdefault("timeout", (15, 300))
    response = session.request(method, url, **kwargs)
    response.raise_for_status()
    return response.json() if response.content else {}


def _registration_timeout(count: int) -> tuple[int, int]:
    # The backend re-reads every image with at most 8 concurrent storage requests.
    return 15, max(300, 120 + (count + 7) // 8)


def _content_type(path: Path) -> str:
    value = mimetypes.guess_type(path.name)[0]
    if value not in {"image/png", "image/jpeg", "image/webp"}:
        raise ValueError(f"unsupported image file type: {path.name}")
    return value


def _read_trdg_provenance(path: str | Path | None) -> dict[str, dict[str, Any]]:
    if path is None:
        return {}
    entries = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(entries, list):
        raise ValueError("TRDG provenance must be a JSON array")
    result = {}
    for item in entries:
        if not isinstance(item, dict) or not isinstance(item.get("image"), str):
            raise ValueError("TRDG provenance entries require an image path")
        key = str((Path(path).parent / item["image"]).resolve())
        if key in result or item.get("generator") != "trdg":
            raise ValueError("TRDG provenance entries must be unique and name the TRDG generator")
        result[key] = item
    return result


def _locked_test_rows(path: str | Path) -> list[dict[str, Any]]:
    raw = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(raw, list) or not raw:
        raise ValueError("Locked Test source must be a non-empty JSON array")
    result = []
    seen: set[str] = set()
    annotations: set[str] = set()
    for item in raw:
        if not isinstance(item, dict):
            raise ValueError("Locked Test rows must be JSON objects")
        sample_id, group_id, annotation_id = (
            str(item[key]).strip() if item.get(key) is not None else ""
            for key in ("sample_id", "group_id", "annotation_id")
        )
        label = item.get("label", item.get("reference"))
        image = (Path(path).parent / str(item.get("image") or "")).resolve()
        if (not sample_id or sample_id in seen or not group_id or not annotation_id
                or not isinstance(label, str) or not label.strip()
                or item.get("verified") is not True or not image.is_file()):
            raise ValueError("Locked Test rows require unique IDs, a document group, verified reference, annotation ID, and image file")
        if annotation_id in annotations:
            raise ValueError("Locked Test annotation IDs must be unique")
        if max(map(len, (group_id, annotation_id, sample_id))) > 160 or len(label) > 5000:
            raise ValueError("Locked Test ID or label exceeds the API length limit")
        seen.add(sample_id)
        annotations.add(annotation_id)
        result.append({"sample_id": sample_id, "group_id": group_id, "split": "locked_test",
                       "image": image, "label": label, "annotation_id": annotation_id,
                       "verified": True, "provenance": {"verification_source": "human_locked_test"}})
    return result


def _verify_image(path: Path) -> None:
    from PIL import Image

    _content_type(path)
    if not 0 < path.stat().st_size <= 40 * 1024 * 1024:
        raise ValueError(f"invalid dataset image size: {path}")
    try:
        with Image.open(path) as image:
            if image.format not in {"PNG", "JPEG", "WEBP"}:
                raise ValueError(f"unsupported image content: {path}")
            image.verify()
        # JPEG's verify() can accept a truncated scan. Exercise the decoder as well.
        with Image.open(path) as image:
            image.load()
    except (OSError, SyntaxError) as exc:
        raise ValueError(f"cannot decode dataset image: {path}") from exc


def _training_rows(manifest: str | Path, source: str) -> list[DatasetRow]:
    rows = load_jsonl(manifest, expected_flow=source)
    if not rows:
        raise ValueError(f"empty {source} manifest")
    return [replace(row, image=str((Path(manifest).parent / row.image).resolve())) for row in rows]


def _preflight(rows: list[DatasetRow], locked: list[dict[str, Any]], split_seed: str) -> list[dict[str, Any]]:
    """Check both inputs completely before the first network request."""
    if max(len(rows), len(locked)) > 60_000 or not 1 <= len(split_seed) <= 160:
        raise ValueError("dataset size or split seed exceeds the API limits")
    reports = []
    image_hashes: set[str] = set()
    groups: set[str] = set()
    annotations: set[str] = set()
    if rows:
        validate_rows(rows)
        config = load_original_config()
        _assert_original_config(config)
        counts = Counter(row.source_flow for row in rows)
        if len(counts) == 2:
            validate_flow1_sample_counts(counts)
            splits = {(row.source_flow, row.split) for row in rows}
            if any((flow, split) not in splits for flow in counts for split in ("train", "validation")):
                raise ValueError("Flow 1 requires train and validation samples from each source")
        for row in rows:
            if not row.image_sha256:
                raise ValueError(f"missing image_sha256 in dataset manifest: {row.image}")
            if len(row.group_id) > 160 or len(row.annotation_id or "") > 160 or len(row.label) > 5000:
                raise ValueError("dataset ID or label exceeds the API length limit")
            if row.source_flow == "FLOW2_EXTERNAL":
                annotation = (row.annotation_id or "").strip()
                if not annotation or annotation in annotations:
                    raise ValueError("external annotations must have unique non-blank IDs")
                annotations.add(annotation)
            try:
                _label_for_locked_vocabulary(row.label, config["vocab"])
            except ValueError as exc:
                raise ValueError(f"{row.image}: {exc}") from exc
            _verify_image(Path(row.image))
            groups.add(row.group_id)
            image_hashes.add(row.image_sha256)
        reports.append({"source_flow": "FLOW2_EXTERNAL_TRDG" if len(counts) == 2 else rows[0].source_flow,
                        "sample_count": len(rows), "source_counts": dict(counts),
                        "split_counts": dict(Counter(row.split for row in rows)), "check_only": True})
    if locked:
        locked_groups = set()
        for item in locked:
            _verify_image(item["image"])
            digest = sha256_file(item["image"])
            if digest in image_hashes or item["group_id"] in groups or item["annotation_id"] in annotations:
                raise ValueError("Locked Test contains a duplicate image or overlaps a training source")
            image_hashes.add(digest)
            locked_groups.add(item["group_id"])
            item["image_sha256"] = digest
        reports.append({"source_flow": "LOCKED_TEST", "sample_count": len(locked), "group_count": len(locked_groups),
                        "meets_minimum_size": len(locked) >= 200 and len(locked_groups) >= 30, "check_only": True})
    return reports


def _upload_image(session: requests.Session, base: str, source: str, path: Path, digest: str,
                  state: sqlite3.Connection | None) -> str:
    # Cache only confirmed relative object references. The server verifies all bytes again on registration.
    key = (hashlib.sha256(base.encode()).hexdigest(), source, digest)
    if state is not None:
        cached = state.execute("SELECT ref FROM uploads WHERE api=? AND source=? AND digest=?", key).fetchone()
        if cached:
            return cached[0]
    data = path.read_bytes()
    if hashlib.sha256(data).hexdigest() != digest:
        raise ValueError(f"image hash changed after preflight: {path}")
    response = _api_call(session, "POST", f"{base}/books/admin/viread-training/datasets/objects",
                         data={"source_flow": source}, files={"file": (path.name, data, _content_type(path))})
    ref = response.get("image_storage_path", "")
    if response.get("image_sha256") != digest or not ref.startswith("ocr-training/") or "?" in ref:
        raise ValueError("server returned a mismatched image hash or invalid storage reference")
    if state is not None:
        with state:
            state.execute("INSERT OR REPLACE INTO uploads VALUES (?, ?, ?, ?)", (*key, ref))
    return ref


def register_datasets(*, api_base: str, bearer_token: str, external_manifest: str | Path | None = None,
                      trdg_manifest: str | Path | None = None, trdg_provenance: str | Path | None = None,
                      locked_test_manifest: str | Path | None = None, check_only: bool = False,
                      upload_state: str | Path | None = None,
                      split_seed: str = "viread-vietocr-v2-split-v1") -> list[dict[str, Any]]:
    base = api_base.strip().rstrip("/")
    if not check_only and (not base or not bearer_token.strip()):
        raise ValueError("API base and Admin bearer token are required")
    if bool(trdg_manifest) != bool(trdg_provenance):
        raise ValueError("provide both a TRDG manifest and matching provenance")
    trdg_sources = _read_trdg_provenance(trdg_provenance)
    rows = _training_rows(external_manifest, "FLOW2_EXTERNAL") if external_manifest else []
    if trdg_manifest:
        trdg_rows = _training_rows(trdg_manifest, "FLOW2_TRDG")
        if set(trdg_sources) != {row.image for row in trdg_rows}:
            raise ValueError("every TRDG image must have exactly one matching provenance entry")
        rows.extend(trdg_rows)
    if not rows and not locked_test_manifest:
        raise ValueError("provide Flow 1 external/TRDG manifest(s), a Locked Test manifest, or both")
    locked = _locked_test_rows(locked_test_manifest) if locked_test_manifest else []
    reports = _preflight(rows, locked, split_seed)
    if check_only:
        return reports

    results = []
    cache = closing(sqlite3.connect(upload_state)) if upload_state else nullcontext()
    with requests.Session() as session, cache as state:
        session.headers.update({"Authorization": f"Bearer {bearer_token.strip()}"})
        if state is not None:
            state.execute("CREATE TABLE IF NOT EXISTS uploads (api TEXT, source TEXT, digest TEXT, ref TEXT NOT NULL,"
                          " PRIMARY KEY(api, source, digest))")
        if rows:
            samples = []
            for row in rows:
                digest = row.image_sha256
                source_flow = row.source_flow
                ref = _upload_image(session, base, source_flow, Path(row.image), digest, state)
                if source_flow == "FLOW2_EXTERNAL":
                    provenance = {"source": "external_human_annotation", "dbnet_crop_match": True,
                                  "annotation_id": row.annotation_id}
                else:
                    provenance = dict(trdg_sources[row.image])
                sample_id = hashlib.sha256(
                    f"{source_flow}\0{row.group_id}\0{digest}\0{row.label}".encode("utf-8")
                ).hexdigest()
                samples.append({"source_flow": source_flow, "sample_id": sample_id,
                                "group_id": row.group_id, "split": row.split,
                                "image_storage_path": ref, "image_sha256": digest,
                                "label": row.label, "verified": row.verified,
                                "annotation_id": row.annotation_id, "provenance": provenance})
            dataset_flow = reports[0]["source_flow"]
            result = _api_call(session, "POST", f"{base}/books/admin/viread-training/datasets",
                               timeout=_registration_timeout(len(samples)),
                               json={"source_flow": dataset_flow, "samples": samples, "split_seed": split_seed,
                                     "provenance": {"pipeline": "flow1_dbnet_external_trdg_v1"}})
            results.append({"dataset_version": result, "source_flow": dataset_flow,
                            "sample_count": len(samples)})

        if locked:
            locked_samples = []
            for item in locked:
                ref = _upload_image(session, base, "LOCKED_TEST", item["image"], item["image_sha256"], state)
                locked_samples.append({**{key: value for key, value in item.items() if key != "image"},
                                       "image_storage_path": ref})
            result = _api_call(session, "POST", f"{base}/books/admin/viread-training/datasets",
                               timeout=_registration_timeout(len(locked_samples)),
                               json={"source_flow": "LOCKED_TEST", "samples": locked_samples, "split_seed": split_seed,
                                     "provenance": {"pipeline": "independent_human_locked_test_v1"}})
            results.append({"dataset_version": result, "source_flow": "LOCKED_TEST",
                            "sample_count": len(locked_samples)})
    return results


def main() -> None:
    parser = argparse.ArgumentParser(description="Upload Flow 1 external/TRDG and separate Locked Test manifests to the Admin API")
    parser.add_argument("--external-manifest")
    parser.add_argument("--trdg-manifest")
    parser.add_argument("--trdg-provenance")
    parser.add_argument("--locked-test-manifest", help="JSON array of human-verified image, label, sample, group and annotation IDs")
    parser.add_argument("--check-only", action="store_true", help="Validate all input files offline, without uploading")
    parser.add_argument("--upload-state", type=Path, metavar="FILE.sqlite",
                        help="Remember confirmed object references so interrupted uploads can be resumed")
    parser.add_argument("--queue-version", type=UUID, metavar="DATASET_UUID",
                        help="Queue an already registered external + TRDG version without uploading any files")
    parser.add_argument("--split-seed", default="viread-vietocr-v2-split-v1")
    args = parser.parse_args()
    api_base = os.environ.get("VIREAD_API_BASE", "")
    bearer_token = os.environ.get("VIREAD_ADMIN_BEARER", "")
    if args.queue_version:
        if any((args.external_manifest, args.trdg_manifest, args.trdg_provenance, args.locked_test_manifest,
                args.check_only, args.upload_state)):
            parser.error("--queue-version must be used separately from uploads")
        if not api_base.strip() or not bearer_token.strip():
            parser.error("VIREAD_API_BASE and VIREAD_ADMIN_BEARER are required")
        with requests.Session() as session:
            session.headers.update({"Authorization": f"Bearer {bearer_token.strip()}"})
            response = _api_call(
                session, "POST", f"{api_base.strip().rstrip('/')}/books/admin/viread-training/flow1/trigger",
                params={"dataset_version_id": str(args.queue_version)},
            )
        print(json.dumps(response, ensure_ascii=False, indent=2))
        return
    results = register_datasets(api_base=api_base, bearer_token=bearer_token,
                                external_manifest=args.external_manifest,
                                trdg_manifest=args.trdg_manifest, trdg_provenance=args.trdg_provenance,
                                locked_test_manifest=args.locked_test_manifest,
                                split_seed=args.split_seed, check_only=args.check_only, upload_state=args.upload_state)
    print(json.dumps(results, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
