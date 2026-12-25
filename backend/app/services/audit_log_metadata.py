"""Strict allowlist for privacy-preserving administrative audit details."""

_SOURCE_TYPES = frozenset({
    "SELF_AUTHORED",
    "OWNED_PHYSICAL_BOOK",
    "PUBLIC_DOMAIN",
    "LICENSED_OR_PERMISSION",
    "OTHER",
})


def safe_admin_audit_metadata(
    action: str, resource_type: str, metadata: object,
) -> dict[str, str | int]:
    """Expose only explicit non-sensitive values for the two private-book events.

    Historic rows are never modified. Unknown events, invalid values and all
    arbitrary fields remain redacted, even to the audit-list endpoint.
    """
    if resource_type != "book" or not isinstance(metadata, dict):
        return {}
    result: dict[str, str | int] = {}
    if action == "parent_private_book.created":
        source = metadata.get("source_type")
        if isinstance(source, str) and source in _SOURCE_TYPES:
            result["source_type"] = source
        if metadata.get("visibility_scope") == "PARENT_PRIVATE":
            result["visibility_scope"] = "PARENT_PRIVATE"
    elif action == "parent_private_book.deleted":
        for key in ("retired_pages_count", "cancelled_submissions_count"):
            value = metadata.get(key)
            if type(value) is int and 0 <= value <= 2_147_483_647:
                result[key] = value
    return result
