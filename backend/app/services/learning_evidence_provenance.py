"""Shared recognition of completion-only five-minute-train records."""


def is_unscored_train_completion(source_record_id: object, metadata: object) -> bool:
    """Legacy train default scores and completion markers are not skill scores."""
    source_id = str(source_record_id or "")
    return (
        isinstance(metadata, dict)
        and metadata.get("origin") == "DAILY_FIVE_MINUTE_TRAIN"
        and metadata.get("car") in ("c1", "c2", "c3")
    ) or (source_id.startswith("train5m:") and source_id.endswith((":c1", ":c2", ":c3")))
