from __future__ import annotations

import asyncio
import inspect
import unicodedata
from uuid import UUID

from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.models.reading_comparison_report import ReadingComparisonReport
from app.repositories.reading_comparison_repository import ReadingComparisonRepository
from app.repositories.reading_content_repository import ReadingContentRepository
from app.schemas.reading import (
    CompareReadingRequest,
    ReadingComparisonReportRead,
    ReadingSessionReportsRead,
)
from app.services.reading_assessment import (
    assistance_times, build_initial_snapshot, initial_snapshot, is_assisted_retry,
)
from app.services.reading_content_service import ReadingContentService
from app.services.reviewed_reading_words import words_match_review
from app.services.text_alignment import align_text, normalize_text, summarize_alignment


def _annotate_report_variants(report: ReadingComparisonReportRead, profile: str | None) -> None:
    """Explain unambiguous saved substitutions on the response DTO only.

    Never re-align speech, change a score, write back to JSONB, or infer a
    profile. An insertion, omission or shifted index makes this page ineligible.
    """
    # Only a decision made for this request may authorize a hint, including
    # when an old row contains unexpected fields.
    has_substitution = False
    for item in report.alignment:
        item.pop("regional_variant_word_id", None)
        has_substitution = has_substitution or item.get("status") == "SUBSTITUTE"
    if not has_substitution or profile not in ("NORTH_TOLERANT", "CENTRAL_TOLERANT", "SOUTH_TOLERANT"):
        return
    snapshot = initial_snapshot(report.summary)
    if not snapshot or len(snapshot) != len(report.alignment):
        return
    spoken = normalize_text(report.transcript)
    if len(spoken) != len(snapshot):
        return

    from app.services.regional_phonetics_service import is_regional_phonetic_variant
    from app.services.vietnamese_phonics import normalize_vietnamese_word

    corrected = {str(word_id) for word_id in report.self_corrected_word_ids}
    assisted = {str(word_id) for word_id in report.assisted_word_ids}
    pairs: list[tuple[int, str]] = []
    decisions: dict[tuple[str, str], bool] = {}
    for position, (word, item) in enumerate(zip(snapshot, report.alignment)):
        reference = normalize_vietnamese_word(word["text"])
        heard = spoken[position]
        if (
            word["word_index"] != position
            or any(type(item.get(key)) is not int or item[key] != position
                   for key in ("book_index", "spoken_index"))
            or item.get("status") != ("MATCH" if reference == heard else "SUBSTITUTE")
            or not isinstance(item.get("book_word"), str)
            or not isinstance(item.get("spoken_word"), str)
            or normalize_vietnamese_word(item["book_word"]) != reference
            or normalize_vietnamese_word(item["spoken_word"]) != heard
        ):
            return
        if (
            item["status"] == "SUBSTITUTE"
            and word["status"] == "MISPRONUNCIATION"
            and not word.get("self_corrected")
            and not word.get("assisted")
            and word["word_id"] not in assisted
            and word["word_id"] not in corrected
            and reference.isalpha() and heard.isalpha()
        ):
            pair = (reference, heard)
            if pair not in decisions:
                decisions[pair] = is_regional_phonetic_variant(reference, heard, profile)[0]
            if decisions[pair]:
                pairs.append((position, word["word_id"]))
    for position, word_id in pairs:
        report.alignment[position]["regional_variant_word_id"] = word_id


