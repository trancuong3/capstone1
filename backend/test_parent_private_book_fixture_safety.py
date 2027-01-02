"""Pure safety checks for the disposable private-book test harness. No DB calls."""
from __future__ import annotations

import os
import unittest
from unittest.mock import patch

from parent_private_book_pg_fixture import (
    DEFAULT_LOCAL_ADMIN_PG_URL,
    _local_pg_admin_url,
    _resolve_local_pg_admin_url,
)


class DisposablePrivateBookFixtureSafetyTests(unittest.TestCase):
    def test_only_a_literal_loopback_postgres_target_is_accepted(self):
        local = "postgresql+asyncpg://fixture:fixture@127.0.0.1:5432/test"
        self.assertEqual(_local_pg_admin_url(local), local.replace("+asyncpg", ""))
        for value in (
            "postgresql://localhost:fixture@remote.example.test/test",
            "postgresql://fixture:fixture@localhost.example.test/test",
            "postgresql://fixture:fixture@127.0.0.1/test?host=remote.example.test",
            "postgresql://fixture:fixture@127.0.0.1:1/test",
            "postgresql://fixture:fixture@127.0.0.1/",
        ):
            with self.subTest(value=value):
                self.assertIsNone(_local_pg_admin_url(value))

    def test_remote_explicit_url_fails_before_creating_any_database(self):
        with patch.dict(os.environ, {
            "PARENT_PRIVATE_BOOK_TEST_ADMIN_URL": "postgresql://fixture:fixture@remote.example.test/test",
        }, clear=True):
            with self.assertRaisesRegex(ValueError, "disposable loopback"):
                _resolve_local_pg_admin_url()

    def test_production_like_fallback_is_ignored(self):
        with patch.dict(os.environ, {
            "DATABASE_URL": "postgresql://localhost:fixture@remote.example.test/test",
        }, clear=True):
            self.assertEqual(_resolve_local_pg_admin_url(), DEFAULT_LOCAL_ADMIN_PG_URL)
