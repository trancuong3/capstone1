"""Independent, versioned karaoke catalog; never shares reading-session tables."""
from datetime import datetime, timezone
from uuid import uuid4

from sqlalchemy import (
    Boolean, CheckConstraint, Column, DateTime, ForeignKey, ForeignKeyConstraint,
    Index, Integer, SmallInteger, String, Text, UniqueConstraint, text,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID

from app.database.session import Base


def utcnow():
    return datetime.now(timezone.utc)


# Biên nhận nhập nhạc gắn với người tạo và khóa yêu cầu để khôi phục upload, chống tạo bài lặp.
class KaraokeImportReceipt(Base):
    __tablename__ = "karaoke_import_receipts"
    song_id = Column(UUID(as_uuid=True), ForeignKey("karaoke_songs.id", ondelete="CASCADE"), primary_key=True)
    draft_version_id = Column(UUID(as_uuid=True), nullable=False)
    base_revision = Column(Integer, nullable=False)
    data = Column(JSONB, nullable=False)
    pending = Column(String(16))
    lease_token = Column(UUID(as_uuid=True))
    lease_until = Column(DateTime(timezone=True))


# Thực thể bài hát chứa trạng thái hiển thị, revision và liên kết các phiên bản.
class KaraokeSong(Base):
    __tablename__ = "karaoke_songs"
    __table_args__ = (
        CheckConstraint("status IN ('DRAFT','PUBLISHED','HIDDEN')", name="karaoke_song_status"),
        CheckConstraint("revision >= 1", name="karaoke_song_revision"),
        CheckConstraint(
            "(status = 'DRAFT' AND published_version_id IS NULL) OR "
            "(status IN ('PUBLISHED','HIDDEN') AND published_version_id IS NOT NULL)",
            name="karaoke_song_publication",
        ),
        ForeignKeyConstraint(
            ["id", "published_version_id"],
            ["karaoke_song_versions.song_id", "karaoke_song_versions.id"],
            name="karaoke_song_published_version_fk", use_alter=True,
            deferrable=True, initially="DEFERRED",
        ),
        Index("karaoke_song_catalog_idx", "status", "created_at", "id"),
        Index("karaoke_creation_request_idx", "created_by", "creation_request_id", unique=True,
              postgresql_where=text("creation_request_id IS NOT NULL")),
        CheckConstraint("(creation_request_id IS NULL) = (creation_request_fingerprint IS NULL)",
                        name="karaoke_creation_request_pair"),
    )
    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    status = Column(String(16), nullable=False, default="DRAFT", server_default="DRAFT")
    # Thư viện của bé lần theo mã này. Quản trị viên có thể sửa một nháp khác trong lúc bản đã
    # phát hành vẫn được nghe.
    published_version_id = Column(UUID(as_uuid=True), nullable=True)
    revision = Column(Integer, nullable=False, default=1, server_default="1")
    creation_request_id = Column(UUID(as_uuid=True))
    creation_request_fingerprint = Column(String(64))
    created_by = Column(UUID(as_uuid=True), ForeignKey("profiles.id", ondelete="SET NULL"))
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, server_default=text("now()"))
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, server_default=text("now()"))


