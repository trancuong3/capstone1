"""Shared recognition of completion-only five-minute-train records."""


def is_unscored_train_finish(source_record_id: object, metadata: object) -> bool:
    """Both legacy c3 defaults and new bookkeeping markers are not skill scores."""
    source_id = str(source_record_id or "")
    return (
        isinstance(metadata, dict)
        and metadata.get("origin") == "DAILY_FIVE_MINUTE_TRAIN"
        and metadata.get("car") == "c3"
    ) or (source_id.startswith("train5m:") and source_id.endswith(":c3"))
