"""Route a blocked private page without treating quality errors as safety risks.

Never grants a positive receipt or makes a page readable. The owner correction
marker is written only for a fresh, version-bound terminal result. Unknown
categories and concealed-content warnings retain the stricter Admin hold.
"""
from __future__ import annotations

import hashlib
import json
from typing import Any, Literal

ParentHold = Literal["NEEDS_RECHECK", "NEEDS_ADMIN_REVIEW"]
OWNER_CORRECTION_KEY = "owner_correction"
OWNER_CORRECTION_POLICY = "private-owner-correction-1"
_DETERMINISTIC_QUALITY = frozenset({
    "REPLACEMENT_CHARACTER", "INVALID_CONTROL_CHARACTER", "REPEATED_WORD", "REPEATED_PARAGRAPH",
})
_OWNER_QUALITY = _DETERMINISTIC_QUALITY | frozenset({
    "CHECK_SPELLING", "UNCERTAIN_SPELLING", "PAGE_TOO_LONG",
})
_MISSING_INPUT = frozenset({"EMPTY_VERIFIED_TEXT", "IMAGE_ONLY_OR_BLANK_PAGE"})
_OWNER_REVIEW_REASONS = frozenset({"COMPLETE", "CHECK_SPELLING", "UNCERTAIN_SPELLING", "PAGE_TOO_LONG", "CHECK_TEXT"})


def classify_parent_hold(
    findings: list[dict[str, Any]], *,
    safety_confirmed: bool = False,
    text_veto: bool | None = None,
    review_reason: str | None = None,
    policy_blocked: bool = False,
    missing_text: bool = False,
) -> ParentHold:
    """A confirmed safe text with known quality/rights gaps belongs to its owner.

    safety_confirmed requires a complete SUITABLE report on the exact text and
    an explicit empty findings list, before any other checks change suitability.
    Missing input is not a successful safety assessment.
    """
    if policy_blocked or text_veto is not False or not findings or any(
        not isinstance(f, dict) or not isinstance(f.get("source"), str) or not isinstance(f.get("category"), str)
        for f in findings
    ):
        return "NEEDS_ADMIN_REVIEW"
    if missing_text:
        if review_reason is not None:
            return "NEEDS_ADMIN_REVIEW"
        if all(f.get("source") == "RULE" and f.get("category") in _MISSING_INPUT for f in findings):
            return "NEEDS_RECHECK"
        return "NEEDS_ADMIN_REVIEW"
    if safety_confirmed is not True or (review_reason is not None and (
        not isinstance(review_reason, str) or review_reason not in _OWNER_REVIEW_REASONS
    )):
        return "NEEDS_ADMIN_REVIEW"
    known_quality = any(f.get("source") == "RULE" and f.get("category") in _DETERMINISTIC_QUALITY for f in findings)
    for finding in findings:
        source, category = finding.get("source"), finding.get("category")
        if source == "RIGHTS_DECLARATION" and category == "RIGHTS_BASIS_UNSPECIFIED":
            continue
        if source == "RULE" and category in _OWNER_QUALITY:
            continue
        # CHECK_TEXT can also mean solicitations, hidden instructions or contact
        # information. Only an identified quality issue with the independent
        # veto explicitly checked can be routed for owner correction.
        if source == "RULE" and category == "CHECK_TEXT" and review_reason == "CHECK_TEXT" and known_quality:
            continue
        return "NEEDS_ADMIN_REVIEW"
    return "NEEDS_RECHECK"


def _identity(row: Any) -> dict[str, Any]:
    return {
        "policy": OWNER_CORRECTION_POLICY,
        "submission_id": str(row.Id),
        "owner_id": str(row.OwnerParentId),
        "submission_version": int(row.SubmissionVersion),
        "source_sha256": row.SourceSha256,
        "candidate_hash": row.CandidateHash,
        "findings_sha256": hashlib.sha256(json.dumps(
            row.ToolCheckFindingsJson, sort_keys=True, ensure_ascii=False, separators=(",", ":"),
        ).encode("utf-8")).hexdigest(),
    }


def bind_parent_hold_scope(scope: dict[str, Any], row: Any, status: str) -> dict[str, Any]:
    result = dict(scope)
    result.pop(OWNER_CORRECTION_KEY, None)
    if status == "NEEDS_RECHECK":
        result[OWNER_CORRECTION_KEY] = _identity(row)
    return result


def current_owner_correction(row: Any) -> bool:
    if getattr(row, "WorkflowStatus", None) != "NEEDS_RECHECK":
        return False
    scope = getattr(row, "ToolCheckScopeJson", None)
    marker = scope.get(OWNER_CORRECTION_KEY) if isinstance(scope, dict) else None
    if not isinstance(marker, dict):
        return False
    if (getattr(row, "ToolCheckStatus", None) not in ("FLAGGED", "NEEDS_MANUAL_REVIEW")
        or not getattr(row, "CandidateHash", None) or getattr(row, "ToolCheckInputHash", None) != row.CandidateHash):
        return False
    try:
        return marker == _identity(row)
    except (AttributeError, ValueError, TypeError):
        return False
