"""Maintain one server-calculated progress snapshot per reading day and child."""

from datetime import datetime, timedelta, timezone
import logging
from uuid import UUID, uuid4

from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import ProgressReport
from app.repositories.reading_progress_snapshot import (
    AUTO_PROGRESS_SOURCE,
    ReadingProgressSnapshotRepository,
)
from app.services.child_progress.metrics import MAX_SESSION_MINUTES, VIETNAM_TZ, local_date


logger = logging.getLogger(__name__)


# Chạy sau khi đã lưu phiên. Lỗi tổng hợp được ghi vào nhật ký để có thể đồng bộ lại mà bé
# không cần đọc lại phiên đó.
async def update_saved_progress(db: AsyncSession, child_id: UUID, actor_id: UUID) -> None:
    """Refresh aggregates only after the session and its reports have been committed."""
    try:
        await ReadingProgressSnapshotService(ReadingProgressSnapshotRepository(db)).sync(
            child_id, actor_id,
        )
    except Exception as exc:
        # Opening Progress can retry this without replaying the child's completed session.
        logger.warning("reading_progress_sync_failed: %s", type(exc).__name__)
    finally:
        # An unchanged snapshot may still hold a lock from the ownership check.
        try:
            await db.rollback()
        except Exception as exc:
            logger.warning("reading_progress_release_failed: %s", type(exc).__name__)


def as_utc(value: datetime) -> datetime:
    if value.tzinfo is None:
        return value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc)


def bounded_session_duration_ms(start: datetime | None, end: datetime | None) -> int:
    if start is None or end is None:
        return 0
    elapsed = (as_utc(end) - as_utc(start)) // timedelta(milliseconds=1)
    return max(0, min(elapsed, MAX_SESSION_MINUTES * 60_000))


class ReadingProgressSnapshotService:
    def __init__(self, repository: ReadingProgressSnapshotRepository):
        self.repository = repository

    async def sync(self, child_id: UUID, actor_id: UUID) -> ProgressReport | None:
        # Serialize concurrent finishes and recovery requests before looking for a row.
        # Giữ khóa trên hồ sơ thuộc phụ huynh hiện tại để hai lần kết thúc hoặc đồng bộ đồng
        # thời không tạo trùng báo cáo.
        if not await self.repository.lock_owned_child(actor_id, child_id):
            raise HTTPException(status_code=404, detail="Resource not found")

        # Cố định cùng một thời điểm cho cả truy vấn tìm kỳ và truy vấn lấy phiên, tránh trộn số
        # liệu khi có phiên vừa kết thúc.
        cutoff = datetime.now(timezone.utc)
        latest = await self.repository.latest_start(actor_id, child_id, cutoff)
        if latest is None:
            return None

        # Match the progress screen's 30-day window, including older offline sessions.
        # Kỳ tự động gồm 30 ngày theo giờ Việt Nam, kết thúc vào ngày bắt đầu của phiên hoàn
        # tất gần nhất, kể cả khi đồng bộ muộn.
        end = local_date(latest)
        start = end - timedelta(days=29)
        begin = datetime.combine(start, datetime.min.time(), tzinfo=VIETNAM_TZ)
        sessions = await self.repository.completed_sessions(
            actor_id, child_id, begin, begin + timedelta(days=30), cutoff,
        )
        if not sessions:
            return None

        # Cộng thời lượng đã giới hạn của từng phiên và lưu mốc kết thúc mới nhất. Chỉ cập
        # nhật bản tự động khi các giá trị thay đổi.
        summary = {
            "source": AUTO_PROGRESS_SOURCE,
            "completed_sessions": len(sessions),
            "reading_duration_ms": sum(bounded_session_duration_ms(a, b) for a, b in sessions),
            "last_session_end": max(b for _, b in sessions).isoformat(),
        }
        # Chỉ tìm bản tự động của đúng kỳ. Nếu số liệu giống hệt, giữ nguyên ID và thời điểm tạo
        # để lần đọc sau không bị hiểu là có thay đổi.
        row = await self.repository.automatic_report(actor_id, child_id, start, end)
        if row is None:
            row = ProgressReport(Id=uuid4(), ChildId=child_id, PeriodStart=start, PeriodEnd=end)
        elif row.Summary == summary:
            return row
        row.Summary = summary
        row.GeneratedAt = cutoff
        return await self.repository.save(row)
