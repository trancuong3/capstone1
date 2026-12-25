"""Synthetic route tests: no real DB, provider, storage or child records."""
from __future__ import annotations

import unittest
from contextlib import contextmanager
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from fastapi.testclient import TestClient

from tests.page_review_fixtures import approve_fixture
from tests.test_feat1_scan_to_read_and_save import (
    PARENT_A, PARENT_B, _build_test_harness, _make_png_bytes,
)


@contextmanager
def _harness():
    app, state, repo, storage, upload, delete = _build_test_harness(PARENT_A)

    async def get_owned_scan_save(owner_id, submission_id):
        return next((
            row for row in repo.submissions
            if row.Id == submission_id and row.OwnerParentId == owner_id
        ), None)

    async def get_committed_page(book_id, page_id, *, lock=False):
        page = repo.pages.get(page_id)
        if page is None or page.BookId != book_id:
            return None
        return page, repo.revisions.get(page.CurrentVerifiedRevisionId)

    repo.get_owned_scan_save = AsyncMock(side_effect=get_owned_scan_save)
    repo.get_committed_page = AsyncMock(side_effect=get_committed_page)
    repo.is_private_book_readable = AsyncMock(return_value=True)
    with (
        patch("app.services.parent_private_book_service.ParentPrivateBookRepository", return_value=repo),
        patch("app.services.parent_private_book_service.review_page", side_effect=approve_fixture) as review,
        patch("app.services.parent_private_book_service.upload_object", side_effect=upload) as writer,
        patch("app.services.parent_private_book_service.delete_object", side_effect=delete) as remover,
        TestClient(app, raise_server_exceptions=False) as client,
    ):
        yield client, state, repo, storage, review, writer, remover


def _save(client, operation_id, *, mode="create_book", title="Sách kiểm thử", target=None, text="Con mèo nhỏ.", image_bytes=None):
    data = {
        "operation_id": str(operation_id),
        "ocr_text": text,
        "mode": mode,
        "title": title,
        "grade_level": "2",
    }
    if target:
        data["target_book_id"] = str(target)
    return client.post(
        "/books/my-books/from-scan",
        data=data,
        files={"image": ("test-page.png", image_bytes or _make_png_bytes(), "image/png")},
    )


