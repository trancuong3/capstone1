"""Include child-facing review checks in standard unittest discovery and CI.

The existing tests/ directory also contains opt-in integration suites and is
not a Python package. Discovery from backend/ does not recurse into it.
"""
from __future__ import annotations

import unittest


def load_tests(
    loader: unittest.TestLoader, tests: unittest.TestSuite, pattern: str | None,
) -> unittest.TestSuite:
    for name in (
        "test_page_review",
        "test_printed_text",
        "test_camera_page_identity",
        "test_private_web_page_review",
        "test_reviewed_reading_words",
        "test_scan_page_review",
        "test_story_review",
        "test_feat1_scan_to_read_and_save",
        "test_feat4_personalized_micro_story",
        "test_feat8_offline_reading_pack",
        "test_local_ocr_contract",
        "test_v2_assets_and_jobs_wiring.BookAssetsV2WiringAndTextFreeGateTests",
    ):
        checks = loader.loadTestsFromName(f"tests.{name}")
        if not checks.countTestCases() and not loader.testNamePatterns:
            raise RuntimeError(f"No review checks discovered in {name}")
        tests.addTests(checks)
    return tests