# Nội dung theo phiên bản: metadata, đường dẫn media, lời/timing và bằng chứng đã duyệt.
# Tách bản nháp khỏi bản đã xuất bản để chỉnh sửa không làm thay bài trẻ đang sử dụng.
class KaraokeSongVersion(Base):
    __tablename__ = "karaoke_song_versions"
    __table_args__ = (
        UniqueConstraint("song_id", "id", name="karaoke_version_song_id_key"),
        UniqueConstraint("song_id", "version_no", name="karaoke_version_number_key"),
        CheckConstraint("version_no >= 1", name="karaoke_version_number"),
        CheckConstraint("state IN ('DRAFT','PUBLISHED','SUPERSEDED')", name="karaoke_version_state"),
        CheckConstraint("1 <= min_grade AND min_grade <= max_grade AND max_grade <= 5", name="karaoke_version_grades"),
        CheckConstraint("char_length(title) <= 200 AND char_length(author) <= 200", name="karaoke_version_title"),
        CheckConstraint("char_length(source_note) <= 1000 AND char_length(usage_note) <= 1000", name="karaoke_version_source"),
        CheckConstraint("duration_ms IS NULL OR duration_ms BETWEEN 1 AND 300000", name="karaoke_version_duration"),
        CheckConstraint("audio_size_bytes IS NULL OR audio_size_bytes BETWEEN 1 AND 20971520", name="karaoke_version_audio_size"),
        Index("karaoke_one_draft_idx", "song_id", unique=True, postgresql_where=text("state = 'DRAFT'")),
        ForeignKeyConstraint(
            ["song_id", "origin_job_id"], ["karaoke_processing_jobs.song_id", "karaoke_processing_jobs.id"],
            name="karaoke_version_origin_job_fk", use_alter=True, ondelete="RESTRICT",
        ),
        CheckConstraint(
            "(reviewed_content_sha256 IS NULL) = (reviewed_at IS NULL)",
            name="karaoke_review_pair",
        ),
        CheckConstraint(
            "(reference_audio_path IS NULL AND reference_audio_sha256 IS NULL AND "
            "reference_audio_size_bytes IS NULL AND reference_duration_ms IS NULL) OR "
            "(num_nonnulls(reference_audio_path, reference_audio_sha256, reference_audio_size_bytes, reference_duration_ms) = 4 AND reference_audio_sha256 ~ '^[0-9a-f]{64}$' AND "
            "reference_audio_size_bytes BETWEEN 1 AND 20971520 AND reference_duration_ms BETWEEN 1 AND 300000)",
            name="karaoke_reference_complete",
        ),
    )
    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid4)
    song_id = Column(UUID(as_uuid=True), ForeignKey("karaoke_songs.id", ondelete="RESTRICT"), nullable=False)
    # Số phiên bản phân biệt các lần phát hành. Mỗi lần lưu nháp chỉ tăng revision của bài,
    # không tự tạo phiên bản mới.
    version_no = Column(Integer, nullable=False)
    state = Column(String(16), nullable=False, default="DRAFT", server_default="DRAFT")
    title = Column(String(200), nullable=False, default="", server_default="")
    author = Column(String(200), nullable=False, default="", server_default="")
    min_grade = Column(SmallInteger, nullable=False, default=1, server_default="1")
    max_grade = Column(SmallInteger, nullable=False, default=5, server_default="5")
    source_note = Column(Text, nullable=False, default="", server_default="")
    usage_note = Column(Text, nullable=False, default="", server_default="")
    # Bài cũ để NULL; PAIR_REVIEWED chỉ dành cho bản đã đối chiếu hai nguồn.
    audio_layout = Column(String(16))
    audio_path = Column(Text)
    cover_path = Column(Text)
    audio_sha256 = Column(String(64))
    timed_audio_sha256 = Column(String(64))
    requires_processing_review = Column(Boolean, nullable=False, default=False, server_default=text("false"))
    origin_job_id = Column(UUID(as_uuid=True))
    reviewed_content_sha256 = Column(String(64))
    reviewed_by = Column(UUID(as_uuid=True), ForeignKey("profiles.id", ondelete="SET NULL"))
    reviewed_at = Column(DateTime(timezone=True))
    review_acknowledged_flag_ids = Column(JSONB, nullable=False, default=list, server_default=text("'[]'::jsonb"))
    reference_audio_path = Column(Text)
    reference_audio_sha256 = Column(String(64))
    reference_audio_size_bytes = Column(Integer)
    reference_duration_ms = Column(Integer)
    audio_size_bytes = Column(Integer)
    duration_ms = Column(Integer)
    lyrics = Column(JSONB, nullable=False, default=lambda: {"format_version": 1, "lines": []},
                    server_default=text("'{\"format_version\":1,\"lines\":[]}'::jsonb"))
    created_by = Column(UUID(as_uuid=True), ForeignKey("profiles.id", ondelete="SET NULL"))
    created_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, server_default=text("now()"))
    updated_at = Column(DateTime(timezone=True), nullable=False, default=utcnow, server_default=text("now()"))
    published_at = Column(DateTime(timezone=True))
