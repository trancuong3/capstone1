"""Synthetic decisions for integration tests. No credentials or model network calls."""
from __future__ import annotations

from app.services.ocr_ai.child_safety import content_hash
from app.services.ocr_ai.page_review import APPROVED, MATRIX_CHECK, POLICY, PageDecision
from app.services.ocr_ai.printed_text import ARTWORK_READER, PRINT_READER


def register_review_sqlite_functions(connection) -> None:
    """Emulate PostgreSQL primitives used by the live review predicate in SQLite tests."""
    import hashlib
    import json
    import re
    import unicodedata

    connection.create_function(
        "normalize", 2,
        lambda value, form: unicodedata.normalize(form, value) if value is not None else None,
    )
    connection.create_function("regexp", 2, lambda pattern, v: int(bool(re.search(pattern, str(v)))))
    connection.create_function("regexp_replace", 3, lambda v, pat, repl: re.sub(pat, repl, str(v)))

    def archived_warning(value, path):
        # Mirror the PostgreSQL JSON paths used by the catalog warning gate.
        if not all(token in path for token in ("CHECK_IMAGE", "CHECK_CONTENT", "NOT_RECOMMENDED", "findings")):
            raise ValueError("Unrecognized review path in the SQLite fixture")
        def source_objection(event):
            return any((event.get("metadata") or {}).get(key) in ("CHECK_IMAGE", "CHECK_CONTENT")
                       for key in ("page_review_reason", "reason"))

        return int(any(
            source_objection(event)
            or event.get("suitability") in {"NOT_RECOMMENDED", "SUITABLE_WITH_GUIDANCE", "REVIEW_REQUIRED"}
            or bool(event.get("findings"))
            for event in (json.loads(value or "null") or []) if isinstance(event, dict)
            and ("PROOFREADING_CHANGED_CONTENT_HASH" not in path
                 or event.get("reason") == "PROOFREADING_CHANGED_CONTENT_HASH"
                 or source_objection(event))
        ))

    connection.create_function("jsonb_path_exists", 2, archived_warning)
    connection.create_function("btrim", 1, lambda v: v.strip() if v else v)
    connection.create_function("concat_ws", -1, lambda sep, *values: sep.join(s for s in values if s is not None))
    connection.create_function("convert_to", 2, lambda s, enc: s.encode(enc) if s else b"")
    connection.create_function("sha256", 1, lambda s: hashlib.sha256(s).digest())
    connection.create_function("encode", 2, lambda s, enc: s.hex())
    connection.create_function("jsonb_typeof", 1, lambda v: {
        int: "number", str: "string", dict: "object", list: "array",
    }.get(type(json.loads(v or "null")), "null"))
    connection.create_function("jsonb_build_object", -1, lambda *args: json.dumps(dict(zip(args[::2], args[1::2]))))
    def jsonb_exists(value, key):
        item = json.loads(value or "null")
        return int(isinstance(item, (dict, list)) and key in item)

    connection.create_function("jsonb_exists", 2, jsonb_exists)
    connection.create_function("jsonb_contains", 2, lambda a, b: int(
        all((json.loads(a or "null") or {}).get(k) == v for k, v in json.loads(b).items())
    ))


def receipt_for(text: str, sha: str, context: str = "", *, chunks: int = 1) -> dict:
    return {
        "policy": POLICY, "status": APPROVED, "image_sha256": sha,
        "text_sha256": content_hash(text), "context_sha256": content_hash(context),
        "spelling": "CORRECT", "image_safety": "SAFE", "text_safety": "SUITABLE",
        "transcription_matches": True, "print_reader": PRINT_READER, "vision_model": "fixture-local",
        "matrix_check": MATRIX_CHECK,
        "text_chunks": chunks, "views": 1,
    }


async def approve_fixture(*, image_bytes: bytes, expected_sha256: str, text: str, context="", **kwargs):
    from hashlib import sha256

    assert sha256(image_bytes).hexdigest() == expected_sha256
    return PageDecision(APPROVED, "COMPLETE", receipt_for(text, expected_sha256, context))


def checked_chunk(chunk_id: int = 0, *, provider: str = "fixture-local") -> dict:
    return {
        "provider": provider, "model": "fixture-model", "stage": "CHILD_SAFETY_SCANNING",
        "chunk_id": chunk_id, "availability": True, "http_status": 200,
        "error_code": None, "successful_chunks": 1, "failed_chunks": 0,
    }


def text_report(text: str) -> dict:
    return {
        "target": "GRADE_1_TO_5",
        "suitability": "SUITABLE", "findings": [], "content_hash": content_hash(text),
        "all_chunks_completed": True, "chunks_total": 1, "chunks_completed": 1,
        "provider_events": [checked_chunk()],
    }


def admin_report(receipt: dict) -> dict:
    """A full workflow result, distinct from the receipt saved on the revision."""
    return {
        "page_review": receipt, "page_review_status": "APPROVED",
        "image_safety_status": "AI_CONFIRMED_SAFE", "content_hash": receipt["text_sha256"],
        "chunks_completed": receipt["text_chunks"], "chunks_total": receipt["text_chunks"],
        "all_chunks_completed": True,
    }


