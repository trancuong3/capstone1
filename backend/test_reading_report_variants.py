"""Parent-only explanations on historical pages. No new scoring or remote calls."""
from __future__ import annotations

from copy import deepcopy
from datetime import datetime, timezone
from types import SimpleNamespace
import unicodedata
import unittest
from unittest.mock import AsyncMock, Mock, patch
from uuid import uuid4

from fastapi import HTTPException
from sqlalchemy.dialects import postgresql

from test_reading_comparison_service import (
    ACTOR_ID, BOOK_ID, PAGE_ID, REVISION_ID, SESSION_ID, saved_report, service_with_mocks,
)
from app.repositories.reading_content_repository import ReadingContentRepository
from app.services.text_alignment import align_text


def sample(book="nghỉ", heard="nghĩ", *, status="MISPRONUNCIATION"):
    report = saved_report()
    report.reviewed_text = f"Bé {book}."
    report.Transcript = f"Bé {heard}."
    aligned = align_text(f"Bé {book}.", report.Transcript)
    report.Alignment = aligned["alignment"]
    report.Distance = aligned["distance"]
    report.Summary.update(
        assessment_version=1,
        initial_assessment=[
            {"word_id": str(uuid4()), "word_index": 0, "text": "Bé", "status": "CORRECT"},
            {"word_id": str(uuid4()), "word_index": 1, "text": f"{book}.", "status": status},
        ],
    )
    return report


