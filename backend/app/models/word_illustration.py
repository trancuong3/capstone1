from __future__ import annotations

from sqlalchemy import Column, DateTime, ForeignKey, Index, SmallInteger, String, Text, UniqueConstraint, text
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.sql import func

from app.database.session import Base


class WordIllustration(Base):
    """A reviewed, family-scoped illustration for a difficult word in context."""

    __tablename__ = "wordillustrations"
    __table_args__ = (
        UniqueConstraint(
            "childid", "context_hash", name="uq_wordillustrations_child_context"
        ),
        Index(
            "ix_wordillustrations_child_word_status",
            "childid",
            "normalizedword",
            "status",
        ),
        Index("ix_wordillustrations_parent_updated", "parentid", "updatedat"),
        Index("ix_wordillustrations_book", "bookid"),
        Index("ix_wordillustrations_page", "pageid"),
        Index("ix_wordillustrations_revision", "revisionid"),
    )

    Id = Column("id", UUID(as_uuid=True), primary_key=True, server_default=text("gen_random_uuid()"))
    ParentId = Column("parentid", UUID(as_uuid=True), ForeignKey("profiles.id", ondelete="CASCADE"), nullable=False)
    ChildId = Column("childid", UUID(as_uuid=True), ForeignKey("childprofiles.id", ondelete="CASCADE"), nullable=False)
    BookId = Column("bookid", UUID(as_uuid=True), ForeignKey("books.id", ondelete="CASCADE"), nullable=False)
    PageId = Column("pageid", UUID(as_uuid=True), ForeignKey("bookpages.id", ondelete="CASCADE"), nullable=False)
    RevisionId = Column("revisionid", UUID(as_uuid=True), ForeignKey("pagerevisions.id", ondelete="CASCADE"), nullable=False)
    NormalizedWord = Column("normalizedword", String(120), nullable=False)
    ContextHash = Column("context_hash", String(64), nullable=False)
    ObjectPath = Column("object_path", Text, nullable=True)
    ImageSha256 = Column("image_sha256", String(64), nullable=True)
    Status = Column("status", String(16), nullable=False, server_default=text("'PENDING'"))
    Lease = Column("lease_token", UUID(as_uuid=True))
    Attempts = Column("attempts", SmallInteger, nullable=False, server_default=text("1"))
    RetryAt = Column("retry_at", DateTime(timezone=True))
    ModerationReceipt = Column("moderation_receipt", JSONB, nullable=True)
    ProviderId = Column("provider_id", String(120), nullable=True)
    ModelId = Column("model_id", String(160), nullable=True)
    ErrorCode = Column("error_code", String(120), nullable=True)
    CreatedAt = Column("createdat", DateTime(timezone=True), nullable=False, server_default=func.now())
    UpdatedAt = Column("updatedat", DateTime(timezone=True), nullable=False, server_default=func.now())