def bind_reviewed_fixture(book, page, revision, workflow, actor_id) -> None:
    """Create a full clean review on a test double with a real content digest."""
    from datetime import datetime, timezone
    from app.services.ocr_ai.page_review import book_context

    page.ImagePath = getattr(page, "ImagePath", None) or "books/fixture/page.png"
    revision.PageId = page.Id
    workflow.ImagePath = page.ImagePath
    sha = getattr(workflow, "SourceImageSha256", None) or "9" * 64
    workflow.SourceImageSha256 = workflow.ImageSafetyImageSha256 = sha
    workflow.UncertainWordIndices = []
    workflow.Stage = "READY_FOR_ADMIN_REVIEW"
    receipt = receipt_for(revision.VerifiedText, sha, book_context(book.Title, book.Author))
    workflow.SafetyMetadata = {**text_report(revision.VerifiedText), **admin_report(receipt)}
    workflow.OcrApprovedAt = datetime.now(timezone.utc)
    workflow.OcrApprovedBy = actor_id
    workflow.FinalApprovedTextHash = workflow.CandidateHash
    revision.ProcessingMeta.update(
        source_image_path=page.ImagePath, source_image_sha256=sha, page_review=receipt,
        admin_ai_workflow={
            **revision.ProcessingMeta.get("admin_ai_workflow", {}),
            "workflow_id": str(workflow.Id), "candidate_hash": workflow.CandidateHash,
            "safety_input_hash": workflow.CandidateHash,
        },
    )


class FixtureVision:
    """Only fake the model boundary. The gate still decodes and hashes the image."""

    model = "fixture-local"

    def __init__(self, printed_text: str, *, safety: str = "SAFE"):
        self.printed_text = printed_text
        self.safety = safety

    async def inspect(self, image: bytes, *, whole_page: bool):
        assert image
        result = {"image_safety": self.safety}
        result.update(printed_text=self.printed_text, legibility="CLEAR")
        return result

    async def proofread(self, text: str, context: str):
        return {"spelling": "CORRECT", "child_safety": "SAFE"}

    async def read_print(self, image: bytes):
        assert image
        return self.printed_text


def checked_artwork(data: bytes = b"fixture", *, role: str = "COVER", complete: bool = True) -> dict:
    from hashlib import sha256
    from app.services.ocr_ai.artwork_review import ART_POLICY

    digest = sha256(data).hexdigest()
    fields = {"AssetHash": digest, "MetadataJson": {"artwork_review": {
        "policy": ART_POLICY, "role": role, "image_sha256": digest,
        "image_safety": "SAFE", "text": "NONE", "views": 1, "vision_model": "fixture-local",
        "artwork_print_reader": ARTWORK_READER,
        "matrix_check": MATRIX_CHECK,
    }}}
    if complete:
        fields.update(AssetRole=role, IsActive=True, TextFreeVerified=True, ModerationStatus="APPROVED")
    return fields


def simulate_artwork_model(testcase):
    """Simulate only inference, leaving image decoding and policy checks active."""
    from unittest.mock import AsyncMock, patch
    from app.services.ocr_ai.page_vision import PageVision

    # Remote-worker tests intentionally have no configured local or cloud model.
    # Inject a model at the artwork boundary regardless of test import order.
    vision = AsyncMock(spec=PageVision)
    vision.model = "fixture-local"
    vision.artwork_has_print.return_value = False
    vision.inspect_artwork.return_value = {
        "image_safety": "SAFE", "printed_text": "", "text_presence": "NONE",
    }
    testcase.enterContext(patch("app.services.ocr_ai.artwork_review.PageVision", return_value=vision))
    return vision


def simulate_story_models(testcase):
    """Keep native text, image, provenance and spelling checks active in story fixtures."""
    from unittest.mock import patch
    from app.repositories.parent_private_book_repository import ParentPrivateBookRepository
    from app.services.ocr_ai.child_safety import ChildSafetyOrchestrator
    from app.services.ocr_ai.page_vision import PageVision

    testcase.enterContext(patch.object(ParentPrivateBookRepository, "story_images_clear", return_value=True))
    testcase.enterContext(patch.object(ChildSafetyOrchestrator, "analyze", side_effect=text_report))
    testcase.enterContext(patch.object(PageVision, "__init__", return_value=None))
    testcase.enterContext(patch.object(PageVision, "model", "fixture-local", create=True))
    testcase.enterContext(patch.object(PageVision, "artwork_has_print", return_value=False))
    testcase.enterContext(patch.object(PageVision, "proofread", return_value={
        "spelling": "CORRECT", "child_safety": "SAFE",
    }))
    return testcase.enterContext(patch.object(PageVision, "inspect_artwork", return_value={
        "image_safety": "SAFE", "printed_text": "", "text_presence": "NONE",
    }))


def simulate_private_review(testcase):
    """Only for fake web worker sessions with generated page bytes and no book table."""
    from types import SimpleNamespace
    from unittest.mock import patch
    from app.repositories.parent_private_book_repository import ParentPrivateBookRepository

    testcase.enterContext(patch.object(
        ParentPrivateBookRepository, "get_owned_private_book",
        return_value=SimpleNamespace(Title="Sách mẫu", Author=None, ModerationStatus="ACTIVE", IsDeleted=False),
    ))
    return testcase.enterContext(patch(
        "app.services.ocr_ai.page_review.review_page", side_effect=approve_fixture,
    ))