class RegionalReportTests(unittest.IsolatedAsyncioTestCase):
    async def read(self, report, profile="SOUTH_TOLERANT", state="COMPLETED", events=None):
        service = service_with_mocks()
        service.content.require_report_session.return_value = SimpleNamespace(
            Id=SESSION_ID, BookId=BOOK_ID, State=state, phonetic_profile=profile,
        )
        service.content.repository.revision_snapshots.return_value = {
            (PAGE_ID, REVISION_ID): SimpleNamespace(VerifiedText=report.reviewed_text),
        }
        service.repository.list_for_session.return_value = [report]
        service.content.repository.events_for_session.return_value = events or []
        with (
            patch("app.services.reading_comparison_service.align_text", side_effect=AssertionError),
            patch("app.services.regional_phonetics_service.evaluate_dual_score_alignment",
                  side_effect=AssertionError),
        ):
            result = await service.list_for_session(SESSION_ID, ACTOR_ID)
        service.content.require_report_session.assert_awaited_once_with(SESSION_ID, ACTOR_ID)
        service.repository.list_for_session.assert_awaited_once_with(SESSION_ID)
        service.content.repository.events_for_session.assert_awaited_once_with(SESSION_ID)
        service.repository.create.assert_not_awaited()
        return result

    async def test_saved_profile_only_explains_matching_pairs_without_changing_scores(self):
        for book, heard, profile, expected in (
            ("nghỉ", "nghĩ", "STRICT_SGK", False),
            ("nghỉ", "nghĩ", None, False),
            ("nghỉ", "nghĩ", "UNKNOWN", False),
            ("nghỉ", "nghĩ", "NORTH_TOLERANT", False),
            ("nghỉ", "nghĩ", "SOUTH_TOLERANT", True),
            ("nghỉ", "nghĩ", "CENTRAL_TOLERANT", True),
            ("tranh", "chanh", "NORTH_TOLERANT", True),
            ("tranh", "chanh", "SOUTH_TOLERANT", False),
            ("ma", "mẹ", "SOUTH_TOLERANT", False),
            ("nghỉ", "nghỉ", "SOUTH_TOLERANT", False),
        ):
            with self.subTest(book=book, heard=heard, profile=profile):
                report = sample(book, heard)
                before = deepcopy(vars(report))
                result = await self.read(report, profile)
                strict = await self.read(report, "STRICT_SGK")
                dto = result.reports[0]
                expected_id = report.Summary["initial_assessment"][1]["word_id"] if expected else None
                self.assertEqual(dto.alignment[1].get("regional_variant_word_id"), expected_id)
                self.assertEqual(vars(report), before)
                self.assertEqual(result.assessment, strict.assessment)
                self.assertEqual(dto.summary, report.Summary)
                self.assertEqual(dto.distance, report.Distance)
                self.assertNotIn("TOLERANT", result.model_dump_json())

    async def test_nfc_nfd_and_untrusted_or_ambiguous_evidence(self):
        report = sample()
        report.Transcript = unicodedata.normalize("NFD", report.Transcript)
        report.Alignment[1]["book_word"] = unicodedata.normalize("NFD", "nghỉ")
        self.assertIn("regional_variant_word_id", (await self.read(report)).reports[0].alignment[1])

        for case in ("uncertain", "omission", "legacy", "other_word", "index", "insert",
                     "no_speech", "self_corrected", "other_session", "active", "unsigned"):
            with self.subTest(case=case):
                report = sample()
                item = report.Alignment[1]
                word = report.Summary["initial_assessment"][1]
                if case == "uncertain":
                    word["status"] = "UNCERTAIN"
                elif case == "omission":
                    word["status"] = "OMISSION"
                    item.update(status="DELETE", spoken_index=None, spoken_word=None)
                elif case == "legacy":
                    report.Summary.pop("assessment_version")
                elif case == "other_word":
                    word["text"] = "ngủ"
                elif case == "index":
                    item["spoken_index"] = 0
                elif case == "insert":
                    report.Alignment.append({"status": "INSERT", "spoken_index": 2})
                elif case == "no_speech":
                    report.Transcript = "Bé"
                elif case == "self_corrected":
                    word["self_corrected"] = True
                elif case == "other_session":
                    report.SessionId = uuid4()
                elif case == "unsigned":
                    item["regional_variant_word_id"] = word["word_id"]
                before = deepcopy(vars(report))
                result = await self.read(
                    report, None if case == "unsigned" else "SOUTH_TOLERANT",
                    "IN_PROGRESS" if case == "active" else "FINISHED",
                )
                if case in {"other_word", "other_session"}:
                    self.assertEqual(result.reports, [])
                else:
                    self.assertNotIn("regional_variant_word_id", result.reports[0].alignment[1])
                self.assertEqual(vars(report), before)

    async def test_correction_is_bound_to_page_and_revision(self):
        report = sample()
        word_id = report.Summary["initial_assessment"][1]["word_id"]
        for page, revision, show in ((PAGE_ID, REVISION_ID, False), (uuid4(), REVISION_ID, True),
                                     (PAGE_ID, uuid4(), True)):
            with self.subTest(page=page, revision=revision):
                event = SimpleNamespace(
                    SessionId=SESSION_ID, PageId=page, PageRevisionId=revision, WordId=word_id,
                    Type="WORD_RETRY", Status="CONFIRMED", Metadata={"attempt": 1},
                    CreatedAt=datetime.now(timezone.utc),
                )
                result = await self.read(report, events=[event])
                self.assertEqual("regional_variant_word_id" in result.reports[0].alignment[1], show)

    async def test_repeated_pair_is_checked_once_and_never_reused_for_another_profile(self):
        from app.services.regional_phonetics_service import is_regional_phonetic_variant

        report = sample()
        report.Transcript = "nghĩ nghĩ"
        report.reviewed_text = "nghỉ nghỉ"
        report.Alignment = align_text("nghỉ nghỉ", report.Transcript)["alignment"]
        for word in report.Summary["initial_assessment"]:
            word.update(text="nghỉ", status="MISPRONUNCIATION")
        with patch("app.services.regional_phonetics_service.is_regional_phonetic_variant",
                   wraps=is_regional_phonetic_variant) as check:
            south = await self.read(report)
            self.assertEqual(check.call_count, 1)
            north = await self.read(report, "NORTH_TOLERANT")
            self.assertEqual(check.call_count, 2)
        self.assertEqual(
            [item.get("regional_variant_word_id") for item in south.reports[0].alignment],
            [word["word_id"] for word in report.Summary["initial_assessment"]],
        )
        self.assertNotIn("regional_variant_word_id", north.model_dump_json())

    async def test_denied_session_does_not_load_reports_or_hints(self):
        service = service_with_mocks()
        service.content.require_report_session.side_effect = HTTPException(status_code=404)
        with self.assertRaises(HTTPException):
            await service.list_for_session(SESSION_ID, ACTOR_ID)
        service.repository.list_for_session.assert_not_awaited()
        service.content.repository.events_for_session.assert_not_awaited()

    async def test_projection_uses_one_authorized_query_without_loading_the_full_settings(self):
        rows = Mock()
        rows.first.return_value = (SESSION_ID, uuid4(), "FINISHED", datetime.now(timezone.utc),
                                   datetime.now(timezone.utc), "SOUTH_TOLERANT")
        db = SimpleNamespace(execute=AsyncMock(return_value=rows))
        session = await ReadingContentRepository(db).report_session(SESSION_ID, ACTOR_ID)
        self.assertEqual(session.phonetic_profile, "SOUTH_TOLERANT")
        db.execute.assert_awaited_once()
        # The readability predicate binds a JSONB array. Check the actual
        # PostgreSQL parameters instead of forcing a non-renderable literal.
        query = db.execute.await_args.args[0].compile(dialect=postgresql.dialect())
        sql = str(query)
        for column, value in (
            ("childprofiles.parentid =", ACTOR_ID),
            ("childprofiles.settings ->>", "phonetic_profile"),
        ):
            self.assertTrue(
                any(f"{column} %({key})s" in sql and param == value for key, param in query.params.items()),
                column,
            )
        self.assertNotIn("readingsessions.clientmeta", sql)
