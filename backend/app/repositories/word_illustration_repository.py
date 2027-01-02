"""Reading evidence and server-only, family-scoped illustration jobs."""
from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import NamedTuple
from uuid import UUID, uuid4

from fastapi import HTTPException
from sqlalchemy import and_, delete, func, or_, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import (
    Book, BookPage, ChildProfile, PageRevision, PageRevisionWord, Profile,
    ReadingComparisonReport, ReadingEvent, ReadingSession, ReadingSessionPage,
    WordIllustration,
)
from app.policies.book_access import is_book_private, is_catalog_book, is_private_page_readable
from app.repositories.book_repository import CatalogRepository
from app.services.child_progress.metrics import ReportRow, analyze_first_pass, first_pass_reports
from app.services.ocr_ai.page_review import book_context
from app.services.reading_assessment import initial_snapshot
from app.services.reviewed_reading_words import require_reviewed_source
from app.services.text_alignment import normalize_text

MAX_ATTEMPTS = 3
MAX_RUNNING = 2
MAX_DAILY_ATTEMPTS = 24
LEASE_DURATION = timedelta(minutes=6)


class WordRow(NamedTuple):
    Id: UUID
    WordIndex: int
    Text: str


@dataclass(frozen=True, repr=False)
class ApprovedPage:
    private: bool
    text: str
    image_sha: str
    book_context_sha: str
    words: tuple[WordRow, ...]


@dataclass(frozen=True)
class WordEvidence:
    book_id: UUID
    page_id: UUID
    revision_id: UUID
    word_ids: tuple[UUID, ...]
    index: int | None
    aligned: bool = False


@dataclass(frozen=True, repr=False)
class ArtRecord:
    id: UUID
    parent_id: UUID
    child_id: UUID
    key: str
    status: str
    lease: UUID | None
    path: str | None = None
    sha: str | None = None
    receipt: dict | None = None
    retry_at: datetime | None = None
    attempts: int = 1

    def due(self, now: datetime) -> bool:
        return bool(self.retry_at and self.retry_at <= now and self.status != "READY")


def report_evidence(report: ReportRow, book_id: UUID, word: str) -> WordEvidence | None:
    """Bind an error to one occurrence. Never infer a position from a transcript."""
    if not report.page_id or not report.page_revision_id:
        return None
    summary = report.summary if isinstance(report.summary, dict) else {}
    version = summary.get("assessment_version")
    if version is not None and (type(version) is not int or version != 1):
        return None
    if not analyze_first_pass(report):
        return None
    source = (book_id, report.page_id, report.page_revision_id)
    if version == 1:
        words = sorted(initial_snapshot(summary) or [], key=lambda w: w["word_index"])
        matches = []
        for i, first in enumerate(words):
            parts: list[str] = []
            ids = []
            for offset, row in enumerate(words[i:i + 6]):
                if (row["word_index"] != first["word_index"] + offset
                        or row["status"] not in {"MISPRONUNCIATION", "OMISSION"}
                        or row.get("self_corrected") is True):
                    break
                parts.extend(normalize_text(row["text"]))
                try:
                    ids.append(UUID(row["word_id"]))
                except ValueError:
                    return None
                phrase = " ".join(parts)
                if phrase == word:
                    matches.append(WordEvidence(*source, tuple(ids), first["word_index"]))
                    break
                if not word.startswith(phrase + " "):
                    break
        return matches[0] if len(matches) == 1 else None

    if not isinstance(report.alignment, list):
        return None
    entries = [item for item in report.alignment if isinstance(item, dict)
               and type(item.get("book_index")) is int and item["book_index"] >= 0]
    last = max((item["book_index"] for item in entries
                if item.get("status") in ("MATCH", "SUBSTITUTE")), default=-1)
    indices = [
        item["book_index"] for item in entries
        if item["book_index"] <= last and item.get("status") in ("SUBSTITUTE", "DELETE")
        and isinstance(item.get("book_word"), str)
        and " ".join(normalize_text(item["book_word"])) == word
    ]
    if len(indices) != 1:
        return None
    return WordEvidence(*source, (), indices[0], aligned=True)


def _mentions_phrase(report: ReportRow, word: str) -> bool:
    """Do not cross a newer ambiguous or successful assessment of this phrase."""
    summary = report.summary if isinstance(report.summary, dict) else {}
    if "assessment_version" in summary:
        rows = initial_snapshot(summary) if summary.get("assessment_version") == 1 else None
        if rows is None:
            return True  # Unknown assessment on a matching page. Do not guess.
        tokens = [item["text"] for item in sorted(rows, key=lambda item: item["word_index"])]
    elif isinstance(report.alignment, list):
        tokens = [item["book_word"] for item in report.alignment
                  if isinstance(item, dict) and isinstance(item.get("book_word"), str)]
    else:
        return True
    return f" {word} " in " " + " ".join(normalize_text(" ".join(tokens))) + " "


