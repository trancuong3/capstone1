"""Regression for after-commit review worker wakeups and OCR extraction savepoints."""
from __future__ import annotations

import os
import unittest
from types import SimpleNamespace
from unittest.mock import patch

os.environ["APP_ENVIRONMENT"] = "test"
os.environ.setdefault("DATABASE_URL", "postgresql+asyncpg://test:test@127.0.0.1:1/test")
os.environ.setdefault("SUPABASE_URL", "https://example.supabase.co")
os.environ.setdefault("SUPABASE_KEY", "isolated-test-key")

from sqlalchemy import create_engine, Integer
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column
from app.repositories.admin_ai_workflow_repository import AdminAiWorkflowRepository


class _Base(DeclarativeBase):
    pass


class _QueuedReview(_Base):
    __tablename__ = "queued_review"
    id: Mapped[int] = mapped_column(Integer, primary_key=True)


class AdminReviewWakeupTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite://")
        _Base.metadata.create_all(self.engine)
        self.session = Session(self.engine)
        self.repo = AdminAiWorkflowRepository(SimpleNamespace(
            sync_session=self.session, add=self.session.add
        ))

    def tearDown(self):
        self.session.close()
        self.engine.dispose()

    def test_extraction_savepoint_does_not_consume_post_commit_wakeup(self):
        with patch("app.jobs.admin_ai_workflow_worker.schedule_admin_ai_workflow") as wake:
            self.repo.stage_new_page_review(_QueuedReview(id=1))
            with self.session.begin_nested():
                pass  # persist_extraction_savepoint_safe runs after staging review
            wake.assert_not_called()
            self.session.commit()
            wake.assert_called_once_with(source="post_ocr_enqueue")
            # A later unrelated transaction must not create another wakeup.
            self.session.commit()
            wake.assert_called_once()

    def test_nested_review_commit_coalesces_and_outer_rollback_drops_wakeup(self):
        with patch("app.jobs.admin_ai_workflow_worker.schedule_admin_ai_workflow") as wake:
            with self.session.begin_nested():
                self.repo.stage_new_page_review(_QueuedReview(id=1))
                self.repo.stage_new_page_review(_QueuedReview(id=2))
            wake.assert_not_called()
            self.session.rollback()
            self.session.commit()
            wake.assert_not_called()
            self.repo.stage_new_page_review(_QueuedReview(id=3))
            self.repo.stage_new_page_review(_QueuedReview(id=4))
            self.session.commit()
            wake.assert_called_once_with(source="post_ocr_enqueue")

    def test_nested_rollback_drops_only_nested_wakeup(self):
        with patch("app.jobs.admin_ai_workflow_worker.schedule_admin_ai_workflow") as wake:
            nested = self.session.begin_nested()
            self.repo.stage_new_page_review(_QueuedReview(id=1))
            nested.rollback()
            self.session.commit()
            wake.assert_not_called()
            self.repo.stage_new_page_review(_QueuedReview(id=2))
            nested = self.session.begin_nested()
            self.repo.stage_new_page_review(_QueuedReview(id=3))
            nested.rollback()
            self.session.commit()
            wake.assert_called_once_with(source="post_ocr_enqueue")