class ScanSaveIdempotencyTest(unittest.TestCase):
    def test_same_operation_replays_exact_result_without_second_review_or_upload(self):
        with _harness() as (client, _, repo, storage, review, writer, _):
            key = uuid4()
            first = _save(client, key)
            second = _save(client, key)
            self.assertEqual(first.status_code, 201, first.text)
            self.assertEqual(second.status_code, 201, second.text)
            self.assertEqual(first.json(), second.json())
            self.assertEqual((len(repo.books), len(repo.pages), len(storage)), (1, 1, 1))
            review.assert_awaited_once()
            writer.assert_called_once()

    def test_mismatch_and_cross_owner_scope_are_not_title_deduplication(self):
        with _harness() as (client, state, repo, storage, review, writer, _):
            key = uuid4()
            first = _save(client, key)
            self.assertEqual(first.status_code, 201, first.text)
            changed = _save(client, key, title="Tiêu đề khác")
            self.assertEqual(changed.status_code, 409, changed.text)
            self.assertEqual(changed.json()["detail"], {"code": "SCAN_SAVE_OPERATION_CONFLICT"})
            changed_image = _save(client, key, image_bytes=_make_png_bytes(color=(220, 221, 223)))
            self.assertEqual(changed_image.status_code, 409, changed_image.text)
            changed_text = _save(client, key, text="Nội dung khác.")
            self.assertEqual(changed_text.status_code, 409, changed_text.text)
            self.assertEqual(len(repo.books), 1)
            self.assertEqual(writer.call_count, 1)
            distinct = _save(client, uuid4())
            self.assertEqual(distinct.status_code, 201, distinct.text)
            self.assertNotEqual(distinct.json()["book_id"], first.json()["book_id"])
            state["actor_id"] = PARENT_B
            other = _save(client, key)
            self.assertEqual(other.status_code, 201, other.text)
            self.assertNotEqual(other.json()["book_id"], first.json()["book_id"])
            self.assertEqual(len(storage), 3)
            self.assertEqual(review.await_count, 3)

    def test_append_retry_does_not_add_another_page_and_cannot_change_destination(self):
        with _harness() as (client, _, repo, storage, review, writer, _):
            book_a = _save(client, uuid4()).json()["book_id"]
            book_b = _save(client, uuid4(), title="Sách khác").json()["book_id"]
            key = uuid4()
            appended = _save(client, key, mode="append_page", target=book_a)
            repeated = _save(client, key, mode="append_page", target=book_a)
            self.assertEqual(appended.status_code, 201, appended.text)
            self.assertEqual(repeated.status_code, 201, repeated.text)
            self.assertEqual(appended.json()["page_number"], 2)
            self.assertEqual(appended.json(), repeated.json())
            changed = _save(client, key, mode="append_page", target=book_b)
            self.assertEqual(changed.status_code, 409, changed.text)
            self.assertEqual((len(repo.pages), len(storage), writer.call_count, review.await_count), (3, 3, 3, 3))

    def test_commit_ack_lost_reconciles_existing_row_and_preserves_referenced_image(self):
        with _harness() as (client, _, repo, storage, review, writer, remover):
            # The fake stores rows before commit; model a successful durable
            # commit whose connection fails before the acknowledgement reaches us.
            repo.commit = AsyncMock(side_effect=ConnectionError("synthetic commit ACK lost"))
            key = uuid4()
            response = _save(client, key)
            self.assertEqual(response.status_code, 201, response.text)
            self.assertEqual(len(repo.pages), 1)
            self.assertEqual(len(storage), 1)
            remover.assert_not_called()
            repeat = _save(client, key)
            self.assertEqual(repeat.json(), response.json())
            review.assert_awaited_once()
            writer.assert_called_once()

    def test_unknown_commit_outcome_does_not_remove_potentially_committed_image(self):
        with _harness() as (client, _, repo, storage, _, _, remover):
            repo.commit = AsyncMock(side_effect=ConnectionError("synthetic commit ACK lost"))
            original = repo.get_owned_scan_save.side_effect
            async def unavailable_after_commit(owner_id, submission_id):
                if repo.commit.await_count:
                    raise ConnectionError("synthetic DB unavailable")
                return await original(owner_id, submission_id)
            repo.get_owned_scan_save.side_effect = unavailable_after_commit
            response = _save(client, uuid4())
            self.assertEqual(response.status_code, 503, response.text)
            self.assertEqual(response.json()["detail"], {"code": "SCAN_SAVE_OUTCOME_UNKNOWN"})
            self.assertEqual(len(storage), 1)
            remover.assert_not_called()

    def test_replay_does_not_bypass_withdrawn_book(self):
        with _harness() as (client, _, repo, _, review, writer, _):
            key = uuid4()
            first = _save(client, key)
            self.assertEqual(first.status_code, 201, first.text)
            repo.is_private_book_readable.return_value = False
            repeated = _save(client, key)
            self.assertEqual(repeated.status_code, 409, repeated.text)
            self.assertEqual(repeated.json()["detail"], {"code": "SCAN_SAVE_REPLAY_UNAVAILABLE"})
            review.assert_awaited_once()
            writer.assert_called_once()

    def test_known_precommit_failure_cleans_only_its_own_uploaded_object(self):
        with _harness() as (client, _, repo, storage, _, writer, remover):
            repo.add_audit_log = AsyncMock(side_effect=RuntimeError("synthetic precommit failure"))
            response = _save(client, uuid4())
            self.assertEqual(response.status_code, 500, response.text)
            writer.assert_called_once()
            remover.assert_called_once()
            self.assertEqual(storage, {})


if __name__ == "__main__":
    unittest.main()