def _source_scope(model, child_id: UUID, parent_id: UUID, since: datetime):
    # The page and revision must be the ones pinned when the session started.
    return (
        ReadingSession.ChildId == child_id, ChildProfile.ParentId == parent_id,
        ReadingSession.StartedAt >= since, ReadingSessionPage.SessionId == model.SessionId,
        ReadingSessionPage.PageId == model.PageId,
        ReadingSessionPage.PageRevisionId == model.PageRevisionId,
    )


class WordIllustrationRepository:
    def __init__(self, db: AsyncSession):
        self.db = db

    @staticmethod
    def _owner_query(child_id: UUID, parent_id: UUID, result):
        return (select(result).select_from(ChildProfile).join(Profile, Profile.Id == ChildProfile.ParentId)
                .where(ChildProfile.Id == child_id, Profile.Id == parent_id,
                       Profile.Active == 1, Profile.Role == "parent"))

    async def pending_for_owner(self, child_id: UUID, parent_id: UUID, word: str) -> bool | None:
        """A single indexed lookup for polls. None means the active parent does not own this profile."""
        art = WordIllustration
        pending = select(art.Id).where(
            art.ChildId == child_id, art.ParentId == parent_id, art.NormalizedWord == word,
            art.Status == "PENDING", art.RetryAt > func.now(),
        ).exists()
        return await self.db.scalar(self._owner_query(child_id, parent_id, pending))

    async def owned_child(self, child_id: UUID, parent_id: UUID, *, lock: bool = False) -> bool:
        query = self._owner_query(child_id, parent_id, ChildProfile.Id)
        if lock:
            query = query.with_for_update(of=Profile)
        return (await self.db.scalar(query)) is not None

    async def recent_errors(
        self, parent_id: UUID, child_id: UUID, session_id: UUID,
    ) -> list[tuple[str, WordEvidence]]:
        """Bounded preparation after a real completion, never from a transcript or a browser hint."""
        now = datetime.now(timezone.utc)
        report = ReadingComparisonReport
        rows = (await self.db.execute(
            select(ReadingSession.BookId, report.CreatedAt, report.Alignment, report.Summary,
                   report.PageId, report.PageRevisionId)
            .select_from(report)
            .join(ReadingSession, ReadingSession.Id == report.SessionId)
            .join(ChildProfile, ChildProfile.Id == ReadingSession.ChildId)
            .join(ReadingSessionPage, ReadingSessionPage.SessionId == report.SessionId)
            .where(
                *_source_scope(report, child_id, parent_id, now - timedelta(days=90)),
                ReadingSession.Id == session_id,
                ReadingSession.State.in_(("COMPLETED", "FINISHED")),
                ReadingSession.EndedAt.between(now - timedelta(minutes=10), now),
                ReadingSession.EndedAt >= ReadingSession.StartedAt,
                ReadingSessionPage.Status == "COMPLETED",
            )
            .order_by(report.CreatedAt.desc(), report.Id.desc()).limit(51)
        )).all()
        if not rows or len(rows) > 50:
            return []
        reports = first_pass_reports([
            ReportRow(session_id, r.CreatedAt, r.Alignment, r.Summary, r.PageId, r.PageRevisionId)
            for r in rows
        ])
        selected: dict[str, WordEvidence] = {}
        for item in sorted(reports, key=lambda r: r.created_at, reverse=True):
            assessment = analyze_first_pass(item)
            if not assessment:
                continue
            for raw in assessment["errors"]:
                word = " ".join(normalize_text(raw))
                if not word or word in selected or len(word) > 80:
                    continue
                ref = report_evidence(item, rows[0].BookId, word)
                if ref:
                    selected[word] = ref
                    if len(selected) >= 8:
                        return list(selected.items())
        return list(selected.items())

    async def latest_word_evidence(
        self, child_id: UUID, parent_id: UUID, normalized_word: str,
    ) -> WordEvidence | None:
        since = datetime.now(timezone.utc) - timedelta(days=90)
        event = ReadingEvent
        direct = (await self.db.execute(
            select(ReadingSession.BookId, event.PageId, event.PageRevisionId, event.WordId,
                   PageRevisionWord.WordIndex, event.Type, event.Status, event.CreatedAt)
            .select_from(event)
            .join(ReadingSession, ReadingSession.Id == event.SessionId)
            .join(ChildProfile, ChildProfile.Id == ReadingSession.ChildId)
            .join(ReadingSessionPage, ReadingSessionPage.SessionId == event.SessionId)
            .join(PageRevisionWord, and_(PageRevisionWord.Id == event.WordId,
                                        PageRevisionWord.PageRevisionId == event.PageRevisionId))
            .where(
                *_source_scope(event, child_id, parent_id, since),
                PageRevisionWord.NormalizedText.in_((normalized_word, normalized_word.replace(" ", "-"))),
                or_(
                    and_(event.Type == "WORD_RETRY", event.Status.in_(("FAILED", "CONFIRMED"))),
                    and_(event.Type.in_(("MISPRONUNCIATION", "OMISSION", "SUBSTITUTION")),
                         event.Status.in_(("CONFIRMED", "FEEDBACK_GIVEN", "FAILED"))),
                ),
            ).order_by(event.CreatedAt.desc(), event.Id.desc()).limit(1)
        )).first()
        report = ReadingComparisonReport
        # Limit the candidates by revision words before fetching any JSON. The
        # actual word, position and spelling are rechecked against the publication.
        identifiers = (select(PageRevisionWord.Id)
                       .where(PageRevisionWord.PageRevisionId == report.PageRevisionId,
                              PageRevisionWord.NormalizedText.in_(
                                  (normalized_word, normalized_word.split()[0], normalized_word.replace(" ", "-"))
                              )).exists())
        rows = (await self.db.execute(
            select(ReadingSession.BookId, report.SessionId, report.PageId, report.PageRevisionId,
                   report.CreatedAt, report.Alignment, report.Summary)
            .select_from(report)
            .join(ReadingSession, ReadingSession.Id == report.SessionId)
            .join(ChildProfile, ChildProfile.Id == ReadingSession.ChildId)
            .join(ReadingSessionPage, ReadingSessionPage.SessionId == report.SessionId)
            .where(*_source_scope(report, child_id, parent_id, since), identifiers)
            .order_by(report.CreatedAt.desc(), report.Id.desc()).limit(250)
        )).all()
        books = {r.SessionId: r.BookId for r in rows}
        reports = first_pass_reports([
            ReportRow(r.SessionId, r.CreatedAt, r.Alignment, r.Summary, r.PageId, r.PageRevisionId)
            for r in rows
        ])
        for item in sorted(reports, key=lambda r: r.created_at, reverse=True):
            if direct is not None and direct.CreatedAt >= item.created_at:
                break
            if _mentions_phrase(item, normalized_word):
                return report_evidence(item, books[item.session_id], normalized_word)
        if direct is None or (direct.Type == "WORD_RETRY" and direct.Status == "CONFIRMED"):
            return None
        return WordEvidence(direct.BookId, direct.PageId, direct.PageRevisionId,
                            (direct.WordId,), int(direct.WordIndex))

    async def approved_page(
        self, parent_id: UUID, evidence: WordEvidence,
    ) -> ApprovedPage | None:
        result = (await self.db.execute(
            select(Book, BookPage, PageRevision)
            .select_from(Book)
            .join(BookPage, BookPage.BookId == Book.Id)
            .join(PageRevision, PageRevision.Id == BookPage.CurrentVerifiedRevisionId)
            .where(
                Book.Id == evidence.book_id, BookPage.Id == evidence.page_id,
                PageRevision.Id == evidence.revision_id,
                CatalogRepository.readable_book(parent_id), CatalogRepository.eligible_page(),
                or_(is_catalog_book(), is_private_page_readable()),
            ).execution_options(populate_existing=True)
        )).first()
        if result is None:
            return None
        book, page, revision = result
        private = is_book_private(book)
        text = revision.VerifiedText or ""
        try:
            review = require_reviewed_source(
                page, revision, text=text, context=book_context(book.Title, book.Author), private=private,
            )
        except HTTPException:
            return None
        words = (await self.db.execute(
            select(PageRevisionWord.Id, PageRevisionWord.WordIndex, PageRevisionWord.Text)
            .where(PageRevisionWord.PageRevisionId == revision.Id)
            .order_by(PageRevisionWord.WordIndex)
        )).all()
        return ApprovedPage(private, text, review["image_sha256"], review["context_sha256"],
                            tuple(WordRow(*row) for row in words))

    async def find(self, child_id: UUID, key: str) -> ArtRecord | None:
        art = WordIllustration
        row = (await self.db.execute(
            select(art.Id, art.ParentId, art.ChildId, art.ContextHash, art.Status, art.Lease,
                   art.ObjectPath, art.ImageSha256, art.ModerationReceipt, art.RetryAt, art.Attempts)
            .where(art.ChildId == child_id, art.ContextHash == key)
        )).one_or_none()
        return ArtRecord(*row) if row else None

    async def _installed(self) -> bool:
        # A rolling deployment can still be serving profile requests before the
        # optional illustration table is installed. Those families have no assets.
        if self.db.get_bind().dialect.name != "postgresql":
            return True
        return bool(await self.db.scalar(select(func.to_regclass("wordillustrations"))))

    async def discard_for_profile(self, parent_id: UUID, child_id: UUID) -> list[ArtRecord]:
        return await self.discard(parent_id, child_id=child_id) if await self._installed() else []

    async def discard_for_parent(self, parent_id: UUID) -> list[ArtRecord]:
        if not await self._installed():
            return []
        return await self._discard_matching(WordIllustration.ParentId == parent_id)

    async def discard(
        self, parent_id: UUID, *, child_id: UUID | None = None,
        book_id: UUID | None = None, page_id: UUID | None = None,
    ) -> list[ArtRecord]:
        """Detach assets in the owner's transaction. Only remove files after commit."""
        if not (book_id or child_id) or (page_id and not book_id):
            raise ValueError("A child or book scope is required")
        art = WordIllustration
        criteria = [art.ParentId == parent_id]
        for column, value in ((art.ChildId, child_id), (art.BookId, book_id), (art.PageId, page_id)):
            if value:
                criteria.append(column == value)
        return await self._discard_matching(and_(*criteria))

    async def _discard_matching(self, criteria) -> list[ArtRecord]:
        art = WordIllustration
        query = delete(art.__table__).where(criteria)
        rows = await self.db.execute(query.returning(
            art.Id, art.ParentId, art.ChildId, art.ContextHash, art.Status, art.Lease, art.ObjectPath,
        ))
        return [ArtRecord(*row) for row in rows if row[6]]

    async def claim(
        self, parent_id: UUID, child_id: UUID, word: str, key: str, ref: WordEvidence,
    ) -> ArtRecord | None:
        """Serialize short reservations per family. No database lock spans I/O."""
        art = WordIllustration
        if not await self.owned_child(child_id, parent_id, lock=True):
            return None
        now = datetime.now(timezone.utc)
        current = await self.find(child_id, key)
        if current and (not current.due(now) or current.attempts >= MAX_ATTEMPTS
                        or current.parent_id != parent_id):
            return None
        used, running = (await self.db.execute(
            select(func.coalesce(func.sum(art.Attempts), 0),
                   func.count().filter(art.Status == "PENDING", art.RetryAt > now))
            .where(art.ParentId == parent_id, art.UpdatedAt >= now - timedelta(days=1))
        )).one()
        if used >= MAX_DAILY_ATTEMPTS or running >= MAX_RUNNING:
            return None
        lease = uuid4()
        values = dict(lease_token=lease, retry_at=now + LEASE_DURATION,
                      status="PENDING", updatedat=now, error_code=None)
        if current:
            stmt = update(art.__table__).where(
                art.Id == current.id, art.RetryAt <= now, art.Status != "READY",
                art.Attempts == current.attempts,
            ).values(**values, attempts=current.attempts + 1)
        else:
            stmt = insert(art.__table__).values(
                **values, parentid=parent_id, childid=child_id, bookid=ref.book_id,
                pageid=ref.page_id, revisionid=ref.revision_id, normalizedword=word,
                context_hash=key,
            ).on_conflict_do_nothing(index_elements=["childid", "context_hash"])
        record_id = await self.db.scalar(stmt.returning(art.Id))
        await self.db.commit()
        if not record_id:
            return None
        return ArtRecord(record_id, parent_id, child_id, key, "PENDING", lease)

    @staticmethod
    def _active(record: ArtRecord):
        art = WordIllustration
        return and_(
            art.Id == record.id, art.ChildId == record.child_id, art.ParentId == record.parent_id,
            art.ContextHash == record.key, art.Lease == record.lease, art.Status == "PENDING",
            art.RetryAt > func.now(),
        )

    async def is_current(self, record: ArtRecord) -> bool:
        return (await self.db.scalar(select(WordIllustration.Id).where(self._active(record)))) is not None

    async def publish(
        self, record: ArtRecord, path: str, sha: str, receipt: dict,
        provider: str | None, model: str | None,
    ) -> bool:
        art = WordIllustration
        row = await self.db.scalar(
            update(art.__table__).where(self._active(record)).values(
                status="READY", object_path=path, image_sha256=sha,
                moderation_receipt=receipt, provider_id=provider, model_id=model,
                lease_token=None, retry_at=None, updatedat=func.now(),
            ).returning(art.Id)
        )
        await self.db.commit()
        return row is not None

    async def fail(self, record: ArtRecord, code: str, *, transient: bool) -> None:
        retry_at = datetime.now(timezone.utc) + timedelta(minutes=10) if transient else None
        await self.db.execute(
            update(WordIllustration.__table__).where(self._active(record)).values(
                status="UNAVAILABLE", lease_token=None, retry_at=retry_at,
                updatedat=func.now(), error_code=code,
            )
        )
        await self.db.commit()
