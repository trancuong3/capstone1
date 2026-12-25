import unittest

from app.services.audit_log_metadata import safe_admin_audit_metadata


class AuditLogMetadataTests(unittest.TestCase):
    def test_create_allowlists_only_valid_enums(self):
        self.assertEqual(safe_admin_audit_metadata(
            "parent_private_book.created", "book", {
                "source_type": "OWNED_PHYSICAL_BOOK", "visibility_scope": "PARENT_PRIVATE",
                "title": "private", "token": "secret",
            }
        ), {"source_type": "OWNED_PHYSICAL_BOOK", "visibility_scope": "PARENT_PRIVATE"})
        self.assertEqual(safe_admin_audit_metadata(
            "parent_private_book.created", "book",
            {"source_type": ["private"], "visibility_scope": "secret"}
        ), {})

    def test_delete_accepts_nonnegative_integer_counts_including_zero(self):
        self.assertEqual(safe_admin_audit_metadata(
            "parent_private_book.deleted", "book",
            {"retired_pages_count": 0, "cancelled_submissions_count": 4, "secret": "private"}
        ), {"retired_pages_count": 0, "cancelled_submissions_count": 4})
        for value in (True, -1, "2", [], 2.5, 2**31):
            self.assertEqual(safe_admin_audit_metadata(
                "parent_private_book.deleted", "book",
                {"retired_pages_count": value}
            ), {})

    def test_unknown_events_wrong_resource_or_null_stay_redacted(self):
        raw = {"source_type": "SELF_AUTHORED", "retired_pages_count": 1}
        self.assertEqual(safe_admin_audit_metadata("other", "book", raw), {})
        self.assertEqual(safe_admin_audit_metadata("parent_private_book.created", "child", raw), {})
        self.assertEqual(safe_admin_audit_metadata("parent_private_book.deleted", "book", None), {})
