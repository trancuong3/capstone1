"""SQL persistence and short transaction boundaries for karaoke."""
from contextlib import asynccontextmanager
from copy import deepcopy
from dataclasses import dataclass
from types import SimpleNamespace
from uuid import UUID, uuid4

from sqlalchemy import func, inspect, null, or_, select, text, update
from sqlalchemy.orm import aliased, with_expression

from app.models.karaoke import KaraokeImportReceipt, KaraokeSong, KaraokeSongVersion, utcnow
from app.models.profile import ChildProfile, Profile
from app.repositories.karaoke_practice_repository import KaraokePracticeRepository


@dataclass
class SongState:
    song: KaraokeSong
    draft: KaraokeSongVersion | None
    published: KaraokeSongVersion | None

    # Chụp các cột ORM thành dữ liệu độc lập trước khi rollback giao dịch đọc.
    # Tránh ORM tự tải lại dữ liệu trong lúc service đang gọi Storage hoặc xử lý bất đồng bộ.
    def snapshot(self):
        """Materialize only columns before rollback expires ORM objects."""
        def freeze(record):
            if record is None:
                return None
            return SimpleNamespace(**{
                column.key: deepcopy(getattr(record, column.key))
                for column in record.__table__.columns
            })
        return SongState(freeze(self.song), freeze(self.draft), freeze(self.published))


class ConcurrentKaraokeUpdate(Exception):
    pass