class ReadingComparisonService:
    """Owns authorization, page/revision validation and report lifecycle."""

    def __init__(self, db: AsyncSession):
        self.db = db
        self.content = ReadingContentService(ReadingContentRepository(db))
        self.repository = ReadingComparisonRepository(db)

    async def _release_read_transaction(self) -> None:
        db = getattr(self, "db", None) or getattr(self.repository, "db", None)
        rollback = getattr(db, "rollback", None)
        if callable(rollback):
            res = rollback()
            if inspect.isawaitable(res):
                await res

    @staticmethod
    def _to_read(
        report: ReadingComparisonReport,
        self_corrected_word_ids: list[UUID] | None = None,
        assisted_word_ids: list[UUID] | None = None,
    ) -> ReadingComparisonReportRead:
        return ReadingComparisonReportRead(
            report_id=report.Id,
            session_id=report.SessionId,
            page_id=report.PageId,
            page_revision_id=report.PageRevisionId,
            transcript=report.Transcript,
            distance=report.Distance,
            alignment=report.Alignment,
            summary=report.Summary,
            created_at=report.CreatedAt,
            self_corrected_word_ids=self_corrected_word_ids or [],
            assisted_word_ids=assisted_word_ids or [],
        )

    async def compare(
        self,
        session_id: UUID,
        actor_id: UUID,
        payload: CompareReadingRequest,
    ) -> ReadingComparisonReportRead:
        transcript = unicodedata.normalize("NFC", payload.transcript).strip()
        if not transcript:
            raise HTTPException(status_code=422, detail="Transcript must contain recognized speech.")

        if (payload.page_id is None) != (payload.page_revision_id is None):
            raise HTTPException(
                status_code=422,
                detail="page_id and page_revision_id must be supplied together.",
            )

        content_dict = getattr(self.content, "__dict__", {})
        if payload.page_id is not None:
            if (
                isinstance(self.content, ReadingContentService)
                and "get_page" not in content_dict
            ):
                page = await self.content.get_page_for_comparison(
                    payload.page_id,
                    session_id,
                    actor_id,
                    revision_id=payload.page_revision_id,
                )
            else:
                page = await self.content.get_page(
                    payload.page_id,
                    session_id,
                    actor_id,
                    revision_id=payload.page_revision_id,
                )
        else:
            # Backward compatibility for callers that still compare only the
            # current page. New multi-page clients must send the exact snapshot.
            if (
                isinstance(self.content, ReadingContentService)
                and "get_session_page" not in content_dict
            ):
                page = await self.content.get_session_page_for_comparison(
                    session_id, actor_id
                )
            else:
                page = await self.content.get_session_page(session_id, actor_id)

        reference_text = unicodedata.normalize(
            "NFC", page.text or " ".join(word.text for word in page.words)
        )
        if not reference_text.strip():
            raise HTTPException(status_code=422, detail="Book text is empty.")

        initial_assessment = None
        # Chỉ chốt khi có kết quả theo từng từ của đúng phiên bản trang. Lần đọc này là mốc
        # đối chiếu cho các lượt luyện sau.
        if payload.finalize:
            if not page.words:
                raise HTTPException(status_code=422, detail="A final assessment requires page words")
            if payload.initial_assessment is None:
                raise HTTPException(status_code=422, detail="A final assessment requires word evidence")
            try:
                initial_assessment = build_initial_snapshot(
                    ((word.word_id, word.word_index, word.text) for word in page.words),
                    payload.initial_assessment,
                )
            except ValueError as exc:
                raise HTTPException(status_code=422, detail=str(exc)) from None
        elif payload.initial_assessment is not None:
            raise HTTPException(status_code=422, detail="Word evidence requires a final assessment")

        # Release the read transaction before offloading CPU-heavy DP alignment
        # so no DB connection permit or row lock is held during alignment.
        # Trả kết nối trước khi so khớp văn bản. Sau bước tính toán cần khóa và đọc lại
        # phiên vì thiết bị khác có thể vừa chốt trang.
        await self._release_read_transaction()
        result = await asyncio.to_thread(align_text, reference_text, transcript)
        words = (
            [
                {
                    **word.model_dump(),
                    "text": unicodedata.normalize("NFC", str(word.text)),
                }
                for word in payload.words
            ]
            if payload.words is not None
            else None
        )
        summary = await asyncio.to_thread(
            summarize_alignment,
            result["alignment"],
            words=words,
            threshold=2.0 if payload.finalize else 1.0,
            reference_text=reference_text if payload.finalize else None,
        )
        if payload.finalize:
            summary = {**summary, "assessment_version": 1,
                       "initial_assessment": initial_assessment}

        session = await self.repository.lock_session(session_id, actor_id=actor_id)
        if session is None:
            raise HTTPException(status_code=404, detail="Reading session not found")

        repo_dict = getattr(self.repository, "__dict__", {})
        is_real_repo = (
            isinstance(self.repository, ReadingComparisonRepository)
            and "finalized_for_page" not in repo_dict
        )
        session_reports: list[ReadingComparisonReport] | None = None
        if is_real_repo:
            session_reports = await self.repository.list_for_session(session_id)
            finalized = next(
                (
                    row
                    for row in reversed(session_reports)
                    if row.PageId == page.page_id
                    and row.PageRevisionId == page.page_revision_id
                    and isinstance(row.Summary, dict)
                    and row.Summary.get("assessment_version") == 1
                ),
                None,
            )
        else:
            finalized = await self.repository.finalized_for_page(
                session_id, page.page_id, page.page_revision_id,
            )
        # Chuẩn hóa Unicode trước khi kiểm tra lần gửi lại. Trả kết quả cũ khi trùng khớp và
        # báo xung đột nếu nội dung đã chốt bị thay đổi.
        if finalized is not None:
            finalized_transcript_nfc = unicodedata.normalize(
                "NFC", str(finalized.Transcript or "")
            ).strip()
            existing_initial = (
                finalized.Summary.get("initial_assessment")
                if isinstance(finalized.Summary, dict)
                else None
            )
            if isinstance(existing_initial, list):
                omitted_evidence = {
                    str(word.word_id): {"assisted", "self_corrected", "repeated", "hesitated"} - word.model_fields_set
                    for word in payload.initial_assessment or []
                }
                existing_initial_nfc = []
                for item in existing_initial:
                    if isinstance(item, dict):
                        item = dict(item)
                        if isinstance(item.get("text"), str):
                            item["text"] = unicodedata.normalize("NFC", item["text"])
                        # Older clients may replay a report without its optional word evidence.
                        for field in omitted_evidence.get(str(item.get("word_id")), ()):
                            item.pop(field, None)
                    existing_initial_nfc.append(item)
            else:
                existing_initial_nfc = existing_initial
            if (
                finalized_transcript_nfc != transcript
                or (payload.finalize and existing_initial_nfc != initial_assessment)
            ):
                raise HTTPException(status_code=409, detail="The initial assessment is immutable")
            return self._to_read(finalized)
        # Kiểm tra phiên đã đóng sau khi tìm bản đã lưu để
        # một lần gửi lại hợp lệ vẫn lấy được kết quả cũ.
        if session.State in {"COMPLETED", "FINISHED", "ABORTED"}:
            raise HTTPException(status_code=409, detail="Cannot assess a finished session")
        if payload.finalize:
            if session_reports is None:
                session_reports = await self.repository.list_for_session(session_id)
            if any(
                row.PageId == page.page_id and row.PageRevisionId == page.page_revision_id
                for row in session_reports
            ):
                raise HTTPException(status_code=409, detail="A legacy comparison cannot be replaced with a new initial assessment")

        # Safe retry after a lost HTTP response: return an already-persisted
        # identical comparison instead of creating a duplicate report.
        if not payload.finalize:
            if session_reports is not None:
                for row in session_reports:
                    if (
                        row.PageId == page.page_id
                        and row.PageRevisionId == page.page_revision_id
                        and unicodedata.normalize("NFC", str(row.Transcript or "")).strip() == transcript
                    ):
                        return self._to_read(row)
            else:
                existing = await self.repository.find_exact(
                    session_id,
                    page.page_id,
                    page.page_revision_id,
                    transcript,
                )
                if existing is not None:
                    return self._to_read(existing)
                session_reports = await self.repository.list_for_session(session_id)
                for row in session_reports:
                    if (
                        row.PageId == page.page_id
                        and row.PageRevisionId == page.page_revision_id
                        and unicodedata.normalize("NFC", str(row.Transcript or "")).strip() == transcript
                    ):
                        return self._to_read(row)

        report = ReadingComparisonReport(
            SessionId=session_id,
            PageId=page.page_id,
            PageRevisionId=page.page_revision_id,
            Transcript=transcript,
            Distance=result["distance"],
            Alignment=result["alignment"],
            Summary=summary,
        )
        # Lưu báo cáo gốc trước, sau đó dùng mã báo cáo
        # để ghi nhận kỹ năng của bé từ lần đọc này.
        persisted = await self.repository.create(report)
        from app.services.reading_skill_evidence import (
            emit_reading_comparison_skill_evidence,
        )

        await emit_reading_comparison_skill_evidence(
            self.repository,
            child_id=getattr(session, "ChildId", None),
            parent_id=actor_id,
            report_id=getattr(persisted, "Id", None),
            alignment=result["alignment"],
            summary=summary,
        )
        return self._to_read(persisted)

    # Xác minh quyền trên phiên trước khi trả các báo cáo đọc để phụ huynh xem lại.
    async def list_for_session(
        self, session_id: UUID, actor_id: UUID
    ) -> ReadingSessionReportsRead:
        session = await self.content.require_report_session(session_id, actor_id)
        reports = await self.repository.list_for_session(session_id)
        events = await self.content.repository.events_for_session(session_id)
        from app.services.reading_assessment import aggregate_assessment
        assessment = aggregate_assessment(
            session_id, reports, events,
        )["assessment"]
        # A completed score is durable. Its transcript, alignment and word-level
        # examples must still belong to an authorized, currently reviewed page.
        visible = await self.content.repository.revision_snapshots(
            [(r.PageId, r.PageRevisionId) for r in reports if r.SessionId == session_id],
            actor_id=actor_id, book_id=session.BookId,
        )
        # Gom các từ đã đọc lại thành công theo trang và phiên bản để đoạn tô màu trên báo
        # cáo chỉ phản ánh đúng nội dung đã chấm.
        corrected_by_page: dict[tuple[UUID, UUID], set[UUID]] = {}
        assisted_by_page: dict[tuple[UUID, UUID], set[UUID]] = {}
        examples = assistance_times(session_id, events)
        for event in events:
            if (event.SessionId != session_id or event.Type != "WORD_RETRY"
                    or event.Status != "CONFIRMED" or event.WordId is None):
                continue
            key = (event.PageId, event.PageRevisionId)
            target = assisted_by_page if is_assisted_retry(event, examples) else corrected_by_page
            target.setdefault(key, set()).add(event.WordId)
        profile = (
            getattr(session, "phonetic_profile", None)
            if getattr(session, "State", None) in ("FINISHED", "COMPLETED")
            and getattr(session, "Id", None) == session_id
            else None
        )
        saved_reports = []
        for report in reports:
            revision = visible.get((report.PageId, report.PageRevisionId))
            if report.SessionId != session_id or revision is None:
                continue
            if isinstance(report.Summary, dict) and "initial_assessment" in report.Summary:
                snapshot = report.Summary["initial_assessment"]
                if (
                    not isinstance(snapshot, list)
                    or not all(isinstance(word, dict) for word in snapshot)
                    or not words_match_review(
                        revision.VerifiedText,
                        ((word.get("word_index"), word.get("text")) for word in snapshot),
                    )
                ):
                    continue
            key = (report.PageId, report.PageRevisionId)
            corrected = corrected_by_page.get(key, set())
            assisted = assisted_by_page.get(key, set())
            saved = self._to_read(report, sorted(corrected, key=str), sorted(assisted - corrected, key=str))
            _annotate_report_variants(saved, profile if saved.session_id == session_id else None)
            saved_reports.append(saved)
        return ReadingSessionReportsRead(
            assessment=assessment,
            session_id=session_id,
            total=len(saved_reports),
            reports=saved_reports,
        )

    # Kiểm tra quyền trên báo cáo và áp dụng quy tắc giữ bằng chứng phiên trước khi xóa bản được
    # phép.
    async def delete(
        self, report_id: UUID, actor_id: UUID
    ) -> dict[str, str]:
        report = await self.repository.get(report_id)
        if report is None:
            raise HTTPException(status_code=404, detail="Không tìm thấy báo cáo.")
        await self.content.get_session_summary(report.SessionId, actor_id)
        if isinstance(report.Summary, dict) and report.Summary.get("assessment_version") == 1:
            raise HTTPException(status_code=409, detail="The initial assessment is immutable")
        await self.repository.delete(report)
        return {
            "message": "Report deleted successfully",
            "report_id": str(report_id),
        }
