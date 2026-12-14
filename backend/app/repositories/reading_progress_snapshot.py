from datetime import date, datetime, timedelta, timezone
from uuid import UUID

from sqlalchemy import String, cast, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import ChildProfile, ProgressReport, ReadingSession
from app.schemas.system import ProgressPeriodOptionRead

AUTO_PROGRESS_SOURCE = "auto_completed_sessions_v1"


class ReadingProgressSnapshotRepository:
    """Queries for saved reports, restricted to the authenticated parent and child."""

    def __init__(self, db: AsyncSession):
        self.db = db

    async def lock_owned_child(self, actor_id: UUID, child_id: UUID) -> bool:
        # Locking the child serializes concurrent snapshot requests for the same
        # owner/period, avoiding duplicate writes without touching the schema.
        child = await self.db.scalar(
            select(ChildProfile.Id)
            .where(ChildProfile.Id == child_id, ChildProfile.ParentId == actor_id)
            .with_for_update()
        )
        return child is not None

    async def trusted_snapshot(
        self, actor_id: UUID, child_id: UUID, start: date, end: date,
    ) -> ProgressReport | None:
        return await self._snapshot(actor_id, child_id, start, end, "server_completed_sessions_v1")

    async def automatic_report(
        self, actor_id: UUID, child_id: UUID, start: date, end: date,
    ) -> ProgressReport | None:
        return await self._snapshot(actor_id, child_id, start, end, AUTO_PROGRESS_SOURCE)

    # Tách bản tổng hợp theo chủ hồ sơ, bé, kỳ và nguồn để lần đồng bộ tự động không ghi đè
    # báo cáo cùng ngày từ nguồn khác.
    async def _snapshot(
        self, actor_id: UUID, child_id: UUID, start: date, end: date, source: str,
    ) -> ProgressReport | None:
        return await self.db.scalar(
            select(ProgressReport)
            .join(ChildProfile, ProgressReport.ChildId == ChildProfile.Id)
            .where(
                ChildProfile.ParentId == actor_id,
                ProgressReport.ChildId == child_id,
                ProgressReport.PeriodStart == start,
                ProgressReport.PeriodEnd == end,
                ProgressReport.Summary["source"].as_string() == source,
            )
            .order_by(ProgressReport.GeneratedAt.desc(), ProgressReport.Id.desc())
            .limit(1)
        )

    @staticmethod
    def _completed(actor_id: UUID, child_id: UUID, cutoff: datetime):
        # Chỉ tính phiên có giờ kết thúc hợp lệ tại thời điểm chốt số liệu. Hỗ trợ cả hai
        # tên trạng thái hoàn tất đã lưu.
        return (
            select(ReadingSession.StartedAt, ReadingSession.EndedAt)
            .join(ChildProfile, ReadingSession.ChildId == ChildProfile.Id)
            .where(
                ChildProfile.ParentId == actor_id,
                ReadingSession.ChildId == child_id,
                or_(ReadingSession.State == "COMPLETED", ReadingSession.State == "FINISHED"),
                ReadingSession.EndedAt.is_not(None),
                ReadingSession.EndedAt >= ReadingSession.StartedAt,
                ReadingSession.EndedAt <= cutoff,
            )
        )

    async def latest_start(
        self, actor_id: UUID, child_id: UUID, cutoff: datetime,
    ) -> datetime | None:
        return await self.db.scalar(
            self._completed(actor_id, child_id, cutoff)
            .order_by(ReadingSession.StartedAt.desc()).limit(1)
        )

    async def needs_sync(
        self, actor_id: UUID, child_id: UUID, latest: ProgressPeriodOptionRead | None,
    ) -> bool:
        query = self._completed(actor_id, child_id, datetime.now(timezone.utc))
        if latest is None:
            return bool(await self.db.scalar(select(query.exists())))

        # Offline sessions keep their original timestamps. EndedAt alone cannot tell
        # whether an older session arrived after the automatic snapshot was saved.
        local_zone = timezone(timedelta(hours=7))
        begin = datetime.combine(latest.period_start, datetime.min.time(), tzinfo=local_zone)
        finish = datetime.combine(latest.period_end, datetime.min.time(), tzinfo=local_zone) + timedelta(days=1)
        # Phiên vừa chốt có thể vẫn nằm trong kỳ cũ hoặc đã bước sang ngày mới. Cả hai trường
        # hợp đều cần tính lại.
        newer = query.where(or_(
            ReadingSession.EndedAt > latest.generated_at,
            ReadingSession.StartedAt >= finish,
        )).exists()
        # Phiên ngoại tuyến đến muộn có thể mang ngày kết thúc cũ. Đối chiếu cả số phiên
        # trong kỳ để phát hiện trường hợp này.
        in_period = query.where(ReadingSession.StartedAt >= begin, ReadingSession.StartedAt < finish)
        count = select(func.count()).select_from(in_period.subquery()).scalar_subquery()
        stale = select(ProgressReport.Id).where(
            ProgressReport.Id == latest.id,
            ProgressReport.ChildId == child_id,
            ProgressReport.Summary["source"].as_string() == AUTO_PROGRESS_SOURCE,
            # A missing JSON key yields SQL NULL, which a plain != comparison would miss.
            or_(
                ProgressReport.Summary["completed_sessions"].as_string().is_distinct_from(cast(count, String)),
                ProgressReport.Summary["reading_duration_ms"].as_string().is_(None),
            ),
        ).exists()
        return bool(await self.db.scalar(select(or_(newer, stale))))

    async def completed_sessions(
        self, actor_id: UUID, child_id: UUID, start: datetime, end: datetime, cutoff: datetime
    ) -> list[tuple[datetime, datetime]]:
        result = await self.db.execute(
            self._completed(actor_id, child_id, cutoff).where(
                ReadingSession.StartedAt >= start, ReadingSession.StartedAt < end,
            )
        )
        return list(result.all())

    async def save(self, snapshot: ProgressReport) -> ProgressReport:
        self.db.add(snapshot)
        try:
            await self.db.commit()
            await self.db.refresh(snapshot)
        except Exception:
            await self.db.rollback()
            raise
        return snapshot