# Tầng truy cập database của karaoke; gom truy vấn, giao dịch và kiểm soát sửa đồng thời.
class KaraokeRepository:
    def __init__(self, db):
        self.db = db

    # Phạm vi đọc: luôn kết thúc giao dịch để không giữ kết nối trong lúc service làm việc với media.
    @asynccontextmanager
    async def read(self):
        try:
            yield
        finally:
            await self.db.rollback()

    # Phạm vi ghi: commit khi toàn bộ thao tác thành công, rollback nếu có lỗi hoặc bị hủy.
    @asynccontextmanager
    async def write(self):
        try:
            yield
            await self.db.commit()
        except BaseException:
            await self.db.rollback()
            raise

    async def actor(self, actor_id):
        row = (await self.db.execute(
            select(Profile.Role, Profile.Active).where(Profile.Id == actor_id)
        )).first()
        return tuple(row) if row else None

    # Tra lớp bằng cả child_id và parent_id; đây là điều kiện sở hữu trẻ ở mức truy vấn.
    async def child_grade(self, actor_id, child_id):
        return await self.db.scalar(select(ChildProfile.Grade).where(
            ChildProfile.Id == child_id, ChildProfile.ParentId == actor_id,
        ))

    # Nạp trạng thái bài cùng bản nháp/bản xuất bản; khóa hàng khi service chuẩn bị ghi.
    async def state(self, song_id, *, lock=False, published_only=False, allow_legacy_layout=False):
        query = select(KaraokeSong).where(KaraokeSong.id == song_id)
        if lock:
            query = query.with_for_update().execution_options(populate_existing=True)
        song = await self.db.scalar(query)
        if song is None:
            return None
        version_query = select(KaraokeSongVersion)
        if published_only or allow_legacy_layout:
            # Khi chỉ xem/nghe, đọc loại nguồn từ bản ghi. Schema cũ trả NULL nếu chưa có cột.
            version_row = KaraokeSongVersion.__table__.table_valued()
            audio_layout = func.to_jsonb(version_row).op("->>")("audio_layout")
            version_query = version_query.options(
                with_expression(KaraokeSongVersion.audio_layout, audio_layout),
            )
        versions = version_query.where(KaraokeSongVersion.song_id == song_id)
        draft = None
        if not published_only:
            draft = await self.db.scalar(versions.where(KaraokeSongVersion.state == "DRAFT"))
        published = None
        if song.published_version_id:
            published = await self.db.scalar(versions.where(
                KaraokeSongVersion.id == song.published_version_id,
            ))
        return SongState(song, draft, published)

    async def missing_import_migrations(self, *, needs_receipt: bool) -> list[str]:
        # Dùng cùng search_path với ORM và kiểm schema trước khi gửi media sang Storage.
        receipt_ready, layout_ready = (await self.db.execute(text("""
            SELECT to_regclass('karaoke_import_receipts') IS NOT NULL,
                   EXISTS (
                       SELECT 1 FROM pg_attribute
                       WHERE attrelid = to_regclass('karaoke_song_versions')
                         AND attname = 'audio_layout' AND attnum > 0 AND NOT attisdropped
                   )
        """))).one()
        missing = []
        if needs_receipt and not receipt_ready:
            missing.append("20261203010000")
        if not layout_ready:
            missing.append("20261204020000")
        return missing

    async def create(self, actor_id, values, *, song_id=None, draft_version_id=None):
        now = utcnow()
        song = KaraokeSong(id=song_id or uuid4(), status="DRAFT", revision=1,
                           created_by=actor_id, created_at=now, updated_at=now)
        self.db.add(song)
        await self.db.flush()
        draft = await self.add_draft(song.id, actor_id, 1, values, version_id=draft_version_id)
        return SongState(song, draft, None)

    # Chỉ tái sử dụng lời khi bản thu khớp hash/thời lượng và có liên kết timing hợp lệ.
    # Không nhận diện một bài chỉ dựa vào tên file hoặc tiêu đề tương tự.
    async def matching_recording(self, sha256, duration_ms):
        """Only reuse a uniquely identified published recording with bound lyrics."""
        rows = (await self.db.scalars(
            select(KaraokeSongVersion).join(
                KaraokeSong, KaraokeSong.published_version_id == KaraokeSongVersion.id
            ).where(
                KaraokeSong.status == "PUBLISHED",
                KaraokeSongVersion.state == "PUBLISHED",
                KaraokeSongVersion.audio_sha256 == sha256,
                KaraokeSongVersion.timed_audio_sha256 == sha256,
                KaraokeSongVersion.duration_ms == duration_ms,
            ).limit(2)
        )).all()
        if not rows:
            # A previously uploaded vocal MP3 has a different hash from its published backing.
            # Reuse its reviewed text only when the source and final media share a proven clock.
            from app.models.karaoke_processing import KaraokeProcessingJob as Job
            origins = (await self.db.execute(
                select(KaraokeSongVersion, Job.provenance["timeline_offset_ms"].as_integer())
                .join(KaraokeSong, KaraokeSong.published_version_id == KaraokeSongVersion.id)
                .join(Job, Job.id == KaraokeSongVersion.origin_job_id)
                .where(KaraokeSong.status == "PUBLISHED", KaraokeSongVersion.state == "PUBLISHED",
                       KaraokeSongVersion.reviewed_at.is_not(None),
                       KaraokeSongVersion.timed_audio_sha256 == KaraokeSongVersion.audio_sha256,
                       Job.status == "APPLIED", Job.mode == "VOCAL_TRACK", Job.input_audio_sha256 == sha256,
                       Job.input_duration_ms == duration_ms,
                       Job.result_audio_sha256 == KaraokeSongVersion.audio_sha256).limit(2)
            )).all()
            if len(origins) == 1:
                version, offset = origins[0]
                if offset == 0 and version.duration_ms == duration_ms:
                    return {"title": version.title, "author": version.author,
                            "lyrics": deepcopy(version.lyrics), "original_vocal": True}
        if len(rows) != 1:
            return None
        row = rows[0]
        return {"title": row.title, "author": row.author, "lyrics": deepcopy(row.lyrics)}

    async def creation_lock(self):
        # A short, independent lock serializes optional create intent keys.
        await self.db.execute(text("SELECT pg_advisory_xact_lock(144764,110018)"))

    async def creation_state(self, actor_id, key):
        song = await self.db.scalar(select(KaraokeSong).where(
            KaraokeSong.created_by == actor_id, KaraokeSong.creation_request_id == key,
        ))
        return await self.state(song.id) if song else None

    # Sau khi trình duyệt đóng, tiến trình phục hồi chỉ nhận lượt nhập còn dang dở của quản trị
    # viên đang hoạt động và đã hết hạn giữ việc.
    async def next_pending_import(self):
        return (await self.db.execute(
            select(KaraokeSong.created_by, KaraokeSong.creation_request_id)
            .join(KaraokeImportReceipt, KaraokeImportReceipt.song_id == KaraokeSong.id)
            .join(Profile, Profile.Id == KaraokeSong.created_by)
            .where(KaraokeImportReceipt.pending.is_not(None),
                   or_(KaraokeImportReceipt.lease_until.is_(None), KaraokeImportReceipt.lease_until <= func.now()),
                   Profile.Role == "admin", Profile.Active == 1)
            .order_by(KaraokeSong.updated_at, KaraokeSong.id).limit(1)
        )).first()

    async def add_import_receipt(self, **values):
        self.db.add(KaraokeImportReceipt(**values))

    async def import_receipt(self, song_id, *, lock=False):
        query = select(KaraokeImportReceipt).where(KaraokeImportReceipt.song_id == song_id)
        if lock:
            query = query.with_for_update().execution_options(populate_existing=True)
        return await self.db.scalar(query)

    async def add_draft(self, song_id, actor_id, version_no, values, *, version_id=None):
        now = utcnow()
        version = KaraokeSongVersion(
            id=version_id or uuid4(), song_id=song_id, version_no=version_no, state="DRAFT",
            created_by=actor_id, created_at=now, updated_at=now, **values,
        )
        self.db.add(version)
        await self.db.flush()
        return version

    async def next_version(self, song_id):
        return 1 + (await self.db.scalar(select(func.max(KaraokeSongVersion.version_no)).where(
            KaraokeSongVersion.song_id == song_id,
        )) or 0)

    # Tăng revision có điều kiện để phát hiện bản đã bị người khác sửa trước khi lưu.
    async def bump(self, song, expected_revision):
        now = utcnow()
        # Ghi nhớ thay đổi nguồn và lời trước khi flush làm mất lịch sử thay đổi của ORM.
        changed_analysis_ids = [
            version.id
            for version in self.db.dirty
            if isinstance(version, KaraokeSongVersion) and version.song_id == song.id
            and version.state == "DRAFT"
            and any(inspect(version).attrs[field].history.has_changes()
                    for field in ("audio_sha256", "reference_audio_sha256", "lyrics"))
        ]
        # Flush business changes under the row lock; publication FK is deferred.
        await self.db.flush()
        # Đổi nhạc, nguồn tham chiếu hoặc lời sẽ làm lưới nhịp và giai điệu đã phân tích mất giá
        # trị. Dọn chúng trong cùng giao dịch lưu.
        for version_id in changed_analysis_ids:
            await KaraokePracticeRepository(self.db).clear_stale_analysis(version_id)
        result = await self.db.execute(update(KaraokeSong).where(
            KaraokeSong.id == song.id, KaraokeSong.revision == expected_revision,
        ).values(revision=expected_revision + 1, updated_at=now).returning(KaraokeSong.id))
        if result.scalar_one_or_none() is None:
            raise ConcurrentKaraokeUpdate()
        song.revision = expected_revision + 1
        song.updated_at = now

    async def referenced(self, path):
        version = await self.db.scalar(select(KaraokeSongVersion.id).where(or_(
            KaraokeSongVersion.audio_path == path, KaraokeSongVersion.cover_path == path,
            KaraokeSongVersion.reference_audio_path == path,
        )).limit(1))
        if version:
            return True
        from app.repositories.karaoke_processing_repository import KaraokeProcessingRepository
        return await KaraokeProcessingRepository(self.db).references(path)

    async def list_states(self, *, search, status, grade, limit, offset):
        draft, published = aliased(KaraokeSongVersion), aliased(KaraokeSongVersion)
        query = select(KaraokeSong, draft, published).outerjoin(draft, (
            (draft.song_id == KaraokeSong.id) & (draft.state == "DRAFT")
        )).outerjoin(published, (
            (published.id == KaraokeSong.published_version_id) &
            (published.song_id == KaraokeSong.id)
        )).options(
            # Danh sách bài không sử dụng loại nguồn audio.
            with_expression(draft.audio_layout, null()),
            with_expression(published.audio_layout, null()),
        )
        if grade is not None:
            query = query.where(KaraokeSong.status == "PUBLISHED", published.state == "PUBLISHED",
                                published.min_grade <= grade, published.max_grade >= grade)
            title = published.title
            author = published.author
        else:
            title = func.coalesce(func.nullif(draft.title, ""), published.title, "")
            author = func.coalesce(draft.author, published.author)
            if status:
                query = query.where(KaraokeSong.status == status)
        if search:
            literal = search.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
            pattern = f"%{literal}%"
            query = query.where(or_(title.ilike(pattern, escape="\\"), author.ilike(pattern, escape="\\")))
        matching_ids = query.with_only_columns(KaraokeSong.id).subquery()
        total = await self.db.scalar(select(func.count()).select_from(matching_ids))
        rows = (await self.db.execute(query.order_by(
            KaraokeSong.created_at.desc(), KaraokeSong.id.desc(),
        ).offset(offset).limit(limit))).all()
        return [SongState(*row).snapshot() for row in rows], total
